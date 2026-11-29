/**
 * Ticket 211b: the key guard's wiring.
 *
 * `extension/src/keys.ts` is the DOM-free half of the guard - three listeners on
 * a target, one decision per event - so a unit case can cover it without a
 * browser (D2). The live proof that a real page hears nothing lives on
 * `tests/fixtures/probe-keys.html`.
 *
 * The cases the ticket names: an event whose target is in the panel is stopped,
 * one whose target is the page is not, and all three event types are covered.
 * The rest guards the traps: the panel's own key is handled **before** the stop,
 * a claimed key cancels the default, and the uninstall removes the same three
 * capture listeners it added.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { installKeyGuard, innerTarget, PANEL_KEY_EVENTS, pathHasHost, type KeyTarget } from '../../extension/src/keys.ts'
import { panelKeyAction, run } from '../../extension/src/content.ts'

/** A window stand-in: records what was registered, and can fire an event at it. */
class FakeTarget implements KeyTarget {
  readonly added: { type: string; listener: (event: Event) => void; capture: boolean }[] = []
  readonly removed: { type: string; listener: (event: Event) => void; capture: boolean }[] = []

  addEventListener(type: string, listener: (event: Event) => void, capture: boolean): void {
    this.added.push({ type, listener, capture })
  }

  removeEventListener(type: string, listener: (event: Event) => void, capture: boolean): void {
    this.removed.push({ type, listener, capture })
  }

  /** Fire one event beside the guard; returns what the event recorded. */
  fire(type: string, target: object, extra: Record<string, unknown> = {}): FakeEvent {
    const event = new FakeEvent(type, target, extra)
    for (const added of this.added) if (added.type === type) added.listener(event as unknown as Event)
    return event
  }
}

class FakeEvent {
  readonly type: string
  readonly target: object
  readonly key: string
  defaultPrevented = false
  propagationStopped = false
  order: string[] = []

  constructor(type: string, target: object, extra: Record<string, unknown> = {}) {
    this.type = type
    this.target = target
    this.key = typeof extra.key === 'string' ? extra.key : ''
  }

  preventDefault(): void {
    this.defaultPrevented = true
    this.order.push('default')
  }

  stopImmediatePropagation(): void {
    this.propagationStopped = true
    this.order.push('stopped')
  }
}

const PANEL = { kind: 'panel' }
const PAGE = { kind: 'page' }
const isPanelEvent = (event: Event): boolean => (event.target as object) === PANEL

test('all three key event types are listened for, in the capture phase', () => {
  const target = new FakeTarget()
  installKeyGuard(target, { isPanelEvent })

  assert.deepEqual(target.added.map((entry) => entry.type), [...PANEL_KEY_EVENTS])
  assert.deepEqual(target.added.map((entry) => entry.capture), [true, true, true])
})

test('a key event aimed at the panel is stopped, for every type', () => {
  const target = new FakeTarget()
  installKeyGuard(target, { isPanelEvent })

  for (const type of PANEL_KEY_EVENTS) {
    const event = target.fire(type, PANEL, { key: 'r' })
    assert.equal(event.propagationStopped, true, `${type} must be stopped`)
    assert.equal(event.defaultPrevented, false, `${type} is not the panel's key to cancel`)
  }
})

test('a key event aimed at the page is not touched', () => {
  const target = new FakeTarget()
  installKeyGuard(target, { isPanelEvent })

  for (const type of PANEL_KEY_EVENTS) {
    const event = target.fire(type, PAGE, { key: 'r' })
    assert.equal(event.propagationStopped, false, `${type} must reach the page`)
    assert.equal(event.defaultPrevented, false)
  }
})

test('the panel\'s own key is handled before the stop', () => {
  const target = new FakeTarget()
  const handled: string[] = []
  installKeyGuard(target, {
    isPanelEvent,
    onPanelKey: (event): boolean => {
      const fake = event as unknown as FakeEvent
      handled.push(`${fake.type}:${fake.key}`)
      return fake.key === 'Enter'
    },
  })

  const enter = target.fire('keydown', PANEL, { key: 'Enter' })
  assert.deepEqual(handled, ['keydown:Enter'])
  assert.equal(enter.defaultPrevented, true, 'a claimed key cancels the default action')
  assert.deepEqual(enter.order, ['default', 'stopped'], 'the handler runs before the stop')
  assert.equal(enter.propagationStopped, true)

  const letter = target.fire('keydown', PANEL, { key: 'r' })
  assert.equal(letter.defaultPrevented, false, 'a typed letter still reaches the input')
  assert.deepEqual(letter.order, ['stopped'])
})

test('the panel\'s handler never runs for the page\'s keys', () => {
  const target = new FakeTarget()
  let calls = 0
  installKeyGuard(target, {
    isPanelEvent,
    onPanelKey: (): boolean => {
      calls += 1
      return true
    },
  })

  target.fire('keydown', PAGE, { key: 'Enter' })
  assert.equal(calls, 0)
})

test('the uninstall removes the same three capture listeners', () => {
  const target = new FakeTarget()
  const remove = installKeyGuard(target, { isPanelEvent })

  remove()

  assert.deepEqual(target.removed.map((entry) => entry.type), [...PANEL_KEY_EVENTS])
  assert.deepEqual(target.removed.map((entry) => entry.capture), [true, true, true])
  assert.deepEqual(
    target.removed.map((entry) => entry.listener),
    target.added.map((entry) => entry.listener),
  )
})

test('an event whose path carries the host is the panel\'s', () => {
  const host = { nodeName: 'WATCH-PARTY-PANEL' }
  const inside = { composedPath: () => [globalThis, {}, host, {}], target: {} }
  const page = { composedPath: () => [globalThis, {}, {}, {}], target: {} }

  assert.equal(pathHasHost(inside as unknown as Event, host as unknown as Node), true)
  assert.equal(pathHasHost(page as unknown as Event, host as unknown as Node), false)
})

test('a composed path is not needed when it is the host itself', () => {
  const host = {}
  const event = { target: host }
  assert.equal(pathHasHost(event as unknown as Event, host as unknown as Node), true)
})

test('an Enter is judged by the field it was typed in, not the host it was retargeted to', () => {
  // T213's second blocker, at the seam where it happened: the guard listens on
  // `window`, where a composed key event's `target` is the panel's host, so the
  // field the person typed in is only visible through the composed path. T258
  // then took the join box away with it (D4), so Enter in the panel has one
  // meaning left: send.
  const host = { nodeName: 'WATCH-PARTY-PANEL' }
  const messageInput = { className: 'wp-input' }
  const keyEvent = (path: object[], key = 'Enter'): Event => ({
    type: 'keydown',
    key,
    target: host,
    composedPath: () => path,
  } as unknown as Event)

  const fromMessage = keyEvent([messageInput, host, globalThis])
  assert.equal(innerTarget(fromMessage), messageInput, 'the composed path starts at the field the person was in')
  assert.equal(panelKeyAction(fromMessage), 'send', 'Enter in the message input sends')

  assert.equal(panelKeyAction(keyEvent([messageInput, host], 'Escape')), 'collapse')
  assert.equal(panelKeyAction(keyEvent([messageInput, host], 'r')), 'none')
  assert.equal(
    panelKeyAction({ type: 'keyup', key: 'Enter', target: host } as unknown as Event),
    'none',
    'only keydown is the panel\'s',
  )
})

/**
 * T258: typing `ar` in the panel still reaches no page hotkey, and the guard is
 * there before the ask.
 *
 * The fault the ticket names (ticket 211b's, measured) is a guard that arrives
 * late: a page whose own capture listener is installed at `document_start` in
 * the same frame runs before anything the content script does afterwards. So
 * `run` installs the guard **synchronously, first**, and only then asks the
 * background whether this tab is the room's. The stand-in `chrome.runtime` here
 * never answers that ask, which is the harshest case: the guard is registered
 * anyway, and nothing that reads the page has happened.
 */
test('typing ar in the panel reaches no page hotkey, and the guard is up before the ask', () => {
  const win = new FakeTarget()
  const globals = globalThis as Record<string, unknown>
  const dataset: Record<string, string> = {}
  const before = { document: globals.document, window: globals.window, chrome: globals.chrome }
  globals.window = win
  globals.document = {
    documentElement: { dataset, append: (): void => {} },
    addEventListener: (): void => {},
    removeEventListener: (): void => {},
    querySelector: (): null => null,
    visibilityState: 'visible',
  }
  globals.location = { href: 'https://fixture.test/probe.html' }
  let connects = 0
  globals.chrome = {
    runtime: {
      connect: (): unknown => {
        connects += 1
        throw new Error('no port is opened before the answer')
      },
      // The question is asked and never answered.
      sendMessage: (): Promise<unknown> => new Promise(() => {}),
    },
  }

  try {
    run()

    // Synchronously, before any promise had a turn: all three capture listeners.
    assert.deepEqual(win.added.map((entry) => entry.type), [...PANEL_KEY_EVENTS])
    assert.deepEqual(win.added.map((entry) => entry.capture), [true, true, true], 'capture, or the page is first')
    assert.equal(connects, 0, 'no port is opened before the answer')
    assert.equal(dataset.wpAddon, undefined, 'no attribute is left by a frame that has not been answered')
  } finally {
    globals.document = before.document
    globals.window = before.window
    globals.chrome = before.chrome
  }

  // The person's `ar` in the message field, as the guard sees it at `window`:
  // the panel's own events are stopped, and a capture listener the site put on
  // the same window at `document_start` (second, by registration order) records
  // nothing. `run`'s own guard answers for the panel once one exists; here the
  // panel predicate is the one a built panel gives it.
  const site = new FakeTarget()
  const panelTarget = { kind: 'panel' }
  const pageSaw: string[] = []
  installKeyGuard(site, { isPanelEvent: (event: Event): boolean => (event.target as object) === panelTarget })
  site.addEventListener('keydown', (event: Event): void => {
    const seen = event as unknown as FakeEvent
    if (!seen.propagationStopped) pageSaw.push(seen.key)
  }, true)

  for (const key of ['a', 'r']) {
    const event = site.fire('keydown', panelTarget, { key })
    assert.equal(event.propagationStopped, true, `${key} must not reach the page`)
    assert.equal(event.defaultPrevented, false, `${key} is the browser's to type, not the panel's to cancel`)
  }
  assert.deepEqual(pageSaw, [], 'the page\'s own hotkey listener saw neither letter')
})

test('an event with no composed path is its own target', () => {
  const target = { kind: 'page' }
  assert.equal(innerTarget({ target } as unknown as Event), target)
})

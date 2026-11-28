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
import { enterFromJoinBox, panelKeyAction } from '../../extension/src/content.ts'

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
  // join box and the message input were the same node and Enter in the join box
  // fell through to `send()`. The composed path's first entry is the field.
  const host = { nodeName: 'WATCH-PARTY-PANEL' }
  const joinInput = { className: 'wp-input wp-join-link' }
  const messageInput = { className: 'wp-input' }
  const joinBox = { contains: (node: unknown): boolean => node === joinInput }
  const keyEvent = (path: object[], key = 'Enter'): Event => ({
    type: 'keydown',
    key,
    target: host,
    composedPath: () => path,
  } as unknown as Event)

  const fromJoin = keyEvent([joinInput, joinBox, host, globalThis])
  assert.equal(innerTarget(fromJoin), joinInput, 'the composed path starts at the field the person was in')
  assert.equal(
    panelKeyAction(fromJoin, joinBox as unknown as Node),
    'join',
    'Enter in the join box must join: judged by the retargeted host it reached send() and did nothing',
  )
  assert.equal(
    enterFromJoinBox(host as unknown as Node, joinBox as unknown as Node),
    false,
    'the retargeted host is in neither box, which is how the join box was mistaken for the message input',
  )

  const fromMessage = keyEvent([messageInput, joinBox, host, globalThis])
  assert.equal(panelKeyAction(fromMessage, joinBox as unknown as Node), 'send', 'Enter in the message input still sends')

  assert.equal(panelKeyAction(keyEvent([messageInput, joinBox, host], 'Escape'), joinBox as unknown as Node), 'collapse')
  assert.equal(panelKeyAction(keyEvent([messageInput, joinBox, host], 'r'), joinBox as unknown as Node), 'none')
  assert.equal(
    panelKeyAction({ type: 'keyup', key: 'Enter', target: host } as unknown as Event, joinBox as unknown as Node),
    'none',
    'only keydown is the panel\'s',
  )
})

test('an event with no composed path is its own target', () => {
  const target = { kind: 'page' }
  assert.equal(innerTarget({ target } as unknown as Event), target)
})

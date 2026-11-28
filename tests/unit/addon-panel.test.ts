/**
 * Ticket 207: where the panel sits.
 *
 * `extension/src/panel.ts` is the half of the panel that is arithmetic - a
 * remembered place per origin, kept on the screen - so it is the half a test
 * can cover without a browser (D2: tests import `extension/src/*.ts` directly
 * through `node --test`). The panel's own appearance and its keyboard are the
 * live check's, in real Chrome, on `tests/fixtures/probe-keys.html`.
 *
 * The three cases the ticket names are the first three below; the rest are the
 * edges the clamp has to survive - a window smaller than the panel, a record
 * from another origin, and a record that is not a position at all.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  clampPosition,
  DEFAULT_MARGIN,
  defaultPosition,
  ensureHostHome,
  FALLBACK_SIZE,
  parseStoredPosition,
  resolvePosition,
  storageKey,
  storedPosition,
  type HostHome,
} from '../../extension/src/panel.ts'

const SIZE = { width: 300, height: 380 }
const VIEWPORT = { width: 1280, height: 800 }

test('a stored position is returned for the same origin', () => {
  const origin = 'https://watch.example'
  const stored = storedPosition(origin, { x: 120, y: 90 })

  assert.deepEqual(resolvePosition(stored, origin, VIEWPORT, SIZE), { x: 120, y: 90 })
})

test('a position off screen is clamped inside the viewport', () => {
  const origin = 'https://watch.example'

  // Right and below the window, as a record from a larger screen would be.
  const far = resolvePosition(storedPosition(origin, { x: 5000, y: 5000 }), origin, VIEWPORT, SIZE)
  assert.deepEqual(far, { x: VIEWPORT.width - SIZE.width, y: VIEWPORT.height - SIZE.height })

  // Above and left of it: a dragged header can go negative for a moment.
  const above = resolvePosition(storedPosition(origin, { x: -400, y: -300 }), origin, VIEWPORT, SIZE)
  assert.deepEqual(above, { x: 0, y: 0 })

  // And the clamp on its own, which is what a drag calls on every move.
  assert.deepEqual(clampPosition({ x: 2000, y: 40 }, VIEWPORT, SIZE), { x: VIEWPORT.width - SIZE.width, y: 40 })
})

test('no stored position gives the default', () => {
  const origin = 'https://watch.example'

  assert.deepEqual(resolvePosition(undefined, origin, VIEWPORT, SIZE), defaultPosition(VIEWPORT, SIZE))
  assert.deepEqual(defaultPosition(VIEWPORT, SIZE), {
    x: VIEWPORT.width - SIZE.width - DEFAULT_MARGIN,
    y: VIEWPORT.height - SIZE.height - DEFAULT_MARGIN,
  })
})

test('the default is bottom-right with a margin, and never negative', () => {
  assert.deepEqual(defaultPosition({ width: 200, height: 150 }, SIZE), { x: 0, y: 0 })
  assert.deepEqual(defaultPosition(VIEWPORT, FALLBACK_SIZE), {
    x: VIEWPORT.width - FALLBACK_SIZE.width - DEFAULT_MARGIN,
    y: VIEWPORT.height - FALLBACK_SIZE.height - DEFAULT_MARGIN,
  })
})

test('a record for another origin is not this origin\'s position', () => {
  const stored = storedPosition('https://other.example', { x: 10, y: 10 })

  assert.equal(parseStoredPosition(stored, 'https://watch.example'), null)
  assert.deepEqual(
    resolvePosition(stored, 'https://watch.example', VIEWPORT, SIZE),
    defaultPosition(VIEWPORT, SIZE),
  )
})

test('a record that is not a position reads as nothing stored', () => {
  const origin = 'https://watch.example'

  for (const stored of [null, 'bottom right', 42, [], { origin, x: 'left', y: 3 }, { origin, x: Number.NaN, y: 0 }]) {
    assert.equal(parseStoredPosition(stored, origin), null, `${JSON.stringify(stored)} must not parse`)
  }
})

test('the stored key is per origin', () => {
  assert.equal(storageKey('https://watch.example'), 'wpPanelPosition:https://watch.example')
  assert.notEqual(storageKey('https://watch.example'), storageKey('https://other.example'))
})

test('the record keeps the origin and rounds the coordinates', () => {
  assert.deepEqual(storedPosition('https://watch.example', { x: 12.4, y: 88.6 }), {
    origin: 'https://watch.example',
    x: 12,
    y: 89,
  })
})

/**
 * T219: `§10.6`'s self-healing item. `ensureHostHome` is the decision **and** the
 * move in one function, so a document element of two calls is enough to show
 * what the interval does: nothing while the host is there, one move when it is
 * not, and one host however many times a page swaps its document element.
 *
 * There is no DOM under `node --test` (D2), so the host is a plain object with
 * the type only - `contains`/`append` here are the same two calls `Element`
 * answers, and `append` moves rather than copies, as the real one does.
 */
const HOST = {} as Node

function stubHome(children: object[] = []): HostHome & { children: Set<object>; appends: number } {
  const home = {
    children: new Set<object>(children),
    appends: 0,
    contains(node: unknown): boolean {
      return home.children.has(node as object)
    },
    append(node: unknown): void {
      home.appends += 1
      home.children.add(node as object)
    },
  }
  return home
}

test('a host the page took away is re-attached: one move, one host', () => {
  const home = stubHome()

  assert.equal(ensureHostHome(HOST, home), 'reattached')
  assert.equal(home.appends, 1)
  assert.equal(home.children.size, 1)
  assert.ok(home.children.has(HOST))
})

test('a host that is already attached is left exactly where it is', () => {
  const home = stubHome([HOST])

  assert.equal(ensureHostHome(HOST, home), 'attached')
  assert.equal(home.appends, 0)
  assert.equal(home.children.size, 1)
})

test('a second swap in the same page still leaves exactly one host', () => {
  const home = stubHome([HOST])

  // The first swap: the page empties the document element, host and all.
  home.children.clear()
  assert.equal(ensureHostHome(HOST, home), 'reattached')
  assert.equal(home.children.size, 1)

  // The next episode: the same again, and still one panel - `append` moves.
  home.children.clear()
  assert.equal(ensureHostHome(HOST, home), 'reattached')
  assert.equal(home.appends, 2)
  assert.equal(home.children.size, 1)
  assert.ok(home.children.has(HOST))
})

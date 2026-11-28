/**
 * Ticket 224: the panel steps back (ADR-059's second half, spec D15).
 *
 * `extension/src/panel.ts` is the half of the panel that is arithmetic, so the
 * fade is decided there and covered here without a browser (D2: tests import
 * `extension/src/*.ts` directly through `node --test`): whether the idle period
 * is enough to step back, and what the minimal overlay shows when a whole view
 * arrives. The DOM half - the translucent panel, the hover, the photographs - is
 * the live check's, on `tests/fixtures/probe.html` in real Chrome.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  entryFocused,
  MINIMAL_MAX,
  minimalMessages,
  shouldStepBack,
  STEP_BACK_MS,
  type StepBackFacts,
} from '../../extension/src/panel.ts'

/** Nothing engaged, the idle period over: the one case that steps back. */
const IDLE: StepBackFacts = { pinned: false, pointer: false, focused: false, typed: false, idleMs: STEP_BACK_MS }

test('the idle period is about two seconds', () => {
  // ADR-059 says "about two seconds"; the number is one place, read by both the
  // panel and this test.
  assert.equal(STEP_BACK_MS, 2000)
})

test('the panel steps back once the idle period is over', () => {
  assert.equal(shouldStepBack(IDLE), true)
  assert.equal(shouldStepBack({ ...IDLE, idleMs: STEP_BACK_MS + 1 }), true)
})

test('the panel does not step back before the idle period is over', () => {
  assert.equal(shouldStepBack({ ...IDLE, idleMs: 0 }), false)
  assert.equal(shouldStepBack({ ...IDLE, idleMs: STEP_BACK_MS - 1 }), false)
})

test('a pinned panel never steps back', () => {
  assert.equal(shouldStepBack({ ...IDLE, pinned: true }), false)
  assert.equal(shouldStepBack({ ...IDLE, pinned: true, idleMs: 60_000 }), false)
})

test('a pointer over the panel keeps it whole', () => {
  assert.equal(shouldStepBack({ ...IDLE, pointer: true }), false)
})

test('the entry field having focus keeps it whole', () => {
  assert.equal(shouldStepBack({ ...IDLE, focused: true }), false)
})

/**
 * T224c: the focused fact is **the entry field's** focus, nothing else.
 *
 * The live fault (224c, found in the phase review): a press in the panel leaves
 * its button focused in Chrome, and the panel asked "is anything focused in the
 * shadow root". So after one Pin (or Send) every idle tick read `focused: true`
 * and re-armed - the panel never stepped back again for the session, which made
 * 224's "unpinning lets it step back" impossible. `entryFocused` is the one
 * reading; these two cases are the two sides of it.
 */
const BUTTON = { tagName: 'BUTTON' } as unknown as Element
const ENTRY = { tagName: 'INPUT' } as unknown as Element

test('a pressed button is not the entry field, so the panel steps back (T224c)', () => {
  const focused = entryFocused(BUTTON, ENTRY)
  assert.equal(focused, false)
  assert.equal(shouldStepBack({ ...IDLE, focused }), true)
})

test('the entry field itself, and text left in it, hold the panel (T224c)', () => {
  assert.equal(entryFocused(ENTRY, ENTRY), true)
  assert.equal(shouldStepBack({ ...IDLE, focused: entryFocused(ENTRY, ENTRY) }), false)
  assert.equal(shouldStepBack({ ...IDLE, focused: false, typed: true }), false)
})

test('nothing focused in the panel is not the entry field (T224c)', () => {
  assert.equal(entryFocused(null, ENTRY), false)
  assert.equal(entryFocused(undefined, ENTRY), false)
})

test('text in a field keeps it whole even after the field lost focus', () => {
  // The ticket's rule: a step back mid-message would eat what was typed. The
  // text outlives the focus, which is why the field's value is read at the tick.
  assert.equal(shouldStepBack({ ...IDLE, typed: true }), false)
  assert.equal(shouldStepBack({ ...IDLE, typed: true, focused: false, idleMs: 60_000 }), false)
})

/**
 * T224: what the minimal overlay shows. It is the same "what is new" arithmetic
 * as T223's unread count, capped, because a burst of messages must not turn the
 * overlay into a layout.
 */
const ONE = { who: 'Ada', text: 'one' }
const TWO = { who: 'Bo', text: 'two' }
const THREE = { who: 'Ada', text: 'three' }
const FOUR = { who: 'Cy', text: 'four' }
const FIVE = { who: 'Dee', text: 'five' }

test('nothing new shows nothing: the panel is its pill', () => {
  assert.deepEqual(minimalMessages([ONE, TWO], [ONE, TWO]), [])
})

test('a message that arrived while stepped back shows with its sender', () => {
  assert.deepEqual(minimalMessages([ONE], [ONE, TWO]), [TWO])
})

test('a burst keeps the newest few, not the layout', () => {
  const shown = minimalMessages([ONE], [ONE, TWO, THREE, FOUR, FIVE])
  assert.equal(shown.length, MINIMAL_MAX)
  assert.deepEqual(shown, [THREE, FOUR, FIVE])
})

test('the first paint of a room is a baseline, not news', () => {
  // The panel that stepped back before it heard the room counts none of the
  // room's history, exactly as the unread count does not (T223).
  assert.deepEqual(minimalMessages([], [ONE, TWO]), [])
})

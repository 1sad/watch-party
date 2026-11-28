/**
 * Ticket 227: the room says who it is waiting for, and leaves a starving client
 * alone.
 *
 * Two rules, both kept in one function each. `ui/picture-area.ts`'s
 * `gateWaitingLine` is the picture area's one plain line while §6.5's gate is
 * open, and it must be read off the authority's `ready` frame — `waiting[]`
 * against the members the frame called online — never off anything a window
 * worked out for itself. `shared/timing.ts`'s `decideCorrection` is §6.7's "never
 * nudge a member that is buffering": a rate change on a starved client makes the
 * stall worse, so the test proves no nudge while `readyState < 3` and an
 * ordinary correction on the next sample once it is `>= 3`.
 *
 * This project has no DOM test (`App.svelte` draws the line from the same
 * function), so the rule is held here, the way `ui/room-view.ts`'s rules are.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { gateWaitingLine } from '../../src/ui/picture-area.ts'
import { decideCorrection, type CorrectionInput } from '../../src/shared/timing.ts'

/** Five members mid-gate, with `unacked` of them still owed an answer (§5). */
function midGate(unacked: number): { ready: string[]; waiting: string[] } {
  const ids = ['sam', 'alex', 'jo', 'kim', 'lee']
  return { ready: ids.slice(0, ids.length - unacked), waiting: ids.slice(ids.length - unacked) }
}

test('two unacked of five reads "waiting for 2 of 5" (T227, §6.5 step 3)', () => {
  assert.deepEqual(midGate(2), { ready: ['sam', 'alex', 'jo'], waiting: ['kim', 'lee'] })
  assert.equal(gateWaitingLine(midGate(2)), 'waiting for 2 of 5')
})

test('one unacked of five reads "waiting for 1 of 5" (T227)', () => {
  assert.equal(gateWaitingLine(midGate(1)), 'waiting for 1 of 5')
})

test('an empty waiting[] is no line at all: §6.5 step 4 releases the gate there', () => {
  // The room starts on the release, so the count "0 of 5" is a state no window
  // is ever shown — and a closed gate (`null`) says nothing either.
  assert.equal(gateWaitingLine(midGate(0)), null)
  assert.equal(gateWaitingLine(null), null)
})

/**
 * One report's inputs to §6.3's ladder. The drift is 0.8 s ahead of the room —
 * inside the nudge band, so the only thing that can stop the rate change is the
 * buffering guard itself — with the two strikes §6.3 requires and no correction
 * before it.
 */
function ahead(readyState: number, extra: Partial<CorrectionInput> = {}): CorrectionInput {
  return {
    drift: 0.8,
    playing: true,
    readyState,
    driftStrikes: 2,
    lastCorrectionAt: null,
    nowMs: 10_000,
    target: 30,
    ...extra,
  }
}

test('no rate nudge while the player is buffering (T227, §6.7)', () => {
  for (const readyState of [0, 1, 2]) {
    const decision = decideCorrection(ahead(readyState))
    assert.equal(decision.action, 'none', `readyState ${readyState} is a starved client`)
    assert.equal(decision.rate, 1, 'a starved client keeps its own rate')
  }
  // A drift past §6.3's hard-seek threshold waits too: §6.7 says "correct only by
  // hard seek at an idle moment, or wait", and the authority cannot see idle.
  assert.deepEqual(decideCorrection(ahead(1, { drift: 6 })), { action: 'none', rate: 1 })
})

test('the next sample after readyState >= 3 gets the ordinary correction (T227, §6.7)', () => {
  const decision = decideCorrection(ahead(4))
  assert.equal(decision.action, 'nudge', 'a client that can play again is moved by §6.3')
  assert.equal(decision.rate, 0.95, 'ahead of the room, so it slows down')
  assert.equal(decision.target, 30)
})

test('a starved member is never given a rate, playing or paused (T227, §6.7)', () => {
  // §6.7 allows a hard seek at an idle moment, and a paused room's snap is one;
  // what a starved client must never get is a rate change.
  for (const playing of [true, false]) {
    const decision = decideCorrection(ahead(1, { playing }))
    assert.notEqual(decision.action, 'nudge')
    assert.equal(decision.rate, 1)
  }
})

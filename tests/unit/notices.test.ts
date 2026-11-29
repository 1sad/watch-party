/**
 * Ticket 149: a notice has an end.
 *
 * The owner's chat ended one evening with three lines that never went away, so a
 * notice that never ends read as a new message every time the eye came back. The
 * lifetime decision lives in `src/ui/notices.ts` (the page has no DOM test) and is
 * proved here: a timer, a condition, and the person's own dismiss.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { dismissNotice, raiseNotice, reapNotices, type Notice } from '../../src/ui/notices.ts'
import {
  RECONNECT_NOTICE_ID,
  RECONNECT_NOTICE_MS,
  RECONNECT_SENTENCE,
  reconnectNotice,
  replacedPlayer,
} from '../../src/ui/notices.ts'
import {
  TRANSFER_DEMOTED_SENTENCE,
  TRANSFER_PROMOTED_SENTENCE,
  authorityLine,
} from '../../src/ui/notices.ts'

/** Raised at 1_000 with ten seconds to run, as the mute is. */
const MUTE: Notice = { id: 'mute', text: 'chat is muted for 10 seconds', until: 11_000 }

test('a notice with a ten-second end is there at 9.9 s and absent at 10.1 s', () => {
  const raised = raiseNotice([], MUTE)
  assert.equal(raised.length, 1)

  const before = reapNotices(raised, 10_900)
  assert.deepEqual(
    before.map((entry) => entry.id),
    ['mute'],
  )

  const after = reapNotices(before, 11_100)
  assert.deepEqual(after, [])
})

test('a notice whose condition turns false is absent at the next tick', () => {
  let waiting = true
  const raised = raiseNotice([], { id: 'align', text: 'not caught up yet', when: () => waiting })

  const still = reapNotices(raised, 5_000)
  assert.deepEqual(
    still.map((entry) => entry.id),
    ['align'],
  )

  waiting = false
  assert.deepEqual(reapNotices(still, 5_250), [])
})

test('dismiss removes the notice at once, and only it', () => {
  const raised = raiseNotice(raiseNotice([], MUTE), {
    id: 'flood',
    text: 'too many messages in a row',
  })

  const dismissed = dismissNotice(raised, 'mute')
  assert.deepEqual(
    dismissed.map((entry) => entry.id),
    ['flood'],
  )
  // Well before either end, so only the dismiss could have removed it.
  assert.deepEqual(
    reapNotices(dismissed, 0).map((entry) => entry.id),
    ['flood'],
  )
})

test('raising the same id again replaces its line instead of stacking a second', () => {
  const first = raiseNotice([], MUTE)
  const second = raiseNotice(first, { ...MUTE, until: 12_000, text: 'chat is muted for 10 seconds' })

  assert.equal(second.length, 1)
  assert.equal(second[0].until, 12_000)
  assert.deepEqual(
    reapNotices(second, 11_100).map((entry) => entry.id),
    ['mute'],
  )
})

/**
 * T242: §14's "The page's player is replaced by the site mid-film" row. The
 * realign already lands on the room's position (ADR-029); what it must not do is
 * land silently. The decision split here is the one the page cannot show twice -
 * which election is a replacement, and when the line goes.
 */

test("a page load's first player and an ordinary report are not a replacement", () => {
  // `appeared` is an empty slot filled - a page load or a commit - and `null` is
  // a report where nothing changed. Neither has a player to reconnect to.
  assert.equal(replacedPlayer('appeared'), false)
  assert.equal(replacedPlayer(null), false)
  // The site rebuilt the player where the page already was playing one.
  assert.equal(replacedPlayer('replaced'), true)
  assert.equal(replacedPlayer('removed'), true)
  assert.equal(replacedPlayer('outscored'), true)
})

test('the replacement line says so, and its own stretch ends it', () => {
  const line = reconnectNotice(1_000, () => true)
  assert.equal(line.id, RECONNECT_NOTICE_ID)
  assert.equal(line.text, RECONNECT_SENTENCE)
  assert.equal(line.until, 1_000 + RECONNECT_NOTICE_MS)

  const raised = raiseNotice([], line)
  assert.deepEqual(
    reapNotices(raised, 1_000 + RECONNECT_NOTICE_MS - 1).map((entry) => entry.id),
    [RECONNECT_NOTICE_ID],
  )
  assert.deepEqual(reapNotices(raised, 1_000 + RECONNECT_NOTICE_MS), [])
})

test('the replacement line is gone the tick the realign lands, before its stretch', () => {
  let waiting = true
  const raised = raiseNotice([], reconnectNotice(1_000, () => waiting))
  assert.deepEqual(
    reapNotices(raised, 2_000).map((entry) => entry.id),
    [RECONNECT_NOTICE_ID],
  )

  // The replaced element reported from the room's position: the page stops
  // waiting, and the line goes well inside its own stretch.
  waiting = false
  assert.deepEqual(reapNotices(raised, 2_250), [])
})

test('a second replacement in the same stretch is still one line', () => {
  const first = raiseNotice([], reconnectNotice(1_000, () => true))
  const second = raiseNotice(first, reconnectNotice(1_500, () => true))

  assert.equal(second.length, 1)
  assert.equal(second[0].id, RECONNECT_NOTICE_ID)
  assert.equal(second[0].until, 1_500 + RECONNECT_NOTICE_MS)
})

/**
 * T251: `spec.md` §14 row 4 (R22). A transfer re-seats every window through a
 * `welcome` that already carries the new holder, and the transfer's own frame
 * arrives right behind it - so the window's belief *before* the welcome is what
 * says whether the room moved. The five shapes below are the three the ticket
 * names and the two the frames can also produce: the new host's line, the others'
 * line, a demoted seat's silence (T248's target: "someone else has the room", never
 * "X has the room now"), a first seat's silence, and a repeat's silence.
 */
test('a transfer says row 4’s line once, and a demoted seat never says row 4’s others line', () => {
  // The successor's own window: it believed the old host held the room, and the
  // welcome beside the frame names this window. Row 4's words for the new host.
  assert.equal(
    authorityLine({
      holderId: 'b',
      selfId: 'b',
      believedId: 'b',
      beforeWelcomeId: 'a',
      holderName: 'Sam',
    }),
    TRANSFER_PROMOTED_SENTENCE,
  )

  // Every other window: re-seated the same way, and row 4's words name the host.
  assert.equal(
    authorityLine({
      holderId: 'b',
      selfId: 'c',
      believedId: 'b',
      beforeWelcomeId: 'a',
      holderName: 'Sam',
    }),
    'Sam has the room now',
  )
  // A roster row this window cannot read still says the line, without a name.
  assert.equal(
    authorityLine({
      holderId: 'b',
      selfId: 'c',
      believedId: 'b',
      beforeWelcomeId: 'a',
      holderName: null,
    }),
    'Another window has the room now',
  )

  // A seat that was demoted rather than promoted: the welcome already said §14
  // row 5's sentence, so the frame says nothing - it must never overwrite it with
  // "X has the room now" (T248).
  assert.equal(
    authorityLine({
      holderId: 'b',
      selfId: 'a',
      believedId: 'b',
      beforeWelcomeId: 'a',
      holderName: 'Sam',
    }),
    null,
  )
  // ... and the frame the step-down sends before the close that re-dials it is
  // the seat's own §14 row 5 sentence (T247d), not row 4's others line.
  assert.equal(
    authorityLine({
      holderId: 'b',
      selfId: 'a',
      believedId: 'a',
      beforeWelcomeId: null,
      holderName: 'Sam',
    }),
    TRANSFER_DEMOTED_SENTENCE,
  )

  // A window that joined after the transfer happened reads who holds the room,
  // but nothing moved for it: a first seat says nothing.
  assert.equal(
    authorityLine({
      holderId: 'b',
      selfId: 'd',
      believedId: 'b',
      beforeWelcomeId: null,
      holderName: 'Sam',
    }),
    null,
  )

  // A re-dial after the transfer re-seats the window on the holder it already
  // knew: the same holder again is not news, and the line is said once (T248).
  assert.equal(
    authorityLine({
      holderId: 'b',
      selfId: 'c',
      believedId: 'b',
      beforeWelcomeId: 'b',
      holderName: 'Sam',
    }),
    null,
  )
})

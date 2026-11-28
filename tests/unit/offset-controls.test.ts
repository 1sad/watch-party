/**
 * Ticket 230: one press puts a member back in line with the room.
 *
 * §4.5's offset is **one number with one sign**, applied on both sides of the
 * comparison: `expectedFor(member) = expected(room) + timelineOffset`, and a
 * member's own `report` is turned back into room time with the same sign
 * (`reportFrom`). The controls are §4.5's two: "Align here" (paused:
 * `my.position − room.position`, the offset being how far **my** copy runs ahead
 * of the room's, so a press leaves the picture exactly where it is) and the
 * deliberately two-way nudges −5 / −1 / +1 / +5.
 *
 * Three things have to be true for the press to mean anything, and this file
 * holds all three:
 *
 * 1. the pair of timing functions round-trips a non-zero offset, and a target
 *    before the start of the film is held at 0 rather than made negative;
 * 2. the room **knows** the value — §5's `setOffset` stores it on that member's
 *    row and re-broadcasts `members`, so every window computes the same target;
 * 3. §6.7's silence — for two seconds after the change the ladder issues no
 *    nudge, no seek and no snap for that member (otherwise the 5 s a press adds
 *    is read as 5 s of drift and hard-sought away), and after it the ladder
 *    resumes with the offset in the target, so an aligned member reads no drift
 *    at all.
 *
 * §4.5's trap is deliberately untouched: nothing here reads `timelineDuration`
 * to work out a value. The duration delta flags a copy (ticket 229); only a
 * position the person can see aligns one (ADR-021).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { MembersFrame, Playback, StateFrame } from '../../src/shared/protocol.ts'
import { createRoom, type RoomState } from '../../src/server/room.ts'
import { attachRoomSocket } from '../../src/server/socket.ts'
import {
  OFFSET_SUPPRESS_MS,
  alignOffset,
  expected,
  reportFrom,
  seekTargetFor,
  targetFor,
} from '../../src/shared/timing.ts'
import { planFromState } from '../../src/shared/site-player.ts'
import {
  OFFSET_NUDGES,
  nudgedOffset,
  offsetControlsShown,
  offsetLabel,
} from '../../src/ui/room-view.ts'
import { ScriptedClient } from '../support/client.ts'
import type { WebSocketServer } from 'ws'

const CODE = 'OFF0001'
const PAGE = 'https://www.example.test/watch'
const OWNER = 'sam'
const DUB = 'alex'

/** A paused room at 12.5 s of a 60 s film — the shape §4.5's arithmetic is stated on. */
function pausedAt(position: number): Playback {
  return { playing: false, position, updatedAt: 0, rate: 1, timelineDuration: 60 }
}

/** The site view's elected element, as `PlayerCandidate` describes one. */
function player(t: number) {
  return {
    source: 'frame-a',
    href: PAGE,
    id: 1,
    w: 1280,
    h: 720,
    readyState: 4,
    hasSrc: true,
    playing: false,
    duration: 60,
    t,
    paused: true,
    buffered: 60,
    rate: 1,
  }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------------------
// §4.5's one sign, on both sides of the comparison.
// ---------------------------------------------------------------------------

test('targetFor and reportFrom round-trip a non-zero offset (T230, §4.5, §6.7)', () => {
  const playback = pausedAt(12.5)

  // The dub with the 5 s front logo: the member's copy runs 5 s ahead, so where
  // that member's playhead belongs is the room's position + 5.
  const dub = { timelineOffset: 5 }
  const sub = { timelineOffset: -5 }
  assert.equal(targetFor(playback, dub, 0), 17.5, 'a +5 copy belongs 5 s further into the film')
  assert.equal(targetFor(playback, sub, 0), 7.5, 'a -5 copy belongs 5 s earlier')

  // The other half of the same sign: a member standing exactly on its own target
  // reports the room's position back, so the room reads no drift at all.
  assert.equal(reportFrom(targetFor(playback, dub, 0), dub), playback.position)
  assert.equal(reportFrom(targetFor(playback, sub, 0), sub), playback.position)

  // And a member with no offset is the room itself, which is every file room
  // (§4.5's scope, §7.2).
  assert.equal(targetFor(playback, { timelineOffset: 0 }, 0), playback.position)
})

test('a target before the start of the film is held at 0, never made negative (T230, §4.5)', () => {
  const early = pausedAt(2)
  const behind = { timelineOffset: -5 }

  // §4.5: `roomPosition + offset < 0` is a negative offset early in a film. The
  // member holds at 0 and waits for the room rather than seeking past the start.
  assert.equal(targetFor(early, behind, 0), -3, 'the raw sum is negative - which is the case to clamp')
  assert.equal(seekTargetFor(early, behind, 0), 0, 'the seek target is the start of the film')

  // The page that moves the playhead reads the same floor: the plan's target is
  // 0, so nothing ever writes a negative `currentTime`.
  const plan = planFromState(early, 4, 'seek', player(2), 0, behind.timelineOffset)
  assert.equal(plan?.command.kind, 'playerCommand')
  assert.equal(plan?.command.target, 0, 'the client holds at 0 instead of seeking past the start')

  // A room that knows its length keeps a seek a quarter second short of the end.
  assert.equal(seekTargetFor(pausedAt(58), { timelineOffset: 5 }, 0, 60), 59.75)
})

// ---------------------------------------------------------------------------
// The panel's own arithmetic (§4.5's controls).
// ---------------------------------------------------------------------------

test('"Align here" is my.position − room.position, and the nudges are signed both ways (T230, §4.5)', () => {
  // The dub is 5 s ahead of the room: the room is at 12.5 and this member's
  // picture is at 17.5, so the offset is +5 — the sign §4.5's table gives a copy
  // that "runs 5 s ahead", and the sign that leaves the picture where it is.
  assert.equal(alignOffset(12.5, 17.5), 5)
  // The room is the dub and this member is the sub: −5.
  assert.equal(alignOffset(12.5, 7.5), -5)
  // Already in line: nothing to do, and no floating-point dust is shown to them.
  assert.equal(alignOffset(12.5, 12.5), 0)

  // The press is silent by construction: the offset it sets, added to the room's
  // position, *is* the member's own playhead, so the new target is where the
  // picture already was (§4.5's purpose, and the live read's "must not jump").
  assert.equal(12.5 + alignOffset(12.5, 17.5), 17.5)
  assert.equal(12.5 + alignOffset(12.5, 7.5), 7.5)

  // The round trip, through the shared module's own pair (T226c: one home for
  // the sign): the value a press stores is exactly the one whose target is the
  // member's own playhead, so the room and the picture cannot disagree.
  const room = 12.5
  const mine = room + 5
  const pressed = alignOffset(room, mine)
  assert.equal(pressed, 5, 'alignOffset(room, room + 5) is +5')
  assert.equal(
    targetFor(pausedAt(room), { timelineOffset: pressed }, 0),
    mine,
    'the target the room computes from the press is where the picture already was',
  )

  assert.deepEqual([...OFFSET_NUDGES], [-5, -1, 1, 5], '§4.5’s nudge set, deliberately two-way')
  assert.equal(nudgedOffset(5, 1), 6)
  assert.equal(nudgedOffset(-5, -1), -6)
  assert.equal(nudgedOffset(0, 5), 5)

  assert.equal(offsetLabel(5), 'your copy runs +5.0 s')
  assert.equal(offsetLabel(-1), 'your copy runs −1.0 s')
  assert.equal(offsetLabel(0), 'in line with the room')

  // §4.5's scope, §7.2: website mode only. A file room hands everyone the same
  // bytes, so the panel is not drawn and the value stays 0.
  assert.equal(offsetControlsShown({ page: PAGE, media: null }), true)
  assert.equal(offsetControlsShown({ page: null, media: null }), false)
  assert.equal(
    offsetControlsShown({
      page: null,
      media: { kind: 'file', id: 'm1', title: 'film.mp4', duration: 60, contentType: 'video/mp4' },
    }),
    false,
    'a file room hides the controls entirely',
  )
})

// ---------------------------------------------------------------------------
// The room's side, over real sockets and a clock the test moves.
// ---------------------------------------------------------------------------

interface Harness {
  room: RoomState
  clients: ScriptedClient[]
  /** The authority's clock, in millis; the room and its sockets both read it. */
  advance(ms: number): void
  close(): Promise<void>
}

/**
 * One authority with a fake clock, and the given members seated. The room is on
 * a **website** because that is the only room §4.5 gives an offset to; the file
 * room's refusal is held by `room-over.test.ts`, which already sends a
 * `setOffset` at a room with no page and asserts the value stays 0.
 */
async function openRoom(members: number): Promise<Harness> {
  let at = 1_000_000
  const clock = (): number => at
  const room = createRoom(CODE, clock)
  room.page = PAGE
  const server = createServer()
  const wss: WebSocketServer = attachRoomSocket(server, room, { now: clock })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const { port } = server.address() as AddressInfo

  const names = [OWNER, DUB]
  const clients: ScriptedClient[] = []
  for (let index = 0; index < members; index += 1) {
    clients.push(await ScriptedClient.open(port, CODE, names[index]))
  }

  return {
    room,
    clients,
    advance: (ms) => {
      at += ms
    },
    close: async () => {
      await Promise.all(clients.map((client) => client.close()))
      for (const socket of wss.clients) socket.terminate()
      await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())))
    },
  }
}

/** §5's `report`, as a page sends it: a measurement of this member's own copy. */
function sendReport(client: ScriptedClient, position: number): void {
  client.send({
    type: 'report',
    position,
    readyState: 4,
    buffered: 60,
    rate: 1,
    duration: 60,
    origin: PAGE,
    rtt: 0,
  })
}

/** Every correction the room aimed at this member since `from`. */
function corrections(clients: readonly ScriptedClient[], from: number): string[] {
  return clients
    .flatMap((client) => client.frames.slice(from))
    .map((record) => record.frame.type)
    .filter((type) => type === 'state' || type === 'nudge')
}

test('`setOffset` is the room’s: the value is stored, broadcast, and the ladder is silent for 2 s (T230, §5, §6.7)', async () => {
  const harness = await openRoom(2)
  try {
    const [sam, alex] = harness.clients as [ScriptedClient, ScriptedClient]
    assert.equal(harness.room.members.get(sam.selfId)?.timelineOffset, 0, 'everyone starts in line')

    // The room is playing, so a drift this size would be a hard seek (§6.3).
    await sam.play(0)
    // Both windows have seen that `state` before the marker: what follows it is
    // only what this test's own frames cause.
    await alex.next((seen) => seen.type === 'state')
    harness.advance(2000)

    alex.send({ type: 'setOffset', timelineOffset: 5 })

    // §5's `members` is the frame that carries it: every window computes this
    // member's target from the room's number, not from a local copy.
    const { frame } = await alex.next(
      (seen) =>
        seen.type === 'members' &&
        seen.members.some((row) => row.id === alex.selfId && row.timelineOffset === 5),
    )
    const broadcast = frame as MembersFrame
    assert.equal(
      broadcast.members.find((row) => row.id === alex.selfId)?.timelineOffset,
      5,
      'the member’s own row carries the value',
    )
    assert.equal(harness.room.members.get(alex.selfId)?.timelineOffset, 5, 'the authority stored it')
    assert.equal(
      harness.room.members.get(sam.selfId)?.timelineOffset,
      0,
      'it is that member’s own number: nobody else’s row moved',
    )
    assert.equal(
      alex.frames.some(
        (record) => record.frame.type === 'chat' && /offset|align|cop/i.test(String(record.frame.text)),
      ),
      false,
      'R34: nothing about an offset is a chat line',
    )

    const at = expected(harness.room.playback, 1_002_000)
    const correctionMark = alex.frames.length
    // Two bad reports in a row, the shape §6.3 needs before it may correct at
    // all: this member's playhead is still on the room's position, which with a
    // +5 offset is 5 s short of where its own copy belongs.
    sendReport(alex, at)
    await delay(120)
    sendReport(alex, at)
    await delay(160)

    assert.deepEqual(
      corrections([alex], correctionMark),
      [],
      'inside §6.7’s 2 s a setOffset earns no nudge, no seek and no snap',
    )
    assert.equal(
      harness.room.members.get(alex.selfId)?.driftStrikes,
      0,
      'and no strike is taken while the ladder is silent',
    )
    assert.equal(OFFSET_SUPPRESS_MS, 2000, '§6.7 states two seconds, and this is the one home of it')
  } finally {
    await harness.close()
  }
})

test('after the 2 s the ladder resumes with the offset in the target, and then reads no drift (T230, §6.3, §6.7)', async () => {
  const harness = await openRoom(2)
  try {
    const [sam, alex] = harness.clients as [ScriptedClient, ScriptedClient]
    await sam.play(0)
    await alex.next((seen) => seen.type === 'state')
    harness.advance(2000)
    alex.send({ type: 'setOffset', timelineOffset: 5 })
    await alex.next(
      (seen) =>
        seen.type === 'members' &&
        seen.members.some((row) => row.id === alex.selfId && row.timelineOffset === 5),
    )

    // Inside the window the room says nothing about this member.
    const inside = alex.frames.length
    sendReport(alex, expected(harness.room.playback, 1_002_000))
    await delay(140)
    assert.deepEqual(corrections([alex], inside), [], '§6.7’s silence holds while it lasts')

    // The window ends; the same measurement is now the ladder's business, and
    // the place it sends this member is the target **with** the +5 in it.
    harness.advance(OFFSET_SUPPRESS_MS + 1)
    const at = expected(harness.room.playback, 1_004_001)
    const resumed = alex.frames.length
    sendReport(alex, at)
    await delay(140)
    sendReport(alex, at)
    await delay(160)

    const spoken = alex.frames
      .slice(resumed)
      .filter((record) => record.frame.type === 'state' || record.frame.type === 'nudge')
    assert.ok(spoken.length > 0, 'the ladder resumes: a 5 s gap is corrected')
    const moved = spoken.find((record) => record.frame.type === 'state')
    assert.ok(moved !== undefined, '5 s behind is past §6.3’s hard-seek bound, so it is a seek')
    // §5's `state` carries the **room's** timeline; each page adds its own offset
    // to it (§6.7), so the place this frame puts alex is `position + 5` — and
    // that has to be the target the room decided on, or the page lands 5 s past
    // it and the ladder chases its own correction for ever.
    const wire = (moved.frame as StateFrame).playback.position
    assert.ok(
      Math.abs(wire + 5 - (at + 5)) < 0.05,
      `the correction's target is alex's own (${wire} + 5 against ${at + 5})`,
    )

    // §6.7: "the ladder is unchanged" — a member standing where its own copy
    // belongs reports the room's position back and reads no drift, so the room
    // never chases a member that is aligned.
    const alignedAt = expected(harness.room.playback, 1_004_001)
    const quiet = alex.frames.length
    sendReport(alex, alignedAt + 5)
    await delay(140)
    sendReport(alex, alignedAt + 5)
    await delay(160)
    assert.deepEqual(
      corrections([alex], quiet),
      [],
      'an offsetted member on its own target is not chased',
    )
    assert.equal(
      harness.room.playback.timelineDuration,
      60,
      'the offset never moves the room’s timeline - §4.5’s trap is that the duration is not a source',
    )
  } finally {
    await harness.close()
  }
})

test('the offset is per member: one window’s press moves no one else (T230, §4.5)', async () => {
  const harness = await openRoom(2)
  try {
    const [sam, alex] = harness.clients as [ScriptedClient, ScriptedClient]
    sam.send({ type: 'setOffset', timelineOffset: -1 })
    await sam.next(
      (seen) =>
        seen.type === 'members' &&
        seen.members.some((row) => row.id === sam.selfId && row.timelineOffset === -1),
    )

    // The row is Sam's alone: Alex's copy is still the room's, and setting one
    // member's offset leaves every other row exactly where it was.
    const rows = harness.room.members
    assert.equal(rows.get(sam.selfId)?.timelineOffset, -1)
    assert.equal(rows.get(alex.selfId)?.timelineOffset, 0)
    assert.deepEqual(
      alex.welcome.members.map((row) => row.timelineOffset),
      [0, 0],
      'nothing had been set when Alex joined',
    )
  } finally {
    await harness.close()
  }
})

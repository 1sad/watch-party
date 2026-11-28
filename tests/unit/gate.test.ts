/**
 * Ticket 226: §6.5's ready gate, as the room runs it.
 *
 * The gate is a state machine over §5's two frames — `ready{ready[], waiting[],
 * deadline}` out, `readyAck{}` in — so what it does at each of its four moments
 * is proved here, with the authority's clock moved by hand rather than waited
 * on: the seek that opens it, the acks that fill it, a second ack, a member who
 * joins while it is open, and the two releases (everyone answered, or the 8 s
 * deadline passed with the acks it has).
 *
 * The target is §6.5 step 3's "seek to its own target first", and §6.7's offset
 * is the one thing a client adds to the room's position. Nothing here derives
 * that target: it is `timing.ts`'s `targetFor`, read with a non-zero offset so
 * the sign is proved and not assumed.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import type { Member } from '../../src/shared/protocol.ts'
import {
  ackReadyGate,
  applyCommand,
  createRoom,
  gateFrame,
  gateIsDue,
  joinRoom,
  releaseReadyGate,
  type RoomState,
} from '../../src/server/room.ts'
import { GATE_DEADLINE_MS, scheduledStartAt, targetFor } from '../../src/shared/timing.ts'

const CODE = 'GATE001'

function member(id: string, extra: Partial<Member> = {}): Member {
  return {
    id,
    name: id,
    joinedAt: 0,
    transport: 'app',
    status: 'online',
    lastSeen: 0,
    rtt: 0,
    timelineOffset: 0,
    source: null,
    driftStrikes: 0,
    ready: false,
    address: null,
    ...extra,
  }
}

/** A room with these members seated; the first one is the owner, so it may seek. */
function seated(ids: readonly string[]): RoomState {
  const room = createRoom(CODE, () => 0)
  ids.forEach((id, index) => {
    joinRoom(room, member(id, { joinedAt: index }), { isLocal: index === 0 })
  })
  return room
}

/** §6.5 step 1: the owner seeks while the room is playing. */
function seekWhilePlaying(room: RoomState, at: number): void {
  const outcome = applyCommand(room, room.owner as string, { type: 'seek', position: 30, wasPlaying: true }, () => at)
  assert.equal(outcome.ok, true)
  assert.equal(outcome.ok && outcome.applied, true)
}

test('a seek while playing pauses the room on the target and opens the gate (§6.5)', () => {
  const room = seated(['sam', 'alex'])
  const openedAt = 1000
  seekWhilePlaying(room, openedAt)

  assert.equal(room.playback.playing, false, 'the room pauses rather than playing now')
  assert.equal(room.playback.position, 30)
  assert.equal(room.playback.startAt, undefined, 'the beat belongs to the release, not the press')
  assert.ok(room.gate, 'a seek while playing opens a gate')

  const frame = gateFrame(room)
  assert.deepEqual(frame, {
    type: 'ready',
    ready: [],
    waiting: ['sam', 'alex'],
    deadline: openedAt + GATE_DEADLINE_MS,
  })
})

test('an all-ack release carries the scheduled start (§6.5 step 4, §6.4)', () => {
  const room = seated(['sam', 'alex'])
  seekWhilePlaying(room, 5000)

  assert.deepEqual(ackReadyGate(room, 'sam'), { changed: true, complete: false })
  assert.deepEqual(ackReadyGate(room, 'alex'), { changed: true, complete: true })
  assert.deepEqual(gateFrame(room)?.waiting, [], 'every ack is in before the release')

  const releasedAt = 6000
  const released = releaseReadyGate(room, releasedAt)
  assert.ok(released)
  // §6.4's number, from §6.4's function: no RTT known, so the 1.5 s floor.
  assert.equal(released.startAt, scheduledStartAt(releasedAt, 0))
  assert.equal(room.playback.startAt, released.startAt)
  assert.equal(room.playback.playing, true)
  assert.equal(room.playback.position, 30, 'the beat is the seek target, never the old position')
  assert.equal(room.playback.updatedAt, released.startAt, '§5: the position is valid at the beat')
  assert.equal(room.gate, null, 'a released gate is gone')
  assert.deepEqual(released.ready, ['sam', 'alex'])
  assert.deepEqual(released.waiting, [])
})

test('the deadline releases with the acks it has (§6.5 step 4)', () => {
  const room = seated(['sam', 'alex', 'robin'])
  seekWhilePlaying(room, 9000)
  const gate = room.gate
  assert.ok(gate)

  ackReadyGate(room, 'sam')
  assert.equal(gateIsDue(room, gate.deadline - 1), false, 'the deadline has not passed')
  assert.equal(gateIsDue(room, gate.deadline), true)

  const released = releaseReadyGate(room, gate.deadline)
  assert.ok(released)
  assert.deepEqual(released.ready, ['sam'], 'the acks it has')
  assert.deepEqual(released.waiting, ['alex', 'robin'], 'the members it waited out')
  assert.equal(room.playback.playing, true, 'the room starts anyway — nobody is left stopped')
  assert.equal(room.playback.startAt, scheduledStartAt(gate.deadline, 0))
})

test('a second ack changes nothing (the gate is a set, not a count)', () => {
  const room = seated(['sam', 'alex'])
  seekWhilePlaying(room, 0)
  ackReadyGate(room, 'sam')
  const before = gateFrame(room)

  assert.deepEqual(ackReadyGate(room, 'sam'), { changed: false, complete: false })
  assert.deepEqual(gateFrame(room), before, 'the same halves, unchanged')
})

test('a member who joins while the gate is open is not owed one (§6.5)', () => {
  const room = seated(['sam', 'alex'])
  seekWhilePlaying(room, 0)
  joinRoom(room, member('robin', { joinedAt: 9 }), { isLocal: false })

  assert.deepEqual(gateFrame(room)?.waiting, ['sam', 'alex'], 'the gate owes what it owed when it opened')
  // Their ack is not news either: they were never in the waiting half.
  assert.deepEqual(ackReadyGate(room, 'robin'), { changed: false, complete: false })
  assert.deepEqual(gateFrame(room)?.ready, [])
})

test('the `ready` halves are the online members, split and disjoint', () => {
  const room = seated(['sam', 'alex', 'robin'])
  const robin = room.members.get('robin')
  assert.ok(robin)
  // ADR-049: an offline row is not a window the room is waiting for.
  robin.status = 'offline'
  seekWhilePlaying(room, 0)

  const frame = gateFrame(room)
  assert.ok(frame)
  const online = [...room.members.values()]
    .filter((one) => one.status === 'online')
    .map((one) => one.id)
    .sort()
  assert.deepEqual([...frame.ready, ...frame.waiting].sort(), online)
  assert.deepEqual(
    frame.ready.filter((id) => frame.waiting.includes(id)),
    [],
    'no member is in both halves',
  )
})

test("the gate's target is this member's own, timelineOffset included (§6.7)", () => {
  const room = seated(['sam', 'alex'])
  seekWhilePlaying(room, 0)
  const alex = room.members.get('alex')
  assert.ok(alex)
  alex.timelineOffset = -4.25

  // §6.5 step 3, from the paused playhead the gate is holding the room on.
  assert.equal(targetFor(room.playback, alex, 0), 30 - 4.25)
  assert.equal(targetFor(room.playback, room.members.get('sam') as Member, 0), 30, 'a zero offset is the room')

  const released = releaseReadyGate(room, 100)
  assert.ok(released)
  // The same offset still leads the room's position once the beat is set.
  assert.equal(targetFor(room.playback, alex, released.startAt), 30 - 4.25)
})

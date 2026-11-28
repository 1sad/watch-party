/**
 * T02 / ADR-061: the room as a value.
 *
 * Two facts are worth a unit test because they are the ones a mistake would
 * hide until an evening broke:
 *
 * - the `roomState` frame round-trips through the wire and back into a room,
 *   and the proof itself is nowhere in it (only `sha256(proof)`);
 * - a hello that proves a seat is that seat, and one that cannot is a stranger
 *   that inherits nothing - not the name, not the offset, not the control.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { CHAT_BUFFER_SIZE } from '../../src/shared/chat.ts'
import type { Member, RoomStateFrame } from '../../src/shared/protocol.ts'
import {
  createRoom,
  joinRoom,
  postChat,
  proofHash,
  type RoomState,
} from '../../src/server/room.ts'
import { replicateRoom, roomFromReplica } from '../../src/server/replica.ts'

function member(id: string, name: string, joinedAt: number): Member {
  return {
    id,
    name,
    joinedAt,
    transport: 'app',
    status: 'online',
    lastSeen: joinedAt,
    rtt: 0,
    timelineOffset: 0,
    source: null,
    driftStrikes: 0,
    ready: false,
    address: null,
  }
}

interface Seated {
  room: RoomState
  /** The proofs the two seats were issued, so a test can prove none of them travel. */
  proofs: string[]
}

/**
 * A website room with something of everything: two seats, one of them granted
 * control, an offset on the other, a page, a playing playhead, and more chat
 * than the ring buffer keeps (R5: a join after 120 sees 100).
 */
function roomWithEverything(): Seated {
  const room = createRoom('REPL01', () => 1000)
  const ada = joinRoom(room, member('ada', 'Ada', 1), { isLocal: true })
  const bea = joinRoom(room, member('bea', 'Bea', 2), { isLocal: false })
  assert.equal(ada.ok, true)
  assert.equal(bea.ok, true)
  if (!ada.ok || !bea.ok) throw new Error('the fixture room could not seat both members')

  // ADR-033: a grant is the room's, so a second seat may hold control too.
  room.controllers = ['ada', 'bea']
  const beat = room.members.get('bea')
  assert.notEqual(beat, undefined)
  if (beat !== undefined) beat.timelineOffset = 2.5

  room.page = 'https://example.com/watch?v=abc'
  room.playback = { playing: true, position: 12.5, updatedAt: 4000, rate: 1, startAt: 4000 }
  room.revision = 7

  for (let index = 0; index < 120; index += 1) {
    postChat(room, { kind: 'user', memberId: 'ada', name: 'Ada', text: `line ${index}` }, () => 1000 + index)
  }

  return { room, proofs: [ada.proof, bea.proof] }
}

test('T02: a roomState round-trips through the wire, and no proof value is in it', () => {
  const { room, proofs } = roomWithEverything()

  const frame = replicateRoom(room)
  assert.equal(frame.type, 'roomState')
  assert.equal(frame.epoch, room.authority.epoch, 'the frame names the room epoch')
  assert.equal(frame.chatTail.length, CHAT_BUFFER_SIZE, 'the room buffer, not a second copy of the number')
  assert.deepEqual(
    frame.seats.map((seat) => seat.id),
    ['ada', 'bea'],
    'seats follow the roster order',
  )
  assert.deepEqual(
    frame.seats.map((seat) => seat.controllers),
    [true, true],
    'a grant travels with the seat that holds it',
  )

  // ADR-053 rule 1 as amended by ADR-061: the hash is the only form that travels.
  const text = JSON.stringify(frame)
  for (const proof of proofs) {
    assert.equal(text.includes(proof), false, 'the proof itself is not in the frame')
  }
  assert.equal(text.includes('"proof"'), false, 'nor is there a field to put one in')
  for (const [index, seat] of frame.seats.entries()) {
    assert.equal(seat.proofHash, proofHash(proofs[index] as string), 'the seat carries sha256(proof)')
    assert.match(seat.proofHash, /^[0-9a-f]{64}$/)
  }

  // The frame crossed a socket as JSON, so the room is rebuilt from what arrived.
  const received = JSON.parse(JSON.stringify(frame)) as RoomStateFrame
  const restored = roomFromReplica(received, () => 5000)

  assert.equal(restored.code, room.code, 'the same room, not a new one')
  assert.equal(restored.owner, 'ada')
  assert.deepEqual(restored.controllers, ['ada', 'bea'], 'both grants survive the round trip')
  assert.equal(restored.page, room.page)
  assert.deepEqual(restored.playback, room.playback, 'the playhead it was holding')
  assert.equal(restored.chat.length, CHAT_BUFFER_SIZE, 'the tail it keeps')
  assert.equal(restored.chat.at(-1)?.text, 'line 119', 'the newest line, not the oldest')
  assert.equal(restored.members.get('bea')?.timelineOffset, 2.5, 'a seat keeps its own offset')

  // "A snapshot round-trips": the restored room re-replicates the frame it came
  // from, field for field - the strongest form of "answers the same welcome".
  assert.deepEqual(replicateRoom(restored), received)
})

test('T02: a hello proving its seat is that seat, and a wrong or missing proof inherits nothing', () => {
  const { room, proofs } = roomWithEverything()
  const [adaProof] = proofs
  assert.notEqual(adaProof, undefined)
  if (adaProof === undefined) return
  const restored = roomFromReplica(JSON.parse(JSON.stringify(replicateRoom(room))) as RoomStateFrame)

  // The right proof, with a name of its own that must not replace the seat's.
  const claimed = joinRoom(restored, member('ada', 'Someone else', 99), { isLocal: true, proof: adaProof })
  assert.equal(claimed.ok, true)
  if (!claimed.ok) return
  assert.equal(claimed.member.id, 'ada', 'the seat it proved')
  assert.equal(claimed.member.name, 'Ada', 'the seat keeps its own name')
  assert.equal(claimed.member.joinedAt, 1, 'and its join time')
  assert.equal(claimed.member.status, 'online', 'and is heard from again')
  assert.equal(claimed.proof, adaProof, 'the room cannot quote a proof, so the member keeps its own')
  assert.equal(claimed.seatClaimRefused, false)
  assert.deepEqual(restored.controllers, ['ada', 'bea'], 'no grant moved')
  assert.equal(restored.owner, 'ada')

  // A wrong proof: a fresh member, never that seat and never its control.
  const wrong = joinRoom(restored, member('ada', 'Quoted', 99), {
    isLocal: true,
    proof: 'f'.repeat(64),
  })
  assert.equal(wrong.ok, true)
  if (!wrong.ok) return
  assert.notEqual(wrong.member.id, 'ada', 'not the seat it named')
  assert.equal(wrong.member.name, 'Quoted', 'its own name')
  assert.equal(wrong.member.joinedAt, 99, 'its own join time')
  assert.equal(wrong.member.timelineOffset, 0, 'and none of the seat\'s offset')
  assert.equal(wrong.seatClaimRefused, true, 'the room says the claim was refused')
  assert.equal(restored.controllers.includes(wrong.member.id), false, 'control did not transfer')
  assert.equal(restored.members.get('ada')?.name, 'Ada', 'the seat itself is untouched')

  // No proof at all is the same answer (ADR-053: missing is not proved).
  const silent = joinRoom(restored, member('ada', 'Silent', 100), { isLocal: true })
  assert.equal(silent.ok, true)
  if (!silent.ok) return
  assert.notEqual(silent.member.id, 'ada')
  assert.equal(silent.seatClaimRefused, true)
  assert.equal(restored.controllers.includes(silent.member.id), false)
})

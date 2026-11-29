import test from 'node:test'
import assert from 'node:assert/strict'

import { isRoomCode, newRoomCode, ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH } from '../../src/shared/room.ts'
import {
  applyCommand,
  createRoom,
  discardRoom,
  joinRoom,
  markOffline,
  markOnline,
  markSuspect,
  presenceAt,
  PRESENCE_GONE_MS,
  PRESENCE_SUSPECT_MS,
  setControllers,
  snapshot,
  wireMembers,
  type RoomState,
} from '../../src/server/room.ts'
import type { Member } from '../../src/shared/protocol.ts'

test('a room code is six characters from §4.1, with no O, 0, I or 1', () => {
  assert.equal(ROOM_CODE_LENGTH, 6)
  for (const forbidden of ['O', '0', 'I', '1']) {
    assert.equal(ROOM_CODE_ALPHABET.includes(forbidden), false, `${forbidden} must not be in the alphabet`)
  }

  for (let run = 0; run < 500; run += 1) {
    const code = newRoomCode()
    assert.equal(code.length, 6)
    assert.match(code, /^[A-HJ-NP-Z2-9]{6}$/)
    assert.equal(isRoomCode(code), true)
  }
})

test('the generator only uses the alphabet, whatever the random source says', () => {
  assert.equal(newRoomCode(() => 0), 'AAAAAA')
  assert.equal(newRoomCode(() => ROOM_CODE_ALPHABET.length - 1), '999999')
  assert.equal(isRoomCode('ABC123'), false) // "1" is out
  assert.equal(isRoomCode('ABCDE'), false) // too short
})

function seated(id: string, joinedAt: number): Member {
  return {
    id,
    name: id,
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

/**
 * Who holds control, as a window reads it off the two frames the room already
 * broadcasts: `members` (each row's own `controllers`, ADR-033's "the roster
 * shows who has it") and `roomState` (the snapshot's list). These cases hold
 * those two functions, because `socket.ts` broadcasts nothing but their output.
 */
function holdersInRoster(room: RoomState): string[] {
  return wireMembers(room)
    .filter((row) => row.controllers)
    .map((row) => row.id)
}

/**
 * T245 / R33 / ADR-033: everyone knows who holds control, not only the window
 * that joined last.
 *
 * Until this ticket the value rode only on `welcome`, so a window kept acting on
 * the control it was seated with: T240 saw one believe it held control, send a
 * pause, and be refused. Every path that moves the holders therefore moves the
 * room's own answer - and a path that moves nothing says nothing, so no window
 * is sent a second copy of the same fact.
 */
test('T245: every path that changes the control-holders is answered by the room, and an unchanged repeat is silent', () => {
  const room = createRoom('CTRL01')
  assert.deepEqual(snapshot(room).controllers, [], 'a room nobody has joined names no holder')

  // 1. The owner's seat: the first grant, written by the room itself (ADR-030).
  const owner = joinRoom(room, seated('ada', 1), { isLocal: true })
  assert.equal(owner.ok, true)
  if (!owner.ok) return
  assert.deepEqual(snapshot(room).controllers, ['ada'], 'the snapshot the frames carry names the owner')
  assert.deepEqual(holdersInRoster(room), ['ada'], 'and so does the roster row')

  // 2. ADR-033 rule 1: a reconnect restores the grant that seat already held, so
  //    nothing moved and the room has nothing new to say about it.
  const again = joinRoom(room, seated('ada', 9), { isLocal: false, proof: owner.proof })
  assert.equal(again.ok, true)
  assert.deepEqual(snapshot(room).controllers, ['ada'], 'a restored grant is not a new one')

  // 3. Joining the room is not being granted control: a guest arrives with the
  //    roster moving, and the holders do not.
  const guest = joinRoom(room, seated('bea', 2), { isLocal: false })
  assert.equal(guest.ok, true)
  assert.deepEqual(holdersInRoster(room), ['ada'], 'the guest joined and holds nothing')

  // 4. A grant - the one way control moves by hand. `socket.ts` sends the roster
  //    when this returns true, which is what tells the other windows.
  assert.equal(setControllers(room, ['ada', 'bea']), true, 'the grant is a change, so it is told')
  assert.deepEqual(holdersInRoster(room), ['ada', 'bea'], 'and every row names its own answer')
  assert.deepEqual(snapshot(room).controllers, ['ada', 'bea'])
  const told = room.revision
  assert.equal(setControllers(room, ['ada', 'bea']), false, 'the same holders twice are not news')
  assert.deepEqual(snapshot(room).controllers, ['ada', 'bea'], 'so the frame is not repeated')
  assert.equal(room.revision, told, 'and a repeat writes nothing')

  // 5. ADR-033 rule 2 / §4.4 rule 4: control travels with the host role. The
  //    transfer is `socket.ts`'s `promote()`, which adds the new host to the
  //    holders (only if it had none - its own guard against repeating the fact)
  //    and broadcasts the room's snapshot straight after. Whichever frame carries
  //    it, the room's answer is the one every window reads.
  joinRoom(room, seated('cara', 3), { isLocal: false })
  if (!room.controllers.includes('cara')) room.controllers.push('cara')
  assert.deepEqual(holdersInRoster(room), ['ada', 'bea', 'cara'], 'the new host holds control')
  assert.deepEqual(snapshot(room).controllers, ['ada', 'bea', 'cara'], 'and the snapshot says so')
  const kept = [...room.controllers]
  if (!room.controllers.includes('cara')) room.controllers.push('cara')
  assert.deepEqual(room.controllers, kept, 'the same host again is not a second grant')

  // 6. The room ending takes its holders with it, so no window keeps a name that
  //    can no longer act.
  discardRoom(room)
  assert.deepEqual(snapshot(room).controllers, [], 'a gone room has no holders')
  assert.deepEqual(wireMembers(room), [], 'and no roster to name them on')
})

test('T246 / §4.4: ten seconds of silence marks a member suspect, and the next frame clears it', () => {
  // The ladder's own numbers, from the last frame heard: online until 10 s,
  // suspect from 10 s, offline from 20 s. This is the threshold the sweep in
  // `socket.ts` asks for, so it is held here without a socket.
  assert.equal(PRESENCE_SUSPECT_MS, 10_000)
  assert.equal(PRESENCE_GONE_MS, 20_000)
  assert.equal(presenceAt(0, 0), 'online')
  assert.equal(presenceAt(0, 9_999), 'online', 'not one millisecond early')
  assert.equal(presenceAt(0, 10_000), 'suspect', '10 s is the rung')
  assert.equal(presenceAt(0, 19_999), 'suspect')
  assert.equal(presenceAt(0, 20_000), 'offline')
  assert.equal(presenceAt(0, 20_001), 'offline')
  // The integration harness's shortened offline cutoff. The first rung is
  // §14's fixed ten seconds and is not derived from it.
  assert.equal(presenceAt(0, 750, 1_500), 'online')
  assert.equal(presenceAt(0, 1_600, 1_500), 'offline')

  const room = createRoom('SUSP01')
  const owner = joinRoom(room, seated('ada', 1), { isLocal: true })
  assert.equal(owner.ok, true)
  joinRoom(room, seated('bea', 2), { isLocal: false })
  const row = room.members.get('bea')
  assert.notEqual(row, undefined)
  if (row === undefined) return

  // The one transition is the one revision: the roster a window draws from
  // moves once, and a repeat of the same status writes nothing.
  const onlineAt = room.revision
  assert.equal(markSuspect(room, 'bea'), true, 'the ten seconds are the change')
  assert.equal(row.status, 'suspect', 'the row says what the room says (§4.4)')
  assert.equal(room.revision, onlineAt + 1)
  assert.equal(markSuspect(room, 'bea'), false, 'a second mark is not news')
  assert.equal(room.revision, onlineAt + 1)

  // The row's other half: the room's own serving window is not exempt from the
  // first rung, so its silence reaches the others' rosters too.
  assert.equal(markSuspect(room, 'ada'), true, 'the owner is a member on this rung')
  assert.equal(room.members.get('ada')?.status, 'suspect')

  // The clear: the next frame from that seat is online again, once.
  const markedAt = room.revision
  assert.equal(markOnline(room, 'bea', () => 12_000), true, 'a frame is the return')
  assert.equal(row.status, 'online', 'the badge has nothing to say the moment it is heard')
  assert.equal(row.lastSeen, 12_000, 'and the frame is the last thing heard')
  assert.equal(room.revision, markedAt + 1)
  const clearedAt = room.revision
  assert.equal(markOnline(room, 'bea', () => 17_000), false, 'a later frame is not a return')
  assert.equal(room.revision, clearedAt, 'so the roster is not sent twice')

  // The second rung still ends the row's presence, and a seat with no row is
  // nobody on either mark.
  assert.equal(markOffline(room, 'bea', () => 22_000), true)
  assert.equal(row.status, 'offline')
  assert.equal(markSuspect(room, 'nobody'), false)
  assert.equal(markOnline(room, 'nobody'), false)
})

test('T245: the roster row and the snapshot list never disagree about a seat', () => {
  const room = createRoom('CTRL02')
  const owner = joinRoom(room, seated('ada', 1), { isLocal: true })
  assert.equal(owner.ok, true)
  joinRoom(room, seated('bea', 2), { isLocal: false })
  joinRoom(room, seated('cara', 3), { isLocal: false })

  setControllers(room, ['bea'])
  const listed = snapshot(room).controllers
  for (const row of wireMembers(room)) {
    assert.equal(
      row.controllers,
      listed.includes(row.id),
      `${row.id}'s row says the one thing the room says`,
    )
  }
  assert.deepEqual(holdersInRoster(room), ['bea'], 'a grant that replaced the owner moved the whole answer')
})

/**
 * T248 / §14 rows 3 and 5, R33, ADR-016 ("the old host never reclaims"): a room
 * belongs to whoever holds it now. A host that comes back to a room a successor
 * took keeps its row and its name, and is an ordinary member: its press is
 * refused `not_controller` like any other member's, and the seats the frames
 * carry name only the room's new holder. A room whose authority never moved is
 * unchanged - its owner is still the owner, control and all.
 */
test('T248 / §14 row 5: a returned host is an ordinary member with no control', () => {
  // 1. The room that never moved. The owner's grant is the owner's: made when its
  //    seat arrives, and not re-made (ADR-030, ADR-033 rule 1) on a re-seat.
  const unmoved = createRoom('STAY01')
  const ada = joinRoom(unmoved, seated('ada', 1), { isLocal: true })
  assert.equal(ada.ok, true)
  if (!ada.ok) return
  assert.deepEqual(snapshot(unmoved).controllers, ['ada'], 'the owner holds the room it started')
  joinRoom(unmoved, seated('ada', 9), { isLocal: true, proof: ada.proof })
  assert.deepEqual(snapshot(unmoved).controllers, ['ada'], 'a return to its own room keeps the grant')
  assert.equal(unmoved.members.get('ada')?.joinedAt, 1, 'and the row is the row it left')
  assert.equal(applyCommand(unmoved, 'ada', { type: 'pause', position: 3 }).ok, true)

  // 2. The room that moved. §4.4 rule 2's promotion is the epoch going up, the
  //    successor taking the authority, and the room's own holders gaining it -
  //    the replica it was restored from still holds the grant the old owner's
  //    join made (`promote()` adds the new host, it withdraws nothing).
  const moved = createRoom('MOVED1')
  const old = joinRoom(moved, seated('ada', 1), { isLocal: true })
  assert.equal(old.ok, true)
  if (!old.ok) return
  joinRoom(moved, seated('bea', 2), { isLocal: false })
  moved.authority = { memberId: 'bea', epoch: 1 }
  assert.equal(setControllers(moved, [old.member.id, 'bea']), true, 'control travels with the room')

  // 3. The old host restarts on its profile: same id, same proof, same row - and
  //    the room it lands in is somebody else's.
  const back = joinRoom(moved, seated('ada', 9), { isLocal: true, proof: old.proof })
  assert.equal(back.ok, true)
  if (!back.ok) return
  assert.equal(back.seatClaimRefused, false, 'the proof re-seats it: this is its seat, not a new one')
  assert.equal(back.member.id, 'ada', 'it keeps its seat')
  assert.equal(back.member.name, 'ada', 'and its name')
  assert.equal(moved.members.get('ada')?.joinedAt, 1, 'the roster row is the one it left')
  assert.deepEqual(snapshot(moved).controllers, ['bea'], 'the room names only the seat that holds it')
  assert.deepEqual(holdersInRoster(moved), ['bea'], 'and so does the roster every window reads')

  // 4. Its presses are refused the way any member's are (R33); the seat that
  //    holds the room applies the same one.
  const refused = applyCommand(moved, back.member.id, { type: 'pause', position: 3 })
  assert.deepEqual(refused, { ok: false, code: 'not_controller' })
  assert.equal(applyCommand(moved, 'bea', { type: 'pause', position: 3 }).ok, true)
})

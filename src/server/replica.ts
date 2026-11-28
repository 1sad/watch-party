/**
 * T02 / ADR-061: the room as a value.
 *
 * The authority's replica is one `roomState` frame - the same snapshot `welcome`
 * carries, the seats it holds (each with `sha256(proof)`, never the proof), the
 * chat tail the room already trims to `CHAT_BUFFER_SIZE`, and the authority
 * epoch. A node keeps the latest one and can hand it to a room it serves, which
 * is the half of ADR-024's "room state is replicated" that T03's successor
 * needs. Nothing here chooses a successor or promotes anyone: a restored room
 * is only ever started by a test or a harness until T03.
 *
 * Everything here is pure - no sockets, no timers, no clock of its own - so the
 * round trip is unit-testable without a room, and `socket.ts`'s relay is the
 * only thing that touches the wire. ADR-053 rule 1 as amended by ADR-061 is the
 * reason the seat carries a hash: no node may ever be able to quote a seat.
 */

import { CHAT_BUFFER_SIZE, pushChat } from '../shared/chat.ts'
import type {
  ChatMessage,
  Member,
  RoomSeat,
  RoomStateFrame,
  ServerFrame,
} from '../shared/protocol.ts'
import { createRoom, proofHash as hashOf, snapshot, wireMembers, type RoomState } from './room.ts'

/** The one form of a seat's proof that travels: the proof itself never does. */
function seatProofHash(room: RoomState, id: string): string {
  const issued = room.seatProofs.get(id)
  if (issued !== undefined) return hashOf(issued)
  return room.seatProofHashes.get(id) ?? ''
}

/**
 * The one place a `roomState` frame is made, for the reason `stateFrame()` is
 * one: the authority's replica has exactly one shape, and a seat's proof can
 * only leave this process through the hash this function puts on the wire.
 *
 * The seats follow the roster's order (`wireMembers()`), so two nodes holding
 * the same room hold the same list, and `chatTail` is the room's own buffer
 * sliced by the room's own constant (R5: a join after 120 sees 100).
 */
export function replicateRoom(room: RoomState): RoomStateFrame {
  return {
    type: 'roomState',
    room: snapshot(room),
    seats: wireMembers(room).map(
      (member): RoomSeat => ({
        id: member.id,
        name: member.name,
        joinedAt: member.joinedAt,
        // ADR-030/ADR-033: the grant is a fact about the seat, so it travels
        // with the seat rather than only inside the room's own `controllers`.
        controllers: room.controllers.includes(member.id),
        timelineOffset: member.timelineOffset,
        proofHash: seatProofHash(room, member.id),
      }),
    ),
    chatTail: room.chat.slice(-CHAT_BUFFER_SIZE),
    epoch: room.authority.epoch,
    // T03 / §4.4: where each node answers, so a survivor can dial the successor
    // it chose and a window can print the room's current host. Sorted by seat so
    // two replicas of one room are the same list.
    nodes: [...room.nodes]
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([memberId, address]) => ({ memberId, address })),
  }
}

/**
 * A node's copy of the room. `observe()` is fed every frame the relay carries,
 * in arrival order, so the copy is the authority's own facts and not a second
 * opinion:
 *
 * - `roomState` replaces room, seats and epoch, and resets the chat tail;
 * - `state` moves `playback` and `revision` between those broadcasts, because
 *   the ticket's list (page, media, members, controllers) deliberately leaves
 *   playback out and a replica whose position stood still would restore a room
 *   at the wrong place;
 * - `chat` appends to the tail through the room's own `pushChat()`, so the tail
 *   stays `CHAT_BUFFER_SIZE` long and no rule is written twice.
 *
 * A frame before the first `roomState` teaches nothing: without seats and a
 * room there is no replica to fold it into.
 */
export interface RoomReplica {
  /** The latest snapshot this node holds, or `null` before the room has sent one. */
  latest(): RoomStateFrame | null
  /** Folds one frame the node relayed; frames that carry no room fact change nothing. */
  observe(frame: ServerFrame): void
}

export function createReplica(): RoomReplica {
  let held: RoomStateFrame | null = null

  return {
    latest: () => held,

    observe(frame) {
      if (frame.type === 'roomState') {
        // Own copy of the tail, because `pushChat()` appends to it later.
        held = { ...frame, chatTail: [...frame.chatTail] }
        return
      }
      if (held === null) return

      if (frame.type === 'state') {
        held = {
          ...held,
          room: { ...held.room, playback: frame.playback, revision: frame.revision },
        }
        return
      }
      if (frame.type === 'chat') {
        const message: ChatMessage = {
          id: frame.id,
          kind: frame.kind,
          ...(frame.memberId === undefined ? {} : { memberId: frame.memberId }),
          name: frame.name,
          text: frame.text,
          ts: frame.ts,
        }
        pushChat(held.chatTail, message)
      }
    },
  }
}

/**
 * The room's chat ids are `m000123` (`postChat()`), so the tail's last id is the
 * sequence the restored room must continue from - otherwise a restored room
 * would mint ids the tail it inherited already uses, and two messages would
 * share a key.
 */
function lastChatSeq(chat: readonly ChatMessage[]): number {
  const last = chat[chat.length - 1]
  if (last === undefined) return 0
  const digits = /^m(\d+)$/.exec(last.id)
  return digits === null ? 0 : Number(digits[1])
}

/**
 * A room this app serves, started from a replica (ADR-024: "a late joiner can
 * be told the room's state and chat tail by any member"). The seats arrive as
 * rows with their names, join times, offsets and grants, so a seat that
 * re-dials with its own proof is seated as itself (`joinRoom()` answers against
 * `seatProofHashes`). Every restored row is `offline`: nobody has been heard
 * from yet, and the roster says what it knows rather than what it hopes.
 *
 * Two facts deliberately do not travel:
 *
 * - **The file.** `media` is `null` even when the replica carried one: the bytes
 *   live only in the owner's process (§14, ADR-024 - a file room ends with its
 *   owner's app), so a restored room that claimed the file would offer every
 *   window a `/media/<id>` that cannot be served. What a restored file room
 *   tells its windows is T05's ticket, not this one's.
 * - **The proofs.** The room knows `sha256(proof)` and never the proof, so it
 *   recognises a seat and cannot quote one (ADR-053 rule 1, ADR-061).
 */
export function roomFromReplica(state: RoomStateFrame, now: () => number = Date.now): RoomState {
  const room = createRoom(state.room.code, now)
  room.createdAt = state.room.createdAt
  room.owner = state.room.owner
  // §4.3 invariant 6: the frame's own `epoch` is the room's; the snapshot's copy
  // is what it was when the snapshot was made, and in a well-made frame the two
  // are the same number (`replicateRoom()` reads one `room.authority`).
  room.authority = { memberId: state.room.authority.memberId, epoch: state.epoch }
  room.controllers = state.seats.filter((seat) => seat.controllers).map((seat) => seat.id)
  room.page = state.room.page
  room.media = null
  // A copy, because the restored room is the one that goes on writing it.
  room.playback = { ...state.room.playback }
  room.revision = state.room.revision
  room.chat = state.chatTail.slice(-CHAT_BUFFER_SIZE)
  room.chatSeq = lastChatSeq(room.chat)

  for (const seat of state.seats) {
    const member: Member = {
      id: seat.id,
      name: seat.name,
      joinedAt: seat.joinedAt,
      transport: 'app',
      status: 'offline',
      lastSeen: seat.joinedAt,
      rtt: 0,
      timelineOffset: seat.timelineOffset,
      source: null,
      driftStrikes: 0,
      ready: false,
      address: null,
    }
    room.members.set(member.id, member)
    room.seatProofHashes.set(seat.id, seat.proofHash)
  }
  for (const node of state.nodes ?? []) room.nodes.set(node.memberId, node.address)
  return room
}

/**
 * T03 / ADR-061: the room **this app serves** becomes the room from the replica,
 * in place. The sidecar handed this room to `attachRoomSocket()` before it ever
 * joined anyone else's, so every listener, every timer and every seatless socket
 * already holds this object; a promotion that made a second room would leave
 * them all pointing at the empty one. So this is `roomFromReplica()`'s answer
 * copied over the target, field for field, and nothing else.
 *
 * Two facts are deliberately dropped, both for a reason the room already gives:
 *
 * - the proof map, because this process never minted another process's proofs
 *   and must not pretend to hold them (a re-seating seat proves itself against
 *   the hash, ADR-053 rule 1);
 * - the file, bytes living only in the owner's process (§14, ADR-024; T05 is
 *   the ticket that says what a restored file room tells its windows).
 *
 * A pending page and an open ready gate do not travel either: both belong to the
 * authority that died, and a window cannot answer a gate it never heard of.
 */
export function restoreRoomInto(target: RoomState, state: RoomStateFrame): void {
  const restored = roomFromReplica(state)
  target.code = restored.code
  target.closed = false
  target.owner = restored.owner
  target.authority = { ...restored.authority }
  target.controllers = [...restored.controllers]
  target.page = restored.page
  target.pendingPage = null
  target.media = null
  target.playback = { ...restored.playback }
  target.gate = null
  target.revision = restored.revision
  target.members.clear()
  for (const [id, member] of restored.members) target.members.set(id, member)
  target.seatProofs.clear()
  target.seatProofHashes.clear()
  for (const [id, hash] of restored.seatProofHashes) target.seatProofHashes.set(id, hash)
  target.nodes.clear()
  for (const [id, address] of restored.nodes) target.nodes.set(id, address)
  target.chat = restored.chat
  target.chatSeq = restored.chatSeq
}

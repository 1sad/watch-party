import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { isAbsolute } from 'node:path'

import type {
  ChatMessage,
  CommandFrame,
  ErrorCode,
  Media,
  Member,
  MemberStatus,
  Playback,
  PlaybackReason,
  ReadyFrame,
  RoomSnapshot,
  WireMember,
} from '../shared/protocol.ts'
import { readyFrame } from '../shared/protocol.ts'
import { ANONYMOUS, displayNames } from '../shared/names.ts'
import { pushChat } from '../shared/chat.ts'
import { contentTypeFor } from '../shared/media.ts'
import { canonicalPage, PAGE_STAGE_MS, playbackAfterPageCommit } from '../shared/page.ts'
import { DIFFERENT_DURATION_THRESHOLD, durationDifference } from '../shared/room.ts'
import {
  clampToMedia,
  expected,
  GATE_DEADLINE_MS,
  scheduledStartAt,
  seekIsDuplicate,
} from '../shared/timing.ts'

/**
 * ADR-044: the room seats ten. The number is a setting, not a property of the
 * design - nothing on the control path scales with members (ADR-023): only chat
 * and play/pause/seek travel, kilobytes per second, so a tenth seat costs the
 * host's uplink nothing measurable.
 */
export const MAX_MEMBERS = 10

/**
 * ADR-032: the authority holds a pending room change for five seconds. The value
 * is the authority's, not the sender's — §5's `setPage` carries `stageMs` as a
 * suggestion, and a client that could shorten the window would own the undo.
 * It is *defined* in `shared/page.ts`, because the initiator's bar counts the
 * same window down (T03c) and two copies of the number could disagree.
 */
export { PAGE_STAGE_MS }

/**
 * ADR-032's one pending entry: stored, sent to nobody, until `expiresAt`. It
 * lives in the room rather than beside the socket because it is a fact about
 * what the room is about to become, and because the authority must expire it
 * even if the initiator's socket has gone (§5's `cancelPage` line).
 */
export interface PendingPage {
  /** Already canonical (§4.3 invariant 5): no query string, no fragment. */
  page: string
  /** The member who staged it; only they may cancel it. */
  by: string
  /** Authority-clock instant the window ends and the page commits. */
  expiresAt: number
}

/**
 * §4.2's file half plus the one fact that stays in this process: the absolute
 * path the sidecar streams from. `snapshot()` strips it (T9a1's Safety line).
 */
export type RoomMedia = Media & { path: string }

/**
 * §6.5's ready gate, as the room holds it (ticket 226). `waiting` is fixed when
 * the gate opens — the members the authority is hearing from — so a member who
 * joins while it is open is never owed an answer, and a second ack from a member
 * already in `ready` changes nothing. It lives in the room because it is a fact
 * about what the room is waiting for, not about one socket; the timer that ends
 * it is `socket.ts`'s, like ADR-032's.
 */
export interface ReadyGate {
  /** The member whose seek opened it: the release's `state` is published as theirs. */
  by: string
  deadline: number
  /** The acks that have arrived, in arrival order. */
  ready: string[]
  /** Who the gate still owes an answer from; empty is the release. */
  waiting: string[]
}

/** §4.1, in memory, owned by the sidecar (ADR-034: the host learns nothing). */
export interface RoomState {
  code: string
  createdAt: number
  /**
   * F4: once a room has been discarded it can never take another member. The
   * code is deliberately left alone; the flag is what `joinMember()` checks.
   */
  closed: boolean
  /** The window's own member; `null` until it joins. A guest can never be it. */
  owner: string | null
  authority: { memberId: string; epoch: number }
  /**
   * ADR-030, ADR-033: who may move the room, in the order they were granted it.
   * `setControllers()` is the only writer (T245), and whoever changes it says so
   * in a `members`/`roomState` frame, so no window keeps the answer it joined with.
   */
  controllers: string[]
  page: string | null
  /** ADR-032's staged page: in the room, invisible to every client, until it commits. */
  pendingPage: PendingPage | null
  media: RoomMedia | null
  playback: Playback
  /** §6.5's gate while a seek is waiting for every window; `null` otherwise. */
  gate: ReadyGate | null
  /** Monotonic on every mutation (§4.3 invariant 2). */
  revision: number
  members: Map<string, Member>
  /**
   * T165 / ADR-053: the proof each row was issued, keyed by member id. It is
   * beside `members` rather than on the row because `wireMembers()` spreads a
   * row onto the wire - anything on `Member` reaches every other member, and
   * this value must reach nobody but the page it was issued to.
   */
  seatProofs: Map<string, string>
  /**
   * T02 / ADR-061: the same seats, but known only as `sha256(proof)`. This map
   * is how a room **started from a replica** proves a re-seating seat without
   * ever having held the proof: it compares the hash of what the hello
   * presented. It sits beside `seatProofs` rather than replacing it because the
   * two are different facts — a proof this process minted, and a hash it
   * inherited from the authority it replaced — and a restored seat's hash is
   * never promoted to a proof, so no node can quote another's secret.
   */
  seatProofHashes: Map<string, string>
  /**
   * T03 / `spec.md` §4.4, ADR-061: where each node that joined answers, keyed by
   * the seat its link serves. It is the room's, not the connection's, because a
   * node that takes the room has to be dialable by every other node *after* the
   * old authority is gone, and that list has to reach them in the replica.
   */
  nodes: Map<string, string>
  chat: ChatMessage[]
  /** Monotonic across the room's chat, so ids sort the way arrival ordered them. */
  chatSeq: number
}

export function createRoom(code: string, now: () => number = Date.now): RoomState {
  return {
    code,
    createdAt: now(),
    closed: false,
    owner: null,
    authority: { memberId: '', epoch: 0 },
    controllers: [],
    page: null,
    pendingPage: null,
    media: null,
    playback: { playing: false, position: 0, updatedAt: now(), rate: 1 },
    gate: null,
    revision: 0,
    members: new Map(),
    seatProofs: new Map(),
    seatProofHashes: new Map(),
    nodes: new Map(),
    chat: [],
    chatSeq: 0,
  }
}

export type JoinResult =
  | {
      ok: true
      member: Member
      /** T165: the proof this seat is and stays proved by; `welcome` carries it. */
      proof: string
      /** T165: the hello named a row it could not prove, so it is a new person. */
      seatClaimRefused: boolean
    }
  | { ok: false; code: ErrorCode }

export interface JoinOptions {
  isLocal: boolean
  /**
   * T165: the value the page presented with its id. Never logged, never echoed
   * to anyone but the connection that presented it.
   */
  proof?: string
  /** Where a fresh seat's id comes from; only a test pins this. */
  mintId?: () => string
}

/** A 256-bit secret, hex, the one value that makes an id a claim rather than a quote. */
export function mintSeatProof(): string {
  return randomBytes(32).toString('hex')
}

/**
 * T02 / ADR-061: the only form of a proof a replica may carry. A node that has
 * this can recognise the seat it belongs to and can never present the seat
 * itself, which is ADR-053 rule 1's handover half.
 */
export function proofHash(proof: string): string {
  return createHash('sha256').update(proof, 'utf8').digest('hex')
}

/** Constant-time over equal lengths, so a wrong proof cannot be narrowed by timing. */
function sameProof(issued: string, presented: string): boolean {
  const left = Buffer.from(issued, 'utf8')
  const right = Buffer.from(presented, 'utf8')
  if (left.length === 0 || left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/**
 * T02 / ADR-061: "is this hello that seat?" A room this process minted the
 * proof in answers against the proof; a room started from a replica answers
 * against the hash it inherited. A hello with no proof is never a seat — a
 * missing proof is a fresh member, exactly as a wrong one (ADR-053).
 */
function seatIsProved(room: RoomState, id: string, presented: string): boolean {
  if (presented.length === 0) return false
  const issued = room.seatProofs.get(id)
  if (issued !== undefined) return sameProof(issued, presented)
  const inherited = room.seatProofHashes.get(id)
  return inherited !== undefined && sameProof(inherited, proofHash(presented))
}

/**
 * T245 / ADR-030, ADR-033: the room's one write of `controllers`, and the one
 * answer to "did who-holds-control move?".
 *
 * Every path that changes the holders calls this and sends the roster to
 * everyone when it returns `true` - a `members` frame carries each row's own
 * `controllers` and the snapshot carries this list - so a promotion, a claim, a
 * transfer with the host role and the grant a reconnect restores all reach every
 * window, and a repeat that changes nothing sends nothing. Before T245 the value
 * rode only on `welcome`, so a window that had not just joined kept acting on
 * the control it was seated with (T240's stale belief, R33).
 *
 * A grant is a set: an id already held is not a change. The room keeps the order
 * the holders were granted in, which is the order the roster names them in.
 * `revision` belongs to the caller: both callers here (a join, the room ending)
 * are already one write of the room, and §4.3 invariant 2 counts the change, not
 * the field. A later grant path must bump it with its own write.
 */
export function setControllers(room: RoomState, ids: readonly string[]): boolean {
  const next = [...new Set(ids)]
  const same =
    next.length === room.controllers.length &&
    next.every((id, index) => room.controllers[index] === id)
  if (same) return false
  room.controllers = next
  return true
}

/**
 * Adds the member, and settles the owner seat the first time the window's own
 * page arrives. A connection from a guest can never take it: the owner is granted
 * control by the room itself (ADR-030), and that grant is the first one
 * `setControllers()` records - every other way of getting control is a later
 * grant, a claim or the host role moving (ADR-033).
 *
 * T148 / ADR-033 rule 1: a member's id is its seat. A join that names an id the
 * room already holds **reuses that row** - the join time, the name and any
 * control stay as they were, and only the presence fields move with the new
 * connection - so a reconnect never adds a second name to the roster or the
 * count. The socket half of the replacement (closing the older connection) is
 * `socket.ts`'s, because the room has no sockets.
 *
 * T165 / ADR-053: the id alone is not enough, because every member's page holds
 * every other member's id (it is broadcast in `members`). A join re-seats an
 * existing row **only if it presents that row's proof** - the value this room
 * issued to the page on its first join and sent in that page's own `welcome`.
 * A hello naming a row with no proof, or with another row's proof, is a
 * different person and is seated as a fresh row under a new id; it never
 * becomes the row, never gains its control and never displaces its socket.
 *
 * T02 / ADR-061: the same rule, answered from either half of the seat's secret
 * — the proof this process minted, or the hash a replica handed it. Either way
 * a proved seat keeps its name, its join time, its offset and its grant, which
 * is what makes a room started from a replica the room it was.
 */
export function joinRoom(
  room: RoomState,
  member: Member,
  options: JoinOptions,
): JoinResult {
  const presented = typeof options.proof === 'string' ? options.proof.trim() : ''
  const existing = room.members.get(member.id)
  let seatClaimRefused = false
  if (existing !== undefined) {
    if (seatIsProved(room, member.id, presented)) {
      existing.status = member.status
      existing.lastSeen = member.lastSeen
      existing.transport = member.transport
      // T248 / §14 row 5, R33, ADR-016 ("the old host never reclaims"): the
      // owner's control is the room's first grant, made because the room was
      // that seat's (ADR-030). When the authority has moved to another seat the
      // room is not its own any more, so the returning seat keeps its row and
      // its name and loses only the grant it drew from being the owner - it is
      // an ordinary member, and its presses are refused like anyone else's. The
      // room that never moved authority is untouched: there the authority seat
      // is this one, and nothing is withdrawn.
      if (
        room.owner === member.id &&
        room.authority.memberId !== '' &&
        room.authority.memberId !== member.id
      ) {
        setControllers(
          room,
          room.controllers.filter((id) => id !== member.id),
        )
      }
      room.revision += 1
      // T02 / ADR-061: a room started from a replica never held this proof and
      // so cannot quote one back; the member keeps the secret it just proved.
      // It goes to the connection that presented it, never to a broadcast, the
      // same rule `welcome` already keeps for a freshly minted proof.
      const proof = room.seatProofs.get(member.id) ?? presented
      return { ok: true, member: existing, proof, seatClaimRefused: false }
    }

    // The row stays exactly as it is; this connection becomes somebody new.
    seatClaimRefused = true
    member = { ...member, id: options.mintId === undefined ? randomUUID() : options.mintId() }
  }

  if (room.members.size >= MAX_MEMBERS) return { ok: false, code: 'room_full' }

  const proof = mintSeatProof()
  room.members.set(member.id, member)
  room.seatProofs.set(member.id, proof)
  if (room.owner === null && options.isLocal) {
    room.owner = member.id
    room.authority = { memberId: member.id, epoch: room.authority.epoch }
    setControllers(room, [member.id])
  }
  room.revision += 1
  return { ok: true, member, proof, seatClaimRefused }
}

export function renameMember(
  room: RoomState,
  memberId: string,
  name: string | null,
  now: () => number = Date.now,
): boolean {
  const member = room.members.get(memberId)
  if (member === undefined) return false
  member.name = name
  member.lastSeen = now()
  room.revision += 1
  return true
}

/** The one file a `setMedia` frame asks the room to hold. */
export interface MediaRegistration {
  id: string
  title: string
  duration: number
  /** Absolute, on the owner's own disk; the sidecar streams it, nobody else sees it. */
  path: string
  /** The authority epoch the sender held (§4.3 invariant 6); `setMedia` checks it. */
  epoch: number
}

export type SetMediaResult = { ok: true } | { ok: false; code: ErrorCode }

/**
 * §7.2 file mode: the owner picks one file, the room remembers it, and `page`
 * is cleared because the two kinds of media never coexist (§4.2).
 *
 * Every refusal returns before the first assignment, so `room.media`,
 * `room.page` and `revision` are untouched — the same rule `applyCommand()`
 * keeps, for the same reason (T9a1's Safety line). `pathExists` is injected so
 * this module keeps its one dependency rule: the caller owns the filesystem.
 */
export function setMedia(
  room: RoomState,
  memberId: string,
  file: MediaRegistration,
  pathExists: (path: string) => boolean,
  now: () => number = Date.now,
): SetMediaResult {
  if (!room.controllers.includes(memberId)) return { ok: false, code: 'not_controller' }

  // §5 + §4.3 invariant 6: a pick stamped with an epoch the room has moved past
  // is refused, not applied — the difference between "you are out of date" and
  // two apps writing the room at once.
  if (file.epoch !== room.authority.epoch) return { ok: false, code: 'stale_host' }

  // ADR-035's map decides playability here, once; `/media/<id>` serves the
  // content type this line stored rather than deriving a second answer.
  const contentType = contentTypeFor(file.path)
  if (contentType === null) return { ok: false, code: 'unsupported_media' }
  if (!isAbsolute(file.path)) return { ok: false, code: 'bad_media' }
  if (!pathExists(file.path)) return { ok: false, code: 'bad_media' }

  room.media = {
    kind: 'file',
    id: file.id,
    title: file.title,
    duration: file.duration,
    contentType,
    path: file.path,
  }
  room.page = null
  // §4.2: the two kinds of media never coexist, and a pending page would commit
  // five seconds from now and wipe the file that was just picked. A pick replaces
  // the pending change, exactly as a second `setPage` replaces the first.
  room.pendingPage = null
  // §4.5's scope, §7.2: file mode hands every window the same bytes, so there is
  // nothing left for an offset to correct — and a value kept from the website
  // room this pick replaces is not harmless: the panel is hidden in file mode, so
  // its member cannot clear it, and every report then reads `drift = −offset`.
  // A +5 offset is past §6.3's 1.75 s-behind bound, so the authority hard-seeks
  // that member every 5 s for the rest of the film (ADR-039's 2026-11-28
  // amendment closed the same chase from the other side). **A page commit is
  // deliberately not this**: a new episode on the same site is still that
  // person's own copy, and clearing there would undo a viewer's fix on every
  // episode change — ADR-021's per-source memory (session 2) is what will decide
  // that, so `commitDuePage()` leaves the rows alone.
  for (const member of room.members.values()) member.timelineOffset = 0
  // ADR-050: a picked file is a new film, so the room resets here, before any
  // frame can seek the new film to the old film's position — the clamp to
  // `duration - 0.25` is what made a file open "at the end" after a longer one.
  // The same reset a page commit makes, from the one function that defines it.
  room.playback = playbackAfterPageCommit(now())
  room.revision += 1
  return { ok: true }
}

/**
 * A refusal that is **not** a wire code. §5 has no `error` code for an address
 * that cannot be shared, and inventing one would be a protocol change beyond the
 * frames §5 defines; an address that cannot be canonicalised is therefore
 * dropped the way an unreadable frame is (§5's last rule), never sent as a
 * refusal. The page validates before sending (03b).
 */
export type StagePageRefusal = ErrorCode | 'bad_page'

export type StagePageOutcome =
  | { ok: true; pending: PendingPage }
  | { ok: false; code: StagePageRefusal }

/**
 * §5's `setPage`, staged (ADR-032): a controller names the room's page, the
 * authority canonicalises it (§4.3 invariant 5) and holds it. **Nothing is sent
 * to any client and `revision` does not move** — the room has not changed yet,
 * and a pending entry that is cancelled must leave no trace anywhere.
 *
 * A second `setPage` while one is pending replaces it (ADR-032's cost line): the
 * later request wins, and its window starts again from now.
 */
export function stagePage(
  room: RoomState,
  memberId: string,
  page: string,
  epoch: number,
  now: () => number = Date.now,
): StagePageOutcome {
  if (!room.controllers.includes(memberId)) return { ok: false, code: 'not_controller' }
  // §5 + §4.3 invariant 6, the same two checks `setMedia()` makes in this order.
  if (epoch !== room.authority.epoch) return { ok: false, code: 'stale_host' }

  const canonical = canonicalPage(page)
  if (canonical === null) return { ok: false, code: 'bad_page' }

  const pending: PendingPage = { page: canonical, by: memberId, expiresAt: now() + PAGE_STAGE_MS }
  room.pendingPage = pending
  return { ok: true, pending }
}

export type CancelPageOutcome = { ok: true; cancelled: boolean } | { ok: false; code: ErrorCode }

/**
 * §5's `cancelPage`: the sender's own pending change, and only theirs. Someone
 * else's window is not theirs to close, so a cancel that matches nothing is a
 * quiet no-op rather than an error.
 */
export function cancelPage(
  room: RoomState,
  memberId: string,
  epoch: number,
): CancelPageOutcome {
  if (!room.controllers.includes(memberId)) return { ok: false, code: 'not_controller' }
  if (epoch !== room.authority.epoch) return { ok: false, code: 'stale_host' }
  const pending = room.pendingPage
  if (pending === null || pending.by !== memberId) return { ok: true, cancelled: false }
  room.pendingPage = null
  return { ok: true, cancelled: true }
}

/**
 * ADR-032's cost line: "a pending entry the authority must expire if the
 * initiator disconnects mid-window". Their window is gone with their socket, so
 * nobody else ever learns what they nearly changed (§5).
 */
export function dropPendingPage(room: RoomState, memberId: string): boolean {
  const pending = room.pendingPage
  if (pending === null || pending.by !== memberId) return false
  room.pendingPage = null
  return true
}

/** What `pageCommitted` carries (§5): the page, who staged it, when it landed. */
export interface PageCommit {
  page: string
  by: string
  at: number
}

/**
 * The window's end, and the room's only writer of `page` (ADR-024). Returns
 * `null` while the window is open or when nothing is pending, so the caller can
 * tell "commit nothing" from "commit this".
 *
 * §5's `pageCommitted` row is the whole of it here: the page becomes the room's,
 * `media` is cleared (§4.2: the two kinds never coexist), and playback resets to
 * position 0, paused — a new page is a new film. That reset is `page.ts`'s
 * `playbackAfterPageCommit`, the same function the page calls on the frame (T16),
 * so the two cannot disagree about what a commit does.
 */
export function commitDuePage(room: RoomState, now: () => number = Date.now): PageCommit | null {
  const pending = room.pendingPage
  if (pending === null) return null
  const at = now()
  if (at < pending.expiresAt) return null

  room.page = pending.page
  room.media = null
  room.playback = playbackAfterPageCommit(at)
  room.pendingPage = null
  // A new film is not the old film's gate: the seek it was waiting for named a
  // playhead the room no longer has.
  room.gate = null
  room.revision += 1
  return { page: pending.page, by: pending.by, at }
}

/** Presence follows the socket (§4.4): a closed socket is `offline`, not gone. */
export function markOffline(
  room: RoomState,
  memberId: string,
  now: () => number = Date.now,
): boolean {
  const member = room.members.get(memberId)
  if (member === undefined) return false
  member.status = 'offline'
  member.lastSeen = now()
  room.revision += 1
  return true
}

/**
 * §4.4's presence ladder, with one home (T246): heartbeats every 5 s, `suspect`
 * at 10 s, `offline` at 20 s. The sweep in `socket.ts` asks this function what
 * the row should say, so the threshold is not re-typed beside it and a unit test
 * can hold the exact instant without a socket.
 *
 * `goneMs` is a parameter because `WATCHPARTY_PRESENCE_MS` shortens the offline
 * cutoff for the integration harness. `suspectMs` is not derived from it: the
 * 10 s rung is §14's fixed number, and a harness that wants the offline case in
 * seconds must not also lose the first rung's meaning.
 */
export const PRESENCE_SUSPECT_MS = 10_000
export const PRESENCE_GONE_MS = 20_000

export function presenceAt(
  lastSeen: number,
  at: number,
  goneMs: number = PRESENCE_GONE_MS,
  suspectMs: number = PRESENCE_SUSPECT_MS,
): MemberStatus {
  const silentFor = at - lastSeen
  if (silentFor >= goneMs) return 'offline'
  if (silentFor >= suspectMs) return 'suspect'
  return 'online'
}

/**
 * T246 / §4.4: 10 s of silence is `suspect`, the rung between "the room hears
 * this member" and "the room has lost them". It moves only the status and the
 * revision - `lastSeen` is left where the silence began, because the 20 s rung
 * is measured from the last frame, not from this mark - so the same member goes
 * on to `offline` at 20 s unless a frame arrives first (`markOnline()`).
 *
 * The owner's seat is not exempt: `socket.ts` skips the room's own serving
 * window only at the `offline` rung, where §4.4's count is protected, and the
 * `suspect` row is what the others see while that window is quiet. Returns
 * `true` for the one transition, so the caller broadcasts `members` once.
 */
export function markSuspect(room: RoomState, memberId: string): boolean {
  const member = room.members.get(memberId)
  if (member === undefined) return false
  if (member.status === 'suspect') return false
  member.status = 'suspect'
  room.revision += 1
  return true
}

/**
 * T167 / ADR-049: the roster shows the members the authority has heard from, not
 * the ones it once heard from. A row the presence sweep marked `offline` comes
 * back the moment a frame from that seat arrives; `markOffline` is its only
 * counterpart, and a reconnecting socket takes the `online` row `joinRoom` makes.
 *
 * `lastSeen` moves on every frame, because every frame proves the connection is
 * live. `status` and `revision` move only on the return, so a 1 Hz beat that
 * keeps someone online is not a roster change and broadcasts nothing. Returns
 * `true` for that one transition: the caller broadcasts `members` once.
 */
export function markOnline(
  room: RoomState,
  memberId: string,
  now: () => number = Date.now,
): boolean {
  const member = room.members.get(memberId)
  if (member === undefined) return false
  member.lastSeen = now()
  if (member.status === 'online') return false
  member.status = 'online'
  room.revision += 1
  return true
}

/**
 * §4.5's free half (ticket 229): every position report already carries the
 * member's `duration` and `origin`, so the room learns each copy without asking
 * anyone. The **first** duration reported becomes the room's canonical
 * `timelineDuration`; a later report that disagrees is flagged and never
 * overwrites it - the room's timeline is the one the first reporter's copy
 * makes, and moving that target under the room mid-film would misalign everyone
 * to fix one person (§4.5's "duration delta can never tell a front logo from a
 * tail credit roll").
 *
 * A report with no duration (a page whose player cannot say) changes nothing
 * about the comparison: it is never flagged, and it can never set the canonical.
 *
 * Returns what the caller has to broadcast, and only when it is news: a report
 * every 3 s says the same thing each time, so `sourceChanged` is false once the
 * row holds this origin and duration, and `flaggedChanged` compares the two
 * lists rather than trusting the membership. `revision` deliberately does not
 * move: a report is a measurement, not a command (§4.3 invariant 1).
 */
export function recordSource(
  room: RoomState,
  memberId: string,
  duration: number | undefined,
  origin: string | undefined,
): { sourceChanged: boolean; flaggedChanged: boolean } {
  const member = room.members.get(memberId)
  if (member === undefined) return { sourceChanged: false, flaggedChanged: false }

  const before = membersWithDifferentSource(room)
  const previous = member.source
  // A report that omits `origin` has not said anything about it (§5 marks the
  // field optional), so it keeps the origin the row already holds - only a
  // duration the row does not have yet, or a value that really moved, is news.
  const sourceChanged =
    duration !== undefined &&
    (previous === null ||
      previous.duration !== duration ||
      (origin !== undefined && previous.origin !== origin))
  if (duration !== undefined) {
    member.source = { origin: origin ?? previous?.origin ?? '', duration }
  }
  // The canonical is whatever the first reporter's copy is; nothing replaces it
  // afterwards (§4.5), and a new film starts over (ADR-050's reset clears it).
  if (duration !== undefined && room.playback.timelineDuration === undefined) {
    room.playback = { ...room.playback, timelineDuration: duration }
  }

  const after = membersWithDifferentSource(room)
  const flaggedChanged =
    before.length !== after.length || before.some((id, index) => id !== after[index])
  return { sourceChanged, flaggedChanged }
}

/**
 * §4.5/§5: the members whose own copy's duration is more than
 * `DIFFERENT_DURATION_THRESHOLD` from the room's canonical one, in roster order.
 * A member with no known duration is never in the list, and an empty room (no
 * canonical yet) has nobody to compare. The number is `durationDifference`'s, so
 * the threshold is stated once.
 */
export function membersWithDifferentSource(room: RoomState): string[] {
  const canonical = room.playback.timelineDuration
  return [...room.members.values()]
    .filter((member) => {
      const difference = durationDifference(member.source?.duration, canonical)
      return difference !== null && difference > DIFFERENT_DURATION_THRESHOLD
    })
    .map((member) => member.id)
}

/**
 * §4.4's last line, and ADR-024's file half: "a replica held by an app that has
 * not noticed its peers left is discarded when its last connection fails; there
 * is no timer and nothing to clean up." This phase has only file mode, where
 * the owner's departure ends the room whether or not a file was picked, so
 * everything it held - the file's path, the members, the chat - is dropped
 * here rather than kept as a tombstone (T9b check 3).
 *
 * `owner` is `null` afterwards, so a reference held past this point cannot
 * pick or control anything. Website mode's transfer of authority (T22) is a
 * later mode, not a counter-case.
 */
export function discardRoom(room: RoomState, now: () => number = Date.now): void {
  // The end is final: a hello that arrives after this is refused by
  // `joinMember()` before it can compare the (unchanged) code.
  room.closed = true
  room.owner = null
  room.authority = { memberId: '', epoch: room.authority.epoch }
  setControllers(room, [])
  room.page = null
  room.pendingPage = null
  room.media = null
  room.playback = { playing: false, position: 0, updatedAt: now(), rate: 1 }
  room.gate = null
  room.members.clear()
  // T03: a gone room has no nodes to dial either; a node that took the room
  // from a replica says where it answers itself.
  room.nodes.clear()
  room.chat = []
  room.revision += 1
}

/**
 * §6.5 step 2: the seek has paused the room at its target, and the gate opens.
 * `waiting` is every member the authority is still hearing from — the roster it
 * already keeps (ADR-049) is the only answer to "who must answer", so an
 * `offline` row is not owed one. The gate replaces any gate already open: a
 * second seek is a new wait, with its own deadline and its own acks.
 */
export function openReadyGate(room: RoomState, by: string, nowMs: number): ReadyGate {
  const waiting = [...room.members.values()]
    .filter((member) => member.status !== 'offline')
    .map((member) => member.id)
  const gate: ReadyGate = { by, deadline: nowMs + GATE_DEADLINE_MS, ready: [], waiting }
  room.gate = gate
  return gate
}

/** What one `readyAck` did to the gate. */
export interface GateAck {
  /** False for a second ack, or one that arrives with no gate open: harmless (§6.5). */
  changed: boolean
  /** True when this ack emptied `waiting`, so the room may start now. */
  complete: boolean
}

/**
 * §6.5 step 3: one member's player can play the seek's target. A member in
 * `ready` already is unchanged by a second ack, and a member who joined after
 * the gate opened was never in `waiting`, so their ack is not news either.
 */
export function ackReadyGate(room: RoomState, memberId: string): GateAck {
  const gate = room.gate
  if (gate === null) return { changed: false, complete: false }
  const index = gate.waiting.indexOf(memberId)
  if (index === -1) return { changed: false, complete: false }
  gate.waiting.splice(index, 1)
  gate.ready.push(memberId)
  return { changed: true, complete: gate.waiting.length === 0 }
}

/** §6.5 step 4's other trigger: the deadline has passed, whoever has answered. */
export function gateIsDue(room: RoomState, nowMs: number): boolean {
  return room.gate !== null && nowMs >= room.gate.deadline
}

/** §5's `ready` frame for the gate the room is holding, or `null` when none is open. */
export function gateFrame(room: RoomState): ReadyFrame | null {
  const gate = room.gate
  if (gate === null) return null
  return readyFrame(gate.ready, gate.waiting, gate.deadline)
}

/** What the release settled on, for the log line that reads floor vs RTT. */
export interface GateRelease {
  startAt: number
  maxRtt: number
  /** The halves as they stood at the release: who answered, and who never did. */
  ready: string[]
  waiting: string[]
}

/**
 * §6.5 step 4, through §6.4's one rule: when everyone has acked, or the deadline
 * passes, the room plays from the seek's target on a scheduled beat, so every
 * window starts on the same instant rather than on its own packet arrival. A
 * client that never acked is left to §6.3's ladder (§6.5 step 5) — it is not
 * waited for again, and nothing about it is posted to chat.
 */
export function releaseReadyGate(room: RoomState, nowMs: number): GateRelease | null {
  const gate = room.gate
  if (gate === null) return null
  room.gate = null
  // §6.4: the same input a `play` uses, from the same place, so the gate's beat
  // and a press's beat cannot be two different numbers.
  const maxRtt = Math.max(0, ...[...room.members.values()].map((member) => member.rtt))
  const startAt = scheduledStartAt(nowMs, maxRtt)
  room.playback.playing = true
  // §5: `position` is valid at `updatedAt`, and during the lead the playhead has
  // not moved, so the beat itself is the anchor (§4.3 invariant 3).
  room.playback.updatedAt = startAt
  room.playback.startAt = startAt
  room.revision += 1
  return { startAt, maxRtt, ready: [...gate.ready], waiting: [...gate.waiting] }
}

export type CommandOutcome =
  | {
      ok: true
      applied: true
      reason: PlaybackReason
      /** §6.4: the instant a play settled on, fixed at this press and never recomputed. */
      startAt?: number
      /** The largest `rtt` known to the authority at that press (the `report` input). */
      maxRtt?: number
      /** `startAt − press`, for the log line that shows floor vs RTT. */
      leadMs?: number
      /**
       * §6.5: the gate this command opened. The authority broadcasts its `ready`
       * frame and arms the deadline; the room's playback is paused at the seek's
       * target until the gate releases.
       */
      gate?: ReadyGate
    }
  /** Accepted as a command, but it changed nothing: §5's idempotency rule. */
  | { ok: true; applied: false }
  | { ok: false; code: ErrorCode }

/**
 * `play`, `pause`, `seek`: the room actions of §4.3 invariant 11 and ADR-030,
 * and the **only** writer of `playback` (§4.3 invariant 1, T6a's Safety line).
 *
 * The guard below is the only place that asks whether a member holds control.
 * A refusal returns before anything is assigned, so `revision` cannot move —
 * that is the Safety line of T3, in one line per mutation.
 *
 * §5's idempotency rule lives here too, because it is a fact about the room,
 * not about a socket: a `play` while playing, a `pause` while paused, or a
 * `seek` that lands within `SEEK_SKIP_SECONDS` of the expected position is the
 * second arrival of something that already happened. It is reported as
 * `applied: false` so the caller broadcasts nothing and `revision` stays put —
 * that is what removes the "local fire + broadcast fire" double apply. The
 * thresholds are in `timing.ts`, beside `expected()`.
 */
export function applyCommand(
  room: RoomState,
  memberId: string,
  frame: CommandFrame,
  now: () => number = Date.now,
): CommandOutcome {
  if (!room.controllers.includes(memberId)) return { ok: false, code: 'not_controller' }

  const at = now()
  const reported = frame.position
  // No usable position is not "0": the room's own expectation is the playhead
  // the sender was looking at, and it comes from the one function that owns it.
  const wanted =
    typeof reported === 'number' && Number.isFinite(reported)
      ? reported
      : expected(room.playback, at)
  // §4.5 (`docs/spec.md:315`) and phase slice §6's `clampToMedia` row: every
  // **seek** lands in `[0, duration − 0.25]`. A `play` or `pause` is not a seek —
  // its position is the playhead the press was made at, and bounding it would be
  // the room disagreeing with the film: pausing 0.1 s before the end would
  // rewind every client to 0.25 s short. The clamp is here, once, for seeks
  // only, before §5's idempotency checks compare anything and before the
  // assignments below, so a refused or duplicate command still writes nothing.
  // File mode is the only mode that knows a duration; a website room has none
  // to clamp to.
  const media = room.media
  const target =
    frame.type === 'seek' && media !== null ? clampToMedia(wanted, media.duration) : wanted

  if (frame.type === 'play' && room.playback.playing) return { ok: true, applied: false }
  if (frame.type === 'pause' && !room.playback.playing) return { ok: true, applied: false }
  if (frame.type === 'seek' && seekIsDuplicate(room.playback, at, target)) {
    return { ok: true, applied: false }
  }

  // §6.4: the beat is decided *here*, at the press, from the RTTs known at this
  // instant. Nothing after this line — a join, a report, a reconnect — may
  // recompute it; the value is stored in `playback.startAt` and travels with
  // every `state` and `welcome` from now on.
  const maxRtt = Math.max(0, ...[...room.members.values()].map((member) => member.rtt))
  const startAt = scheduledStartAt(at, maxRtt)

  // §6.5: a seek while the room is playing is the gate's, not an instant play.
  // The room pauses at the target, and this command's beat is the release's.
  const gated = frame.type === 'seek' && frame.wasPlaying === true
  // Any other command ends a gate that was open: §6.5 is one seek's wait, and a
  // press while it is open is the room deciding not to wait any longer.
  room.gate = null

  if (frame.type === 'play') {
    room.playback.playing = true
    room.playback.position = target
  } else if (frame.type === 'pause') {
    room.playback.playing = false
    room.playback.position = target
  } else {
    room.playback.playing = gated ? false : frame.wasPlaying === true
    room.playback.position = target
  }

  if (gated) {
    // §5: a paused `playback` is at its `position` whatever `updatedAt` says, and
    // the release supplies the beat (§6.4) once the gate has everyone's answer.
    room.playback.updatedAt = at
    delete room.playback.startAt
    const gate = openReadyGate(room, memberId, at)
    room.revision += 1
    return { ok: true, applied: true, reason: frame.type, gate }
  }

  if (room.playback.playing) {
    // §5: `position` is valid at `updatedAt`. During the lead the playhead has
    // not moved, so `updatedAt` is the beat itself; `expected()` holds the
    // pressed position until that instant and advances from it afterwards.
    room.playback.updatedAt = startAt
    room.playback.startAt = startAt
    room.revision += 1
    return {
      ok: true,
      applied: true,
      reason: frame.type,
      startAt,
      maxRtt,
      leadMs: startAt - at,
    }
  }

  room.playback.updatedAt = at
  delete room.playback.startAt
  room.revision += 1
  return { ok: true, applied: true, reason: frame.type }
}

/** The `room` half of `welcome` (§5): everything but members and chat. */
export function snapshot(room: RoomState): RoomSnapshot {
  return {
    code: room.code,
    createdAt: room.createdAt,
    owner: room.owner,
    authority: room.authority,
    controllers: room.controllers,
    page: room.page,
    media: room.media === null ? null : wireMedia(room.media),
    playback: room.playback,
    revision: room.revision,
  }
}

/**
 * Explicit field by field, not a spread minus `path`: a field added to the
 * room's media later must be a deliberate wire change, never an accidental
 * leak of where the owner's file lives.
 */
function wireMedia(media: RoomMedia): Media {
  return {
    kind: media.kind,
    id: media.id,
    title: media.title,
    duration: media.duration,
    contentType: media.contentType,
  }
}

/**
 * Members in join order, each with the label the roster shows (§4.1, names.ts)
 * and, since T245, whether that seat holds the room's control. The roster is
 * ADR-033's own "the roster shows who has it", so the row carries the answer: a
 * `members` frame is the one every window already listens to, and a grant, a
 * claim or a transfer therefore moves every window's belief without a reload -
 * rather than only the belief of whoever joined last.
 */
export function wireMembers(room: RoomState): WireMember[] {
  const members = [...room.members.values()].sort(
    (left, right) => left.joinedAt - right.joinedAt || (left.id < right.id ? -1 : 1),
  )
  const labels = displayNames(members)
  return members.map((member) => ({
    ...member,
    displayName: labels.get(member.id) ?? '',
    controllers: room.controllers.includes(member.id),
  }))
}

/** The label this member's row shows, for a system sentence (§4.6, names.ts). */
export function displayNameOf(room: RoomState, memberId: string): string {
  if (!room.members.has(memberId)) return ANONYMOUS
  return displayNames([...room.members.values()]).get(memberId) ?? ANONYMOUS
}

export interface ChatEntry {
  kind: ChatMessage['kind']
  memberId?: string
  /** The display name at send time, already resolved by the caller. */
  name: string
  text: string
}

/**
 * §4.6: the id and the timestamp are the authority's, so a client cannot
 * backdate a message, and the buffer keeps only the last 100.
 */
export function postChat(
  room: RoomState,
  entry: ChatEntry,
  now: () => number = Date.now,
): ChatMessage {
  room.chatSeq += 1
  const message: ChatMessage = {
    id: `m${String(room.chatSeq).padStart(6, '0')}`,
    kind: entry.kind,
    ...(entry.memberId === undefined ? {} : { memberId: entry.memberId }),
    name: entry.name,
    text: entry.text,
    ts: now(),
  }
  return pushChat(room.chat, message)
}

/** The three sentences M1 has: joined, left, seeked (§4.6's list, no user input). */
export function postSystemChat(
  room: RoomState,
  memberId: string,
  sentence: (label: string) => string,
  now: () => number = Date.now,
): ChatMessage {
  const label = displayNameOf(room, memberId)
  return postChat(room, { kind: 'system', name: label, text: sentence(label) }, now)
}

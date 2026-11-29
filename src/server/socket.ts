import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { IncomingMessage, Server } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'

import { normalizeName } from '../shared/names.ts'
import { admitChat, formatClock, newChatBudget, type ChatBudget } from '../shared/chat.ts'
import {
  authorityChangedFrame,
  errorFrame,
  pageCommittedFrame,
  ROOM_OVER_SENTENCE,
  sourceInfoFrame,
  stateFrame,
  warningFrame,
  type AuthorityChangeReason,
  type AuthorityChangedFrame,
  type ChatMessage,
  type ClientFrame,
  type ErrorCode,
  type HelloFrame,
  type Member,
  type PeerNode,
  type Playback,
  type PlaybackReason,
  type RoomStateFrame,
  type ServerFrame,
  type WireMember,
} from '../shared/protocol.ts'
import {
  CORRECTION_DEADBAND_SECONDS,
  decideCorrection,
  driftTarget,
  OFFSET_SUPPRESS_MS,
  targetFor,
} from '../shared/timing.ts'
import {
  ackReadyGate,
  applyCommand,
  cancelPage,
  commitDuePage,
  discardRoom,
  displayNameOf,
  dropPendingPage,
  gateFrame,
  joinRoom,
  markOffline,
  markOnline,
  markSuspect,
  membersWithDifferentSource,
  postChat,
  postSystemChat,
  presenceAt,
  PRESENCE_GONE_MS,
  PRESENCE_SUSPECT_MS,
  releaseReadyGate,
  renameMember,
  recordSource,
  setMedia,
  snapshot,
  stagePage,
  wireMembers,
  type RoomState,
} from './room.ts'
import {
  helloWithNodeAddress,
  helloWithSeat,
  NODE_SETTLE_MS,
  ownerAppDied,
  parseDialAddress,
  peerEpochStale,
  successorOf,
  superseded,
  type DialAddress,
} from './node.ts'
import { createReplica, replicateRoom, restoreRoomInto, type RoomReplica } from './replica.ts'
import { createMesh, peersFrame, type InboundLink, type Mesh } from './mesh.ts'

/**
 * T05 / `spec.md` §14, ADR-024: one plain line for a room that was restored
 * without its file. The bytes never travel (`restoreRoomInto()` drops `media`),
 * so this is the honest end of that fact rather than a room that looks empty.
 */
export const RESTORED_WITHOUT_FILE_SENTENCE =
  "The room's file did not come along, so only the windows that already have it keep playing."

/** Only what this file uses of a `ws` socket; the library's types are not installed. */
interface PeerSocket {
  send(data: string): void
  close(code?: number, reason?: string): void
  on(event: 'message', listener: (data: unknown, isBinary: boolean) => void): void
  on(event: 'close', listener: () => void): void
  on(event: 'error', listener: (error: Error) => void): void
}

export interface RoomSocketOptions {
  now?: () => number
  newId?: () => string
  /**
   * ADR-030: the window's own page holds control, and a guest's never does.
   * The sidecar tells them apart by where the connection came from — the window
   * loads the page from 127.0.0.1, a guest dials the LAN address.
   */
  isLocal?: (remoteAddress: string | undefined) => boolean
  /**
   * A dev-only line per `state` frame, so T6b's "exactly one `state` per
   * command" is countable in the host log. `main.ts` passes it only when it is
   * not a production sidecar; it is not a wire feature and changes no rule.
   */
  debug?: (line: string) => void
  /**
   * One line per file the room registers (T9a2). The picker's checks are the
   * page's; this is the sidecar's own record that a file was accepted, with the
   * duration the owner's page measured — which is how a check tells an accepted
   * pick from a refused one.
   */
  log?: (line: string) => void
  /**
   * T71: the refusal book, shared with the HTTP gate so a wrong code costs the
   * same callers the same minute whichever door they knock on. `main.ts` passes
   * one instance to both; a test that does not pass one gets its own.
   */
  refusals?: RefusalBook
  /**
   * T02 / ADR-061: the room's replica this sidecar holds **as a node** - filled
   * only by the frames its own relay carries, never by the room this sidecar
   * serves. A test passes its own so it can read what the node learned; the
   * shipped sidecar gets a fresh one.
   */
  replica?: RoomReplica
  /**
   * T03 / ADR-061, `spec.md` §4.4: the address this sidecar's listener answers
   * on, `host:port` - what its `hello` puts on the wire and what makes this node
   * a candidate for the room. A function, because the port is only known once
   * the listener is up and `attachRoomSocket()` runs before that; `null` until
   * then, and a node with no address has no vote in the successor choice.
   */
  address?: () => string | null
  /**
   * T04 / ADR-024, ADR-061: the mesh this sidecar keeps - one link to every other
   * node in the room. A test passes its own so it can read the ends and the up
   * list; the shipped sidecar gets a fresh one.
   */
  mesh?: Mesh
}

/**
 * T148 / ADR-033 rule 1: the older socket of a re-seated member is closed with
 * this pair, so the room holds one connection per seat and the person's other
 * window can tell why. 4001 is in the application range `ws` accepts
 * (3000-4999); the reason is ASCII (`AGENTS.md` rule 10).
 */
export const SEAT_REUSED_CLOSE_CODE = 4001
export const SEAT_REUSED_CLOSE_REASON = 'seat reused'

/**
 * T148b / ADR-049: presence is what the room hears, not what its socket map
 * once held. A member whose last `ping` is older than this is marked `offline`
 * and drops out of the count and the roster (§4.4: `offline` at 20 s). The
 * integration harness sets `WATCHPARTY_PRESENCE_MS=1500` on its own process so
 * the case does not wait 20 s; the shipped sidecar has no such variable and
 * uses this default. T246: the number itself lives beside the ladder in
 * `room.ts`, and the 10 s `suspect` rung below it is §14's fixed one.
 */
export const PRESENCE_SWEEP_MS = PRESENCE_GONE_MS

/** The cutoff in force, read when a room's socket is attached so a test can set it. */
function presenceSweepMs(): number {
  const override = Number(process.env.WATCHPARTY_PRESENCE_MS)
  return Number.isFinite(override) && override >= 1 ? override : PRESENCE_SWEEP_MS
}

function isLoopback(remoteAddress: string | undefined): boolean {
  return (
    remoteAddress === '127.0.0.1' || remoteAddress === '::1' || remoteAddress === '::ffff:127.0.0.1'
  )
}

/**
 * T01 / ADR-061: the query the window's page puts on its own socket when the
 * room it belongs to lives in another app's sidecar. `?node=<host>:<port>` is
 * the room's address; the page's `hello` still carries the code, so the room
 * gates the relayed seat exactly as it gates any other caller (ADR-044).
 *
 * It rides the page's own upgrade request rather than a second HTTP call, so
 * the target needs no copy on disk and a re-dial (`ui/reconnect.ts`) names the
 * room again by itself.
 */
export const NODE_QUERY = 'node'

export type RelayTarget = DialAddress

/**
 * The room a page's `?node=` names, or `null` when the page named none or the
 * value cannot be read. Pure, so the rule is one exported function rather than
 * a condition buried in the upgrade handler; the `host:port` shape itself is
 * `node.ts`'s, because a `hello`'s `address` carries the same value.
 */
export function relayTargetOf(url: string | undefined): RelayTarget | null {
  if (typeof url !== 'string' || url.length === 0) return null
  let parsed: URL
  try {
    parsed = new URL(url, 'http://127.0.0.1/')
  } catch {
    return null
  }
  return parseDialAddress(parsed.searchParams.get(NODE_QUERY))
}

/**
 * T247d / `spec.md` §14 row 5, ADR-016 rule 3: where a step-down hands this
 * room's windows, read from a node link's `hello`.
 *
 * The address on the link is the one thing a peer is guaranteed to name (§5: a
 * node link's `hello` carries the node's own address), so it is the whole of
 * what the handover needs. The room's own roster may still name the seat that
 * address belongs to - and that seat is what the window's one line says - but
 * after a promote it usually does not: the successor's window left this stale
 * room, so its seat was dropped with it (`room.nodes`), and looking the peer up
 * by address is what found nothing and left the returned host serving its fork
 * (T247d's premise). `null` only when the address itself cannot be read.
 */
export function handoverOf(
  nodes: ReadonlyMap<string, string>,
  address: string,
): { memberId: string; target: DialAddress } | null {
  const target = parseDialAddress(address)
  if (target === null) return null
  const seat = [...nodes].find(([, known]) => known === address)?.[0] ?? ''
  return { memberId: seat, target }
}

/**
 * T68, ADR-044: a wrong code stops being free. Two counters, both measured from
 * the authority's clock (`options.now`, so a test can move it):
 *
 * - one socket is closed after `SOCKET_REFUSAL_LIMIT` refused joins on it;
 * - one address is barred for `ADDRESS_BLOCK_MS` once it has
 *   `ADDRESS_REFUSAL_LIMIT` refused joins inside `ADDRESS_REFUSAL_WINDOW_MS`.
 *
 * The socket limit is the cheap one (the page lets a person retype a typo); the
 * address limit is what a script cannot afford, because it has to spend four
 * sockets to reach it and then waits a minute. The state lives here, beside the
 * sockets, and nowhere in the room: no protocol frame changes.
 */
export const SOCKET_REFUSAL_LIMIT = 5
export const ADDRESS_REFUSAL_LIMIT = 20
export const ADDRESS_REFUSAL_WINDOW_MS = 60_000
export const ADDRESS_BLOCK_MS = 60_000

/** What one refused join cost, and what the authority does about it. */
export interface RefusalDecision {
  /** Refused joins on this one socket, this one included. */
  socketRefusals: number
  /** This socket has had its `SOCKET_REFUSAL_LIMIT`; close it. */
  closeSocket: boolean
  /** Refused joins from this address inside the window, this one included. */
  addressRefusals: number
  /** The address is barred now, for `ADDRESS_BLOCK_MS`. */
  blockAddress: boolean
}

export interface RefusalBook {
  /** Counts one refused join, keyed by the socket and by its address. */
  refuse(socket: object, address: string): RefusalDecision
  /** Forgets a closed socket; an address keeps its own window. */
  forget(socket: object): void
  /** True while this address is barred. */
  blocked(address: string): boolean
}

export function createRefusalBook(now: () => number = Date.now): RefusalBook {
  const perSocket = new WeakMap<object, number>()
  const perAddress = new Map<string, number[]>()
  const blockedUntil = new Map<string, number>()

  return {
    refuse(socket, address) {
      const socketRefusals = (perSocket.get(socket) ?? 0) + 1
      perSocket.set(socket, socketRefusals)

      const at = now()
      const recent = (perAddress.get(address) ?? []).filter((time) => at - time < ADDRESS_REFUSAL_WINDOW_MS)
      recent.push(at)
      perAddress.set(address, recent)

      const blockAddress = recent.length >= ADDRESS_REFUSAL_LIMIT
      if (blockAddress) blockedUntil.set(address, at + ADDRESS_BLOCK_MS)

      return {
        socketRefusals,
        closeSocket: socketRefusals >= SOCKET_REFUSAL_LIMIT,
        addressRefusals: recent.length,
        blockAddress,
      }
    },

    forget(socket) {
      perSocket.delete(socket)
    },

    blocked(address) {
      const until = blockedUntil.get(address)
      if (until === undefined) return false
      if (now() < until) return true
      blockedUntil.delete(address)
      return false
    },
  }
}

/**
 * The room's WebSocket endpoint on the sidecar's one listener (§5, T3 item 1).
 *
 * The shape of this file is deliberate:
 * - one dispatch `switch`, whose `default` is §5's rule that unknown frame
 *   types are ignored rather than fatal — every later frame type passes here;
 * - `fail()` is the only caller of the one error-frame producer, `errorFrame()`;
 * - every controller-only frame goes through `applyCommand`, the one guard.
 */
export function attachRoomSocket(
  server: Server,
  room: RoomState,
  options: RoomSocketOptions = {},
): WebSocketServer {
  const now = options.now ?? Date.now
  const newId = options.newId ?? randomUUID
  const isLocal = options.isLocal ?? isLoopback
  const debug = options.debug ?? (() => {})
  const log = options.log ?? (() => {})

  const sockets = new Map<PeerSocket, Member>()
  /** §4.6's limits are per member, kept beside the sockets rather than in the room. */
  const budgets = new Map<string, ChatBudget>()
  /**
   * T68: refused joins, per socket and per address. Beside `budgets` for the
   * same reason: a fact about this caller's session, not about the room.
   * T71: the book may arrive already shared with the HTTP gate, so a barred
   * address stays barred on both doors.
   */
  const refusals = options.refusals ?? createRefusalBook(now)
  /**
   * T02 / ADR-061: the room's replica this sidecar keeps when it is a node. It
   * is the room's own `roomState` folded with the frames the relay carries -
   * never the room this process serves, whose facts it already holds.
   */
  const replica = options.replica ?? createReplica()
  /**
   * T03 / ADR-061, `spec.md` §4.4: this node's own half of the room's survival.
   *
   * - `ownAddress` is where other nodes dial this one (`host:port`); it rides the
   *   `hello` this node relays.
   * - `ownSeat` is the seat this node's own page holds, learned from the welcome
   *   the relay carries: a node is not a member, its window is.
   * - `servesRoom` is the promotion: this app holds the room now, so a page that
   *   names a node on its own query is seated here instead of relayed.
   * - `roomTarget` is where the room moved, while it moved to another node - the
   *   successor a survivor dials after its own link died (§4.4 rule 2).
   * - `transfer` is the one authority change this process made, told to every
   *   seat that arrives after it so a window that reconnects still learns it.
   */
  const ownAddress = options.address ?? ((): string | null => null)
  /**
   * T04 / ADR-024, ADR-061: the links this node holds to the room's other nodes.
   * It is made here rather than in `main.ts` for the reason the replica is: the
   * mesh is a fact about this sidecar's room connection, and the wire it speaks
   * (a link's `hello`, `peers`, `ping`) is this file's protocol.
   */
  let joinedCode: string | null = null
  /**
   * T247 / §14 row 3: the relay links this app holds, so a peer that goes
   * **silent** - a frozen app never closes its socket - can be handed the room's
   * own failure. The mesh is the half that can see a silence (§4.4's 20 s); each
   * relay whose dialled app it is treats it as the close it never got.
   */
  const silentWatchers = new Set<(address: string) => void>()
  /**
   * T247: does this app serve a room of its own - a seat is here - rather than
   * merely relaying one? The creator of a room never sets `servesRoom` (it was
   * never handed the room by a transfer), so this is the reading that tells the
   * two apart, and both the step-down and the node's `peers` answer need it.
   */
  const servesOwnRoom = (): boolean => room.members.size > 0
  const peerSilent = (address: string): void => {
    // The app that holds the room is not a relay to anybody: its own room does
    // not fail over because a peer stopped answering.
    if (servesRoom || servesOwnRoom()) return
    for (const watcher of [...silentWatchers]) watcher(address)
  }
  const mesh =
    options.mesh ??
    createMesh({
      // The code a node link presents is the **room's**, not this app's own room
      // code: a node that has joined a room gates its links with the code its
      // page used (ADR-044), which the relay reads off the page's `hello`.
      code: () => joinedCode ?? room.code,
      address: ownAddress,
      log,
      dead: peerSilent,
      epoch: () => room.authority.epoch,
      authority: (change) => stepDown(change),
    })
  /** T04: the node links a peer dialled into this app, closed with their sockets. */
  const inboundLinks = new Map<PeerSocket, InboundLink>()
  let ownSeat: string | null = null
  let servesRoom = false
  let roomTarget: RelayTarget | null = null
  let transfer: { epoch: number; memberId: string; reason: AuthorityChangeReason } | null = null
  /**
   * T247b: this app has stood down from a room the silence moved. Its own seats
   * are still in the roster (a closed socket leaves its row), so `servesOwnRoom()`
   * stays true - this is the flag that says it is a relay now and not a second
   * writer of the same room.
   */
  let steppedDown = false
  /** Sockets this file has ended for guessing; their late frames are ignored. */
  const closing = new Set<PeerSocket>()
  /**
   * §6.3's "at most one correction per client per 5 s". It is beside the
   * sockets for the same reason the chat budget is: a fact about this member's
   * session, not about the room.
   */
  const lastCorrectionAt = new Map<string, number>()
  /**
   * §6.7's silence after a `setOffset` (ticket 230): the authority instant this
   * member last changed its own offset. Beside `lastCorrectionAt` for the same
   * reason — it is a fact about this member's session, not about the room.
   */
  const offsetSetAt = new Map<string, number>()
  const wss = new WebSocketServer({ server, path: '/' })

  const send = (socket: PeerSocket, frame: ServerFrame): void => {
    socket.send(JSON.stringify(frame))
  }

  const fail = (socket: PeerSocket, code: ErrorCode, retryAfterMs?: number): void => {
    send(socket, errorFrame(code, retryAfterMs))
  }

  // `members` goes to everyone, sender included (§5: a command echoes to its sender).
  //
  // T02 / ADR-061: the room as a value rides the same broadcast. Every change of
  // the roster - a join, a departure, a rename, a grant, an offset, a copy's
  // duration - is a change of every node's replica, so the two frames are made
  // here rather than at the nine call sites. The roomState goes second: it
  // replaces the node's chat tail wholesale, so a node that appended a chat
  // frame meanwhile ends with the authority's own tail rather than a gap.
  const broadcastRoomState = (): void => {
    const text = JSON.stringify(replicateRoom(room))
    for (const socket of sockets.keys()) socket.send(text)
  }

  const broadcastMembers = (): void => {
    const payload: ServerFrame = { type: 'members', members: wireMembers(room) }
    const text = JSON.stringify(payload)
    for (const socket of sockets.keys()) socket.send(text)
    broadcastRoomState()
  }

  /**
   * T04 / ADR-024, ADR-061: the room's nodes, to every connection this app holds
   * and to this node's own mesh. The list is the room's; the mesh's own dialling
   * rule (`mesh.ts`) decides which links this node opens, so one list produces
   * exactly one link per pair however many nodes read it.
   *
   * It goes out on a join and whenever the node list moves (a window left, a
   * successor dropped a dead app), which is the same rule `roomState` follows -
   * the peers list is simply the half of it the mesh reads.
   */
  const broadcastPeers = (): void => {
    const frame = peersFrame(room.nodes)
    const text = JSON.stringify(frame)
    for (const socket of sockets.keys()) socket.send(text)
    for (const socket of inboundLinks.keys()) socket.send(text)
    mesh.adopt(frame.members)
  }

  // Chat goes to everyone, sender included: that is why no page keeps chat state (§5).
  const broadcastChat = (message: ChatMessage): void => {
    const payload: ServerFrame = { type: 'chat', ...message }
    const text = JSON.stringify(payload)
    for (const socket of sockets.keys()) socket.send(text)
  }

  // §5: `state` goes to everyone, sender included, so the sender adopts the
  // authority's `revision` rather than its own guess. One call per *applied*
  // command, so a skipped duplicate is silent (T6a item 4).
  const broadcastState = (by: string, reason: PlaybackReason): void => {
    const payload: ServerFrame = stateFrame(room.playback, room.revision, by, reason)
    const text = JSON.stringify(payload)
    debug(
      `state rev=${room.revision} reason=${reason} playing=${room.playback.playing} ` +
        `position=${room.playback.position.toFixed(3)} startAt=${room.playback.startAt ?? 'none'} by=${by}`,
    )
    for (const socket of sockets.keys()) socket.send(text)
  }

  /**
   * T03 / `spec.md` §4.4 rule 2, ADR-033: this app takes the room. The replica
   * becomes the room this sidecar **serves**, in place (`restoreRoomInto`), the
   * epoch goes up by one, and the seat this app's own window holds becomes the
   * host: control travels with authority, so the new host is a controller even
   * if it held no grant (rule 4). A returning host never reclaims - it is absent
   * from the node list here, and a frame bearing the old epoch is `stale_host`.
   *
   * The node that died is dropped from the node list: the room cannot dial it,
   * and every window's invitation must name a port that answers.
   */
  const promote = (state: RoomStateFrame, deadAddress: string | null): void => {
    restoreRoomInto(room, state)
    const host = ownSeat ?? ''
    const epoch = state.epoch + 1
    room.authority = { memberId: host, epoch }
    if (host !== '' && !room.controllers.includes(host)) room.controllers.push(host)
    const own = ownAddress()
    if (host !== '' && own !== null) room.nodes.set(host, own)
    room.nodes.delete(state.room.authority.memberId)
    // T04: the room cannot dial the app that died, and its own `peers` must not
    // name it. A room whose app held it from the start has no authority seat to
    // delete (that seat is `''` until a transfer), so the entry is found by the
    // address every survivor measured for itself.
    if (deadAddress !== null) {
      for (const [seat, address] of [...room.nodes]) {
        if (address === deadAddress) room.nodes.delete(seat)
      }
    }
    servesRoom = true
    transfer = { epoch, memberId: host, reason: 'link_closed' }
    const text = JSON.stringify(authorityChangedFrame(transfer))
    for (const socket of sockets.keys()) socket.send(text)
    broadcastRoomState()
    broadcastPeers()
    // T247b / §14 row 3, ADR-016: the app this room left behind cannot be listed
    // in the room's peers any more (the invitation and the successor's dial both
    // name only apps that answer), so the one link it will hear the new epoch on
    // is a mesh link kept for exactly that. A frozen app never closes its
    // sockets, so it has not dialled in: this node dials it, and keeps dialling
    // until it answers.
    if (deadAddress !== null) mesh.tell(deadAddress)
    // T05 / §14, ADR-024: a restored room keeps the file's **path** nowhere
    // (`restoreRoomInto()` drops `media`: the bytes live only in the owner's
    // process), so a room that had a file says so once, plainly, rather than
    // showing a film no new window can load. The windows that already have the
    // file keep playing - nothing is remounted at a transfer.
    if (state.room.media !== null) {
      broadcastChat(
        postChat(
          room,
          { kind: 'system', name: 'Watch Party', text: RESTORED_WITHOUT_FILE_SENTENCE },
          now,
        ),
      )
    }
    log(`[node] promoted epoch=${epoch} seat=${host}`)
  }

  /**
   * T03 / `spec.md` §4.4 rules 1-2: the link to the authority **closed**. That
   * is a process death, not a silence, so this is not a presence timeout - the
   * settle below is only long enough that one dropped packet cannot make two
   * nodes act. Then §4.4 rule 1 reads the successor off the replica, and the node
   * either takes the room itself or dials the node that did.
   */
  const linkLost = async (deadAddress: string | null): Promise<LinkFailover> => {
    if (servesRoom) return { kind: 'serve' }
    const state = replica.latest()
    if (state === null) return { kind: 'none' }
    // T05 / `spec.md` §14, ADR-024: file mode is the exception - the bytes are
    // in the owner's app, so its death ends the room instead of moving it. The
    // windows hear one sentence (`roomOver`) and their sockets close, so no
    // page ladder re-dials a room that is over.
    if (ownerAppDied(state)) return { kind: 'ended' }
    const successor = successorOf(state, state.room.authority.memberId, deadAddress)
    if (successor === null) return { kind: 'none' }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, NODE_SETTLE_MS)
      timer.unref?.()
    })
    if (successor.memberId === ownSeat) {
      promote(state, deadAddress)
      return { kind: 'serve' }
    }
    const target = parseDialAddress(successor.address)
    if (target === null) return { kind: 'none' }
    roomTarget = target
    return { kind: 'redial', target }
  }

  /**
   * T247 / §14 row 3 ("Old host returns"), ADR-016 rule 3: a node link has said
   * the room moved, at an epoch beyond this app's own. This app was frozen while
   * that happened, so the room it still serves is the fork. It stops serving,
   * keeps what it had for the relay's use, and points every window that re-dials
   * at the node that does hold the room - where the window's own seat and proof
   * re-seat it as an ordinary member. It never reclaims: its old epoch is refused
   * `stale_host` by the room that has the room now.
   */
  function stepDown(change: AuthorityChangedFrame, dialled: DialAddress | null = null): void {
    if (steppedDown || !servesOwnRoom() || !superseded(room.authority.epoch, change)) return
    // T247d: the address on the link that dialled in is a target on its own. The
    // room's own list is the first answer while it still names the seat (the
    // window's line then says whose room it is); when a promote has already
    // dropped that seat, the link's address is all the handover needs.
    const target = parseDialAddress(room.nodes.get(change.memberId) ?? '') ?? dialled
    if (target === null) {
      // Without the new host's address there is nowhere to hand the window to,
      // and seating it in this room would be the fork again by another route.
      log(`[node] stepped-down pending seat=${change.memberId} (no address)`)
      return
    }
    steppedDown = true
    servesRoom = false
    roomTarget = target
    transfer = null
    // The room's facts follow the node that holds it; this process is a relay
    // now, and its own room is kept for nothing but the seats' names.
    room.authority = { memberId: change.memberId, epoch: change.epoch }
    log(
      `[node] stepped-down epoch=${change.epoch} seat=${change.memberId || 'none'} target=${target.host}:${target.port}`,
    )
    // Each window's own ladder re-dials its sidecar; `roomTarget` (below) sends
    // that re-dial on to the room's new host instead of seating it here.
    for (const socket of [...sockets.keys()]) {
      // T247d / §14 row 5: the window says its one line from the same frame a
      // transfer sends it (§4.4 rule 2), before the close that re-dials it. With
      // no seat to name, the line is the generic one - "another window has the
      // room now" - which is the honest reading of a link that named no seat.
      send(socket, change)
      closing.add(socket)
      socket.close()
    }
  }

  /** What the relay can ask of the node it belongs to (`relayToRoom()`). */
  const nodeLink: NodeHooks = {
    address: ownAddress,
    seat: (memberId) => {
      ownSeat = memberId
    },
    roomCode: (code) => {
      joinedCode = code
    },
    peers: (members) => mesh.adopt(members),
    lost: linkLost,
    serve: handoff,
    watchSilence: (watcher) => {
      silentWatchers.add(watcher)
      return () => {
        silentWatchers.delete(watcher)
      }
    },
  }

  /**
   * T148b / ADR-049: a member is present only while the room hears from it.
   * The close handler above is the only other path to `offline`, so a socket
   * that dies without a close (Wi-Fi dropping, a suspended laptop) leaves its
   * row `online` for the rest of the evening. This sweep marks that silence:
   * it never closes a socket, never writes `playback` and never touches the one
   * writer's commands.
   *
   * T246 / §4.4: the sweep is the whole ladder now - `suspect` at 10 s and
   * `offline` at 20 s, asked of `presenceAt()` so the numbers have one home.
   * The owner's seat is not exempt from the `suspect` row: when that window is
   * the one that has gone quiet, this is the row the others' rosters draw the
   * reconnecting badge from. It is still exempt from `offline` while its socket
   * is open - the window that serves the room must not make the count say it is
   * empty (ADR-049) - and §4.4's 20 s authority move is the mesh's (T247).
   *
   * The tick is a quarter of the cutoff (capped at one second), so the count
   * drops within a second of the 20 s the spec names rather than at the next
   * full window; the test's 1500 ms cutoff therefore settles inside 4 s.
   */
  const presenceMs = presenceSweepMs()
  const presenceTickMs = Math.min(1000, Math.max(1, Math.floor(presenceMs / 4)))
  const presenceSweep = setInterval(() => {
    const at = now()
    let changed = false
    for (const member of room.members.values()) {
      const due = presenceAt(member.lastSeen, at, presenceMs)
      if (due === 'online' || member.status === due) continue
      if (due === 'offline' && room.owner === member.id) {
        const open = [...sockets.values()].some((seated) => seated.id === member.id)
        if (open) continue
      }
      if (due === 'suspect') markSuspect(room, member.id)
      else markOffline(room, member.id, () => at)
      changed = true
    }
    if (changed) broadcastMembers()
  }, presenceTickMs)
  presenceSweep.unref?.()
  wss.on('close', () => {
    clearInterval(presenceSweep)
    // T04: the mesh ends with the room socket - no peer link, no sweep, survives
    // a sidecar that has stopped listening.
    mesh.close()
  })

  /**
   * ADR-032's window, owned by the authority and by nothing else. One timer per
   * pending page; it is the only thing that turns `pendingPage` into a
   * `pageCommitted`. No client holds a timer for this, so a slow or frozen
   * window can neither commit early nor late — the page it previews has no say.
   */
  let pageTimer: ReturnType<typeof setTimeout> | null = null

  const stopPageTimer = (): void => {
    if (pageTimer === null) return
    clearTimeout(pageTimer)
    pageTimer = null
  }

  // §5's `pageCommitted` goes to everyone, sender included: every app navigates
  // now, and a later joiner reads the same page from its `welcome` snapshot.
  const commitPage = (): void => {
    const previous = room.page
    const commit = commitDuePage(room, now)
    if (commit === null) return
    const text = JSON.stringify(pageCommittedFrame(commit.page, commit.by, commit.at))
    for (const socket of sockets.keys()) socket.send(text)
    // §6.5: a page commit resets the room to a new film, so the gate that was
    // waiting for a seek on the old one is gone (`commitDuePage` clears it).
    stopGateTimer()
    log(`[page] committed page=${commit.page} by=${commit.by} at=${commit.at}`)
    // ADR-049: the room's log says where it went, once, at the commit and never
    // at the stage - a cancelled preview posts nothing, because this function is
    // the only place a page becomes the room's. A re-commit of the page the room
    // already holds says nothing a second time.
    if (commit.page !== previous) {
      broadcastChat(postSystemChat(room, commit.by, () => `Moved to ${commit.page}`, now))
    }
    // T02 / ADR-061: "on every change of page". It goes after the chat line, so
    // a node folds the line itself and then takes the authority's tail wholesale
    // instead of appending it a second time.
    broadcastRoomState()
  }

  const startPageTimer = (expiresAt: number): void => {
    stopPageTimer()
    pageTimer = setTimeout(() => {
      pageTimer = null
      const pending = room.pendingPage
      if (pending === null) return
      // A timer that fired a hair early waits out the rest of the window rather
      // than dropping the change: the commit is the authority's decision, and it
      // happens when the window has really ended.
      if (now() < pending.expiresAt) {
        startPageTimer(pending.expiresAt)
        return
      }
      commitPage()
    }, Math.max(0, expiresAt - now()))
    pageTimer.unref?.()
  }

  /**
   * §6.5's deadline, owned by the authority exactly as ADR-032's window is: one
   * timer per open gate, re-armed if it fires a hair early, and it releases the
   * gate even when a window never answers. The gate itself is `room.ts`'s; this
   * only decides *when* the room stops waiting, so a test can drive the same
   * release by moving `room.gate`'s deadline rather than by waiting 8 s.
   */
  let gateTimer: ReturnType<typeof setTimeout> | null = null

  const stopGateTimer = (): void => {
    if (gateTimer === null) return
    clearTimeout(gateTimer)
    gateTimer = null
  }

  /** §5's `ready` frame, to everyone including the sender (§5's echo rule). */
  const broadcastReady = (): void => {
    const frame = gateFrame(room)
    if (frame === null) return
    const text = JSON.stringify(frame)
    for (const socket of sockets.keys()) socket.send(text)
    debug(
      `gate ready=${frame.ready.length} waiting=${frame.waiting.length} deadline=${frame.deadline}`,
    )
  }

  /**
   * §5's `sourceInfo`, to everyone including the member it names (§5's echo
   * rule, and ticket 229's "the frame is the room's, not the reporter's"): a
   * member who has reported no duration of its own still learns who differs. It
   * goes out only when the list actually changed, so a report every 3 s is not
   * a frame every 3 s.
   */
  const broadcastSourceInfo = (): void => {
    const ids = membersWithDifferentSource(room)
    const text = JSON.stringify(sourceInfoFrame(ids))
    for (const socket of sockets.keys()) socket.send(text)
    debug(`source differs=${ids.length} canonical=${room.playback.timelineDuration ?? 'none'}`)
  }

  const releaseGate = (by: string): void => {
    stopGateTimer()
    const released = releaseReadyGate(room, now())
    if (released === null) return
    // §6.5 step 4: the state that carries `startAt` is §6.4's scheduled start, so
    // every window starts on the same beat. §6.5 step 5: the ones that never
    // acked are left to the ladder, and nothing about them goes to chat.
    debug(
      `gate released startAt=${released.startAt} maxRtt=${released.maxRtt} ` +
        `ready=${released.ready.length} waitedOut=${released.waiting.length}`,
    )
    broadcastState(by, 'seek')
  }

  const armGateTimer = (): void => {
    stopGateTimer()
    const gate = room.gate
    if (gate === null) return
    gateTimer = setTimeout(() => {
      gateTimer = null
      const current = room.gate
      if (current === null) return
      if (now() < current.deadline) {
        armGateTimer()
        return
      }
      releaseGate(current.by)
    }, Math.max(0, gate.deadline - now()))
    gateTimer.unref?.()
  }

  /**
   * ADR-044's one door, asked the same way by a page's `hello` and a node's
   * (T04): a barred address is refused without looking at the code, a room that
   * has ended admits nobody, and a code that does not match spends a refusal.
   * `expected` is the room's code - for a node link, the code of the room its
   * page joined, which is not this app's own room code.
   */
  const passesGate = (
    socket: PeerSocket,
    frame: HelloFrame,
    remoteAddress: string | undefined,
    expected: string,
  ): boolean => {
    const address = remoteAddress ?? 'unknown'
    // T68: a barred address is refused without looking at the code at all, so a
    // guesser that has spent its minute gets one final answer and no comparison.
    if (refusals.blocked(address)) {
      fail(socket, 'bad_room')
      closing.add(socket)
      socket.close()
      return false
    }
    // F4: the end is final. The code is left in place, so this has to be asked
    // first — without it a late hello would match, and a loopback client would
    // be seated as a fresh owner of a room the spec says cannot exist.
    if (room.closed) {
      fail(socket, 'bad_room')
      return false
    }
    if (frame.code !== expected) {
      // The socket stays open until it has spent its refusals: the page shows one
      // sentence and lets them retype, and T68 makes a script pay for the loop.
      const verdict = refusals.refuse(socket, address)
      fail(socket, 'bad_room')
      if (verdict.blockAddress) {
        log(
          `[gate] address refused for ${ADDRESS_BLOCK_MS / 1000}s ` +
            `refusals=${verdict.addressRefusals} addr=${address}`,
        )
      }
      if (verdict.closeSocket) {
        closing.add(socket)
        // `close()`, not a drop: the frame above must reach the caller, which is
        // how a test - and a person - sees the fifth refusal end the attempt.
        socket.close()
        log(`[gate] closed socket refusals=${verdict.socketRefusals} addr=${address}`)
      }
      return false
    }
    return true
  }

  const joinMember = (socket: PeerSocket, frame: ClientFrame, remoteAddress: string | undefined): void => {
    if (frame.type !== 'hello') return
    if (!passesGate(socket, frame, remoteAddress, room.code)) return
    const address = remoteAddress ?? 'unknown'

    const joinedAt = now()
    // T148 / ADR-033 rule 1: the page's stored id chooses the seat. A client
    // that sends none - a scripted one, or an older page - is a new person and
    // gets a fresh row, exactly as before the field existed.
    // T165 / ADR-053: the id is a quote unless it arrives with the proof the room
    // issued that page (`members` broadcasts every id, so an id is public). A
    // hello naming an occupied row without its proof is seated as a new member.
    const requestedId = typeof frame.id === 'string' ? frame.id.trim() : ''
    const presentedProof = typeof frame.proof === 'string' ? frame.proof : ''
    const candidate: Member = {
      id: requestedId.length === 0 ? newId() : requestedId,
      name: normalizeName(frame.name),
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

    const result = joinRoom(room, candidate, {
      isLocal: isLocal(remoteAddress),
      ...(presentedProof.length === 0 ? {} : { proof: presentedProof }),
      mintId: newId,
    })
    if (!result.ok) {
      fail(socket, result.code)
      return
    }
    if (result.seatClaimRefused) {
      // T165: the refused id and the presented proof are data from the wire, and
      // a newline in either would forge a log line (AGENTS.md rule 10), so the
      // line is fixed and names neither.
      log('[room] seat claim refused: a hello named an occupied seat without its proof')
    }

    // T148: one row, one connection. The socket the row pointed at is dropped
    // from the map **before** it is closed, because its close handler reads a
    // seat's absence as a departure - and for the owner that is the room's end.
    // `closing` makes the replaced socket's late frames (a second `hello`, above
    // all) inert rather than a re-seat that would kick this new connection.
    for (const [previous, seated] of sockets) {
      if (seated.id !== result.member.id) continue
      sockets.delete(previous)
      closing.add(previous)
      previous.close(SEAT_REUSED_CLOSE_CODE, SEAT_REUSED_CLOSE_REASON)
      log(`[room] reseated id=${seated.id} addr=${address}`)
    }
    sockets.set(socket, result.member)
    // T03 / `spec.md` §4.4: where this seat's node answers, if it said so. It is
    // the room's fact, not the connection's: a survivor has to dial the successor
    // after this socket is long gone, and every window prints the current host's
    // address in its invitation. A hello with no readable address leaves the seat
    // unlisted - and a seat with no node has no vote in the successor choice.
    //
    // T04 / ADR-061: the app that **serves** the room is one of its nodes too, and
    // its own window cannot name its address (a page cannot know it). The first
    // loopback page - that window - carries it instead, under the seat it took, so
    // the room's node list is every node in the room and every node can dial every
    // other. A later loopback visitor is a browser on this machine, not a node.
    const nodeAddress = remoteAddressOf(frame)
    const own = ownAddress()
    if (nodeAddress !== null) {
      room.nodes.set(result.member.id, nodeAddress)
    } else if (own !== null && isLocal(remoteAddress) && ![...room.nodes.values()].includes(own)) {
      room.nodes.set(result.member.id, own)
    }
    send(socket, {
      type: 'welcome',
      selfId: result.member.id,
      room: snapshot(room),
      members: wireMembers(room),
      // §4.6: the ring buffer itself, already trimmed to the last 100 by `postChat`.
      chatTail: room.chat.slice(),
      epoch: room.authority.epoch,
      // T165 / ADR-053: this connection's own proof, so the page can keep it in
      // its cookie and prove the seat on its next load. Never broadcast.
      proof: result.proof,
    })
    // §5: `sourceInfo` is "after reports", but a window that joins a room where
    // the flag is already up would otherwise read it only at the next report -
    // and a paused room reports nothing. The frame is the room's, so the newcomer
    // gets the room's current answer, to itself, and only when there is one.
    const differing = membersWithDifferentSource(room)
    if (differing.length > 0) send(socket, sourceInfoFrame(differing))
    // T03 / `spec.md` §4.4 rule 2: a room this app took from a replica tells
    // every seat that arrives after the move - the page it is handing over
    // included - who has it now, because that page's own connection never saw
    // the transfer and its window must say so in one line.
    if (transfer !== null) send(socket, authorityChangedFrame(transfer))
    // §4.3 invariant 9 has no separate frame here: the snapshot *is* the
    // command, and `room.revision` travels with it. A newcomer's arrival must
    // produce no `state` for anyone (T6b's Safety line), so the alignment is a
    // welcome and nothing else.
    broadcastMembers()
    // T04 / ADR-061: the newcomer's node is a node of the room now, so every node
    // hears the room's list - and this app's own mesh hears it too, which is how
    // the link between the two is opened by whichever side's address is lower.
    broadcastPeers()
    broadcastChat(postSystemChat(room, result.member.id, (label) => `${label} joined`, now))
    // T68 box 3's other half: an accepted join is one line, so "a correct code
    // still works" is readable beside the refused sockets. It rides the dev
    // channel like the page's other counting lines: the shipped log's shape is
    // pinned by a contract test that a new line at join time would break.
    debug(`[room] joined id=${result.member.id} addr=${address}`)
  }

  wss.on('connection', (socket: PeerSocket, request: IncomingMessage) => {
    socket.on('error', () => {
      // A socket that dies mid-frame is the close handler's business.
    })

    // T01 / ADR-061: a page that names a room on its own socket is not seated
    // here. This sidecar opens one link to that room and relays the page's
    // frames to it and the room's frames back, so the window's socket is its
    // own origin and the room is one hop away. The target is read only from a
    // loopback caller: the window loads its page from 127.0.0.1, and a remote
    // caller must not be able to use this sidecar as a relay.
    //
    // T03 / ADR-061: two facts change where that page goes. `roomTarget` is the
    // node the room moved to, so a survivor's re-dial reaches the room and not
    // the process that died (§4.4). `servesRoom` is this node having taken the
    // room: the room is here now, and the page is a seat of it - the query still
    // names the app that is gone, which is exactly why it must not be followed.
    const named = isLoopback(request.socket.remoteAddress) ? relayTargetOf(request.url) : null
    // T247 / §14 row 3: a window that re-dials after this app stepped down has
    // no room on its own query any more - the target is where the room moved.
    const target = roomTarget ?? named
    if (target !== null && !servesRoom) {
      relayToRoom(socket, request, target, log, replica, nodeLink)
      return
    }
    seatConnection(socket, request)
  })

  /**
   * T03 / `spec.md` §4.4 rule 2: the room moved to this app while its own
   * window's page was relaying to the app that died. The page's socket is kept -
   * its player is neither reloaded nor remounted, and the film's position keeps
   * advancing - and becomes an ordinary seat of the room this process serves,
   * seated by the `hello` it already sent, which carries its id and its proof
   * (so the seat, its offset and its grant survive the move).
   */
  function handoff(socket: PeerSocket, request: IncomingMessage, hello: string | null): void {
    seatConnection(socket, request)
    const frame = hello === null ? null : parseFrame(hello)
    if (frame === null || frame.type !== 'hello') {
      fail(socket, 'bad_room')
      return
    }
    joinMember(socket, frame, request.socket.remoteAddress)
  }

  /**
   * T04 / ADR-024, ADR-061: another app's node dialled this one - the link that
   * makes a room of N apps N(N-1)/2 links. It is a room caller like any other
   * (**ADR-044**: the code rides its `hello`, and a wrong one is refused and
   * counted by the same book), and it is not a seat: no roster row, no chat line,
   * no welcome, and nothing of a page's is ever relayed over it. What it gets is
   * the room's node list and the room's own `pong` (`mesh.ts` answers that).
   */
  function adoptNodeLink(socket: PeerSocket, frame: HelloFrame, request: IncomingMessage): void {
    if (!passesGate(socket, frame, request.socket.remoteAddress, joinedCode ?? room.code)) return
    const address = remoteAddressOf(frame)
    if (address === null) {
      // A link that names no address is one this node can never dial back, so it
      // is not a link the mesh can hold. There is no code to fault (§5 has none
      // for it), so the socket simply ends.
      log('[mesh] node link ended: its hello named no address')
      closing.add(socket)
      socket.close()
      return
    }
    const link = mesh.accept(address, (out) => send(socket, out))
    inboundLinks.set(socket, link)
    // T247 / ADR-016 rule 3: a node that dials in with an older epoch is the app
    // the room left behind - frozen, then resumed. One frame says who holds the
    // room now; its own epoch is refused `stale_host` from that moment on, so it
    // cannot reclaim.
    if (transfer !== null && peerEpochStale(room.authority.epoch, frame.lastEpoch)) {
      send(socket, authorityChangedFrame(transfer))
      log(`[mesh] stale addr=${address} epoch=${room.authority.epoch}`)
    }
    // T247b / §14 row 3, ADR-016: the same handshake read the other way. A node
    // whose room stands at a higher epoch is the app this room was left behind
    // by - the successor, dialling back on the link `mesh.tell()` keeps
    // (`promote()`). This room is the fork, so it stands down and hands its
    // windows to that node, and it cannot reclaim (§4.4 rule 3): its own stale
    // hello is refused there. The seat comes off this room's stale roster, which
    // is what names the holder in the window's one line - and T247d: when that
    // roster no longer lists it (the successor's window left this room at the
    // promote, taking its seat with it), the address on the link is the target
    // and the line is the generic one. A missing seat is never a reason to keep
    // serving a room that moved.
    const ahead = frame.lastEpoch
    if (
      !steppedDown &&
      servesOwnRoom() &&
      typeof ahead === 'number' &&
      superseded(room.authority.epoch, { epoch: ahead, memberId: '' })
    ) {
      const handover = handoverOf(room.nodes, address)
      if (handover === null) {
        log(`[mesh] ahead addr=${address} epoch=${ahead} (unreadable address)`)
      } else {
        log(
          `[mesh] ahead addr=${address} epoch=${ahead} seat=${handover.memberId || 'none'}`,
        )
        stepDown(
          authorityChangedFrame({ epoch: ahead, memberId: handover.memberId, reason: 'link_closed' }),
          handover.target,
        )
      }
    }
    // The room's list, straight away: the dialling side may have learned it only
    // from this app's own `roomState`, and a node dials every node it is told of.
    // Only a node that serves a room has a list to send: a relaying node's
    // `room.nodes` is the empty room it happens to hold, and sending that would
    // tell the peer the room has no nodes - which is how a returned host lost
    // the link back to the room it has to step down to (T247).
    if (servesOwnRoom() && !steppedDown) send(socket, peersFrame(room.nodes))
    log(`[mesh] accepted addr=${address}`)
  }

  /** One connection's seat and frames: the room's own handler, page or guest alike. */
  function seatConnection(socket: PeerSocket, request: IncomingMessage): void {
    socket.on('message', (data) => {
      // T68: a socket this file ended for guessing is already closed; anything
      // still in flight from it must not be counted or answered.
      if (closing.has(socket)) return
      const frame = parseFrame(data)
      // Not JSON, or no `type`: nothing to dispatch on, same rule as unknown types.
      if (frame === null) return

      const member = sockets.get(socket)
      if (member === undefined) {
        // T04 / ADR-061: a node's link has no seat, so it is answered before the
        // room's own dispatch ever sees it.
        const link = inboundLinks.get(socket)
        if (link !== undefined) {
          link.heard(data)
          return
        }
        if (frame.type === 'hello' && frame.node === true) {
          adoptNodeLink(socket, frame, request)
          return
        }
        joinMember(socket, frame, request.socket.remoteAddress)
        return
      }

      // T167 / ADR-049: any frame from a seated member is proof the connection is
      // live, so presence is restored here, where the socket's member is read,
      // rather than in one case (a `ping` used to be the only frame that touched
      // `lastSeen`). `markOnline` returns true only for a row the sweep had marked
      // `offline`: one roster frame per return, none for the beats that follow.
      if (markOnline(room, member.id, now)) broadcastMembers()

      switch (frame.type) {
        case 'rename': {
          renameMember(room, member.id, normalizeName(frame.name), now)
          broadcastMembers()
          return
        }
        case 'play':
        case 'pause':
        case 'seek': {
          const result = applyCommand(room, member.id, frame, now)
          if (!result.ok) {
            fail(socket, result.code)
            return
          }
          // §5's idempotency rule: an accepted-but-unchanged command is not
          // news. No `state`, no `revision` bump, and no "seeked to" line.
          if (!result.applied) return
          // §6.4's decision, once per press: the instant and the input that
          // produced it, so the manual gate can read floor vs RTT.
          if (result.startAt !== undefined) {
            debug(
              `scheduled-start startAt=${result.startAt} maxRtt=${result.maxRtt ?? 0} ` +
                `leadMs=${result.leadMs ?? 0} reason=${result.reason}`,
            )
          }
          broadcastState(member.id, result.reason)
          if (result.gate !== undefined) {
            // §6.5 steps 2 and 3: the room is paused at the target, everyone is
            // told what the gate owes them, and the deadline starts now.
            broadcastReady()
            armGateTimer()
          } else {
            // Any other applied command ended a gate that was open (`applyCommand`
            // clears it), so its timer goes with it.
            stopGateTimer()
          }
          if (frame.type === 'seek') {
            // §4.6's third sentence: the authority's position, never the client's text.
            broadcastChat(
              postSystemChat(
                room,
                member.id,
                (label) => `${label} seeked to ${formatClock(room.playback.position)}`,
                now,
              ),
            )
          }
          return
        }
        case 'ping': {
          // §6.1: one loop, two jobs. The beat keeps this member's `lastSeen`
          // honest (the 10 s / 20 s presence ladder is T17's), and the
          // same frame is the clock sample. `t1` is the receive instant and `t2`
          // the send one; the member works out its own offset from all four and
          // the authority never learns it (§4.3 invariant 4). `lastSeen` itself
          // was already moved at the read of `member` above (T167).
          if (typeof frame.t0 !== 'number' || !Number.isFinite(frame.t0)) return
          const t1 = now()
          send(socket, { type: 'pong', t0: frame.t0, t1, t2: now() })
          return
        }
        case 'readyAck': {
          // §6.5 step 3: one member's player can play the seek's target. A second
          // ack, or one that arrives after the deadline, changes nothing and is
          // not an error (§6.5's last line).
          const ack = ackReadyGate(room, member.id)
          if (!ack.changed) return
          broadcastReady()
          if (ack.complete) releaseGate(member.id)
          return
        }
        case 'setOffset': {
          // §4.5 / §5's `setOffset {timelineOffset}` (ticket 230). A member's own
          // copy against the room's timeline, and only in a room watching a
          // website: file mode receives the same bytes in every window, so the
          // control is hidden there and the value stays 0 (§4.5's scope, §7.2).
          // In a file room the frame is dropped like one this file cannot read
          // (§5's last rule) — nothing stored, no `members` moved.
          if (room.page === null) return
          if (typeof frame.timelineOffset !== 'number' || !Number.isFinite(frame.timelineOffset)) return
          const offset = frame.timelineOffset
          if (member.timelineOffset === offset) return
          member.timelineOffset = offset
          offsetSetAt.set(member.id, now())
          // The value is the room's, not the member's alone: the authority
          // computes this member's targets from it, so §5's `members` is what
          // tells every window — and this member's own row is how the page reads
          // back what it just set. Nothing of it is chat (R34).
          broadcastMembers()
          debug(`offset member=${member.id} timelineOffset=${offset}`)
          return
        }
        case 'report': {
          // §5: a measurement, never a command. It may produce a correction to
          // **this member only**; it can never move `playback` or `revision`
          // (§4.3 invariant 1, T6a's Safety line).
          if (
            typeof frame.position !== 'number' ||
            !Number.isFinite(frame.position) ||
            typeof frame.readyState !== 'number' ||
            !Number.isFinite(frame.readyState) ||
            typeof frame.rtt !== 'number' ||
            !Number.isFinite(frame.rtt)
          ) {
            return
          }

          const at = now()
          // §6.4: the authority's `maxRtt` input arrives on every report (T8).
          member.rtt = Math.max(0, frame.rtt)

          // §4.5's free half (ticket 229): `duration`/`origin` are the room's
          // only way to learn this member's copy, and a length mismatch is not
          // drift - so the copy is recorded *before* the gate's early return
          // below, or a room that spends a gate waiting would forget who is
          // watching a different one. The first duration reported becomes the
          // room's canonical `timelineDuration`; a later, disagreeing one is
          // flagged and never replaces it.
          const duration =
            typeof frame.duration === 'number' && Number.isFinite(frame.duration) && frame.duration > 0
              ? frame.duration
              : undefined
          const origin =
            typeof frame.origin === 'string' && frame.origin.length > 0 ? frame.origin : undefined
          const source = recordSource(room, member.id, duration, origin)
          // The rows carry each member's own duration, so `members` is what lets
          // every window work out the gap it shows beside the flag (§4.5). One
          // broadcast per real change of a copy, not one per report.
          if (source.sourceChanged) broadcastMembers()
          if (source.flaggedChanged) broadcastSourceInfo()

          // §6.5: while the gate is open the room is paused at the seek's target
          // and every window is moving to it, so a report is not evidence of
          // drift — the ladder issues no rate nudge, no seek and no snap until the
          // gate has released. A strike taken during the wait would leave a
          // correction armed against a member that has just arrived on target.
          if (room.gate !== null) {
            member.driftStrikes = 0
            return
          }

          // §6.7's first extra rule (ticket 230): an offset the member has just
          // taken moves its own target by up to 5 s, and a correction aimed at
          // the target it had a moment ago is exactly the jump the press was
          // trying to avoid. For OFFSET_SUPPRESS_MS the ladder says nothing about
          // this member — no nudge, no seek, no snap — and takes no strike
          // meanwhile, so the window that follows starts clean.
          const offsetAt = offsetSetAt.get(member.id)
          if (offsetAt !== undefined && at - offsetAt < OFFSET_SUPPRESS_MS) {
            member.driftStrikes = 0
            debug(`offset-silent member=${member.id} since=${offsetAt} at=${at}`)
            return
          }

          // §4.5's sign, once: the member's playhead in room time versus where
          // the room says this member's copy should be. T221b2: the upper bound
          // is the media's own end, not a seek's bound - §4.5's quarter second
          // is where a *seek* stops, and using it here read a film sitting at its
          // end as exactly the deadband of drift and snapped that member for ever.
          // §6.2's one function, plus §4.5's sign: `target` is where **this
          // member's** copy belongs (`targetFor`, offset included; T221b2 bounds
          // it by the media's own end). T230: the drift is that target against
          // the member's own reported position — §6.7's own snippet,
          // `drift = target − video.currentTime`. Subtracting the offset from
          // the report *and* adding it to the target applies it twice, which is
          // a member standing exactly on its own target reading 2 × offset of
          // drift and being snapped away from it every few seconds.
          const target =
            duration === undefined
              ? targetFor(room.playback, member, at)
              : driftTarget(room.playback, member, at, duration)
          const drift = frame.position - target
          const bad = Math.abs(drift) >= CORRECTION_DEADBAND_SECONDS
          // §6.3's first guard: consecutive bad reports, cleared by a good one.
          // A buffering report still counts — the drift is real even though the
          // correction has to wait (§6.7).
          member.driftStrikes = bad ? member.driftStrikes + 1 : 0

          const decision = decideCorrection({
            drift,
            playing: room.playback.playing,
            readyState: frame.readyState,
            driftStrikes: member.driftStrikes,
            lastCorrectionAt: lastCorrectionAt.get(member.id) ?? null,
            nowMs: at,
            target,
            ...(duration === undefined ? {} : { duration }),
          })

          // The manual gate (T7b2) reads this rather than guessing: every input
          // and the action chosen, one line per report, dev builds only.
          debug(
            `correction member=${member.id} drift=${drift.toFixed(3)} ` +
              `readyState=${frame.readyState} strikes=${member.driftStrikes} ` +
              `last=${lastCorrectionAt.get(member.id) ?? 'none'} action=${decision.action} ` +
              `rate=${decision.rate}`,
          )

          if (decision.action === 'none') return
          lastCorrectionAt.set(member.id, at)

          if (decision.action === 'nudge') {
            // §6.3, to that one client only: a rate, the place the gap is
            // heading, and the authority-clock bound the page enforces (T7b2).
            send(socket, {
              type: 'nudge',
              target: decision.target ?? target,
              rate: decision.rate,
              untilAuthorityMs: decision.untilAuthorityMs ?? at,
            })
            return
          }

          // A hard seek (§6.3) or a paused snap (§6.3) is a **targeted**
          // `state`: the frame shape the page already applies, sent to this
          // socket alone. `room.playback` is untouched, so no revision moves
          // and no other member is disturbed (R8).
          //
          // T230 / §5: the frame carries the **room's** timeline, as `state`
          // always has, and each page maps that into its own copy by adding its
          // offset (§6.7). This frame's target is already the member's own, so
          // the value on the wire is that target less the offset — otherwise the
          // page adds it a second time and lands a dub two logos past the room.
          const correction: Playback = {
            ...room.playback,
            position: (decision.target ?? target) - member.timelineOffset,
            updatedAt: at,
          }
          send(socket, stateFrame(correction, room.revision, room.authority.memberId, 'seek'))
          return
        }
        case 'setMedia': {
          // §7.2, owner-only and checked by `setMedia()` before anything is
          // assigned. A frame that cannot be read is ignored (§5), not refused:
          // the same rule `report` and `chat` keep.
          if (
            typeof frame.id !== 'string' ||
            typeof frame.title !== 'string' ||
            typeof frame.duration !== 'number' ||
            !Number.isFinite(frame.duration) ||
            typeof frame.path !== 'string' ||
            typeof frame.epoch !== 'number' ||
            !Number.isFinite(frame.epoch)
          ) {
            return
          }
          const result = setMedia(room, member.id, frame, existsSync)
          if (!result.ok) {
            fail(socket, result.code)
            return
          }
          // A successful pick cleared any pending page (§4.2), so its window has
          // nothing left to commit and the timer goes with it. A **refused** pick
          // returned above, leaving the pending page exactly where it was.
          stopPageTimer()
          // T9a2: the room's record of what it accepted, with the duration the
          // owner's page measured before this frame was sent. A refused pick
          // never reaches here, so this line's absence is the proof that no file
          // was registered.
          const registered = room.media
          if (registered !== null) {
            log(
              `[media] registered id=${registered.id} title=${registered.title} ` +
                `duration=${registered.duration} type=${registered.contentType} path=${registered.path}`,
            )
          }
          // T9a3: every window already here learns the same field `welcome`
          // carries — the owner's included, which otherwise hears nothing of its
          // own pick. It is the wire snapshot, so the path stays in this process.
          const mediaText = JSON.stringify({ type: 'media', media: snapshot(room).media } satisfies ServerFrame)
          for (const socket of sockets.keys()) socket.send(mediaText)
          // T230b / §4.5's scope: the pick cleared every member's `timelineOffset`
          // (§7.2 — one copy, so no offset has a meaning), and each window reads
          // its own number off §5's `members`, so without this frame a page keeps
          // applying the offset it was told about a moment ago and drifts its own
          // picture away from the room the authority now says is in line. Sent
          // before the reset's `state` below, so no window maps the new film's
          // position through an offset the room has already dropped.
          broadcastMembers()
          // T166 / R44, ADR-050 item 1: `setMedia()` has moved the room to
          // position 0, paused, and this is the authority publishing it - the
          // frame §5 already has, not a second reset. It follows the `media`
          // frame so a window that was holding its own preview has already
          // dropped it (the pick ends the page), and the page applies the reset
          // to the new film instead of seeking it to the old film's position.
          broadcastState(member.id, 'media')
          // ADR-049: the pick is the room's log's second event - one dimmed line
          // at the moment the file becomes the room's, naming the file by the
          // title the picker gave it (never the path, which stays here).
          if (registered !== null) {
            broadcastChat(postSystemChat(room, member.id, () => `Opened ${registered.title}`, now))
          }
          return
        }
        case 'setPage': {
          // A frame that cannot be read is ignored (§5), the same rule `report`,
          // `chat` and `setMedia` keep.
          if (
            typeof frame.page !== 'string' ||
            typeof frame.epoch !== 'number' ||
            !Number.isFinite(frame.epoch)
          ) {
            return
          }
          const result = stagePage(room, member.id, frame.page, frame.epoch, now)
          if (!result.ok) {
            // `bad_page` is not a wire code (§5 has none, and inventing one is a
            // protocol change), so an address that cannot be shared is dropped
            // silently like an unreadable frame.
            if (result.code !== 'bad_page') fail(socket, result.code)
            return
          }
          // ADR-032: nothing goes to any client — the initiator included — until
          // the window ends. The initiator's own preview is local to their
          // window (03b); only the authority's timer speaks here.
          startPageTimer(result.pending.expiresAt)
          return
        }
        case 'cancelPage': {
          if (typeof frame.epoch !== 'number' || !Number.isFinite(frame.epoch)) return
          const result = cancelPage(room, member.id, frame.epoch)
          if (!result.ok) {
            fail(socket, result.code)
            return
          }
          // §5: "nobody else ever hears of it" — no frame, no chat line.
          if (result.cancelled) stopPageTimer()
          return
        }
        case 'chat': {
          // Not text is not a frame we know how to refuse: §5 ignores what it cannot read.
          if (typeof frame.text !== 'string' || frame.text.length === 0) return
          const at = now()
          const budget = budgets.get(member.id) ?? newChatBudget()
          budgets.set(member.id, budget)
          const verdict = admitChat(budget, frame.text, at)
          if (!verdict.ok) {
            // T149: the window the server began the mute in is not the window
            // this client receives it in, so the remaining time travels with
            // the refusal and the page's notice is timed from it. It is the
            // limiter's own `mutedUntil`, read and never written: the rate
            // limit itself is untouched.
            const retryAfterMs = Math.max(0, budget.mutedUntil - at)
            // The warning names a member's own state, so it goes to that member only.
            if (verdict.muted) send(socket, warningFrame(verdict.code, retryAfterMs))
            fail(socket, verdict.code, verdict.code === 'chat_rate_limited' ? retryAfterMs : undefined)
            return
          }
          const message = postChat(
            room,
            {
              kind: 'user',
              memberId: member.id,
              name: displayNameOf(room, member.id),
              text: frame.text,
            },
            () => at,
          )
          broadcastChat(message)
          // T22: one line per accepted message, the sender and the length - never
          // the text, and ASCII whatever was typed (`AGENTS.md` rule 10). The
          // message id lets this line be paired with the page's own line.
          log(`[chat] m=${message.id} from=${member.id} chars=${frame.text.length}`)
          return
        }
        default:
          // §5: unknown message types are ignored, not fatal (forward compatibility).
          return
      }
    })

    socket.on('close', () => {
      refusals.forget(socket)
      closing.delete(socket)
      // T04: a peer that closed its link is not up any more. It is not a seat, so
      // nothing of the room's roster moves - the mesh's own list does.
      const inbound = inboundLinks.get(socket)
      if (inbound !== undefined) {
        inboundLinks.delete(socket)
        inbound.dropped()
      }
      const member = sockets.get(socket)
      if (member === undefined) return
      // T247d: a window whose socket this app closed to hand it to the node that
      // holds the room (`stepDown()`) is re-dialling, not leaving. Its room moved
      // and this process is a relay now, so nothing here is that seat's departure:
      // the owner-left branch below would tell the very window that is about to
      // re-dial that the room ended (measured: `[room] over reason=owner_left`
      // straight after `[node] stepped-down`), which is the one sentence a
      // step-down exists to avoid.
      if (steppedDown) {
        sockets.delete(socket)
        budgets.delete(member.id)
        lastCorrectionAt.delete(member.id)
        return
      }
      const label = displayNameOf(room, member.id)
      sockets.delete(socket)
      budgets.delete(member.id)
      lastCorrectionAt.delete(member.id)
      // ADR-032: the initiator leaving mid-window discards the pending entry —
      // nobody else ever learns what they nearly changed (§5).
      if (dropPendingPage(room, member.id)) stopPageTimer()

      // §14's "owner leaves in file mode: room ends, everyone told plainly, no
      // pretend recovery" (ADR-024) - and T07: that is now the *file* case only.
      // R22 names the killed process **or its window closed cleanly**, so the
      // owner's own window going in a website room is a link close, not a
      // goodbye: another node holds the replica, and §12's Stop line says such a
      // room does not end with the app that held it. The end below still fires in
      // file mode (§14: the bytes are in this app) and in a website room that has
      // no other node to move to.
      if (room.owner === member.id) {
        // A node's window is a seat here, and `room.nodes` lists the seats whose
        // app can hold the room (a browser guest is a seat with no node, so it
        // cannot - ADR-061). One heir is enough for the room to move.
        const heirs = [...sockets.values()].filter(
          (seat) => seat.id !== member.id && room.nodes.has(seat.id),
        )
        // `room.media === null` is §4.2's website mode.
        if (room.media === null && heirs.length > 0) {
          // No window outlives the room it belonged to, and the room is leaving.
          stopPageTimer()
          stopGateTimer()
          log(`[room] moved reason=owner_left epoch=${room.authority.epoch} heirs=${heirs.length}`)
          // A dying process leaves a closed link and no frame, which is exactly
          // what §4.4 rule 1 reads: every node's relay link ends now, its node
          // settles 300 ms and reads successorOf() off its replica, and the
          // successor takes the room (ADR-061). Nothing is said about the room
          // being over, no replica is discarded and the listener stays up - the
          // sidecar is alive, only its window is not (the host stops it after).
          const seated = [...sockets.entries()]
          // Cleared first: a seat's socket closing is the link close, not a
          // member leaving, so no "sam left" line may be spoken while it happens.
          sockets.clear()
          budgets.clear()
          lastCorrectionAt.clear()
          for (const [remaining, seat] of seated) {
            if (!room.nodes.has(seat.id)) {
              // A browser guest or the add-on has no node to carry its page
              // (§14, ADR-061): it ends with this app and is told so, once.
              send(remaining, { type: 'roomOver', reason: 'owner_left' })
            }
            // `close()`, not `terminate()`: the frame above must leave before the
            // socket does, and a link close is what the survivors read.
            remaining.close()
          }
          for (const remaining of wss.clients) {
            // Nobody left a `hello`, so there is no room to tell anything: a
            // process death is the closest true answer.
            if (seated.some(([socket]) => socket === remaining)) continue
            remaining.terminate()
          }
          return
        }
        // No window outlives the room it belonged to.
        stopPageTimer()
        // §6.5's gate is a fact about this room, so it ends with the room.
        stopGateTimer()
        // One system line, not "sam left" plus a second line: the room's end is
        // the one fact worth telling, and chat carries it exactly once (§4.6).
        broadcastChat(postChat(room, { kind: 'system', name: label, text: ROOM_OVER_SENTENCE }, now))
        const over = JSON.stringify({ type: 'roomOver', reason: 'owner_left' } satisfies ServerFrame)
        // Every client, not only `sockets`: `wss.close()` stops new upgrades but
        // leaves existing clients open, and a socket that connected without a
        // `hello` never entered `sockets`. It must not survive to try one.
        for (const remaining of wss.clients) {
          remaining.send(over)
          if (sockets.has(remaining)) {
            // `close()`, not `terminate()`: the frame above must leave before the
            // socket does, and `ws` flushes what is queued before the close frame.
            remaining.close()
          } else {
            remaining.terminate()
          }
        }
        sockets.clear()
        budgets.clear()
        lastCorrectionAt.clear()
        // §4.4: the replica is discarded when its last connection fails. The
        // file's path goes with it (so `/media/<id>` is a 404 from here), and the
        // endpoint closes, so a window that tries to rejoin finds no room at all.
        discardRoom(room, now)
        wss.close()
        // T09: the host's signal is one of two lines - this `[room] over ` (the
        // room ended) or `[room] moved ` (the room moved, it did not end). Both
        // prefixes, trailing space included, are matched by host/WatchParty.Host/
        // RoomOverLine.cs and MainForm.cs' sidecar-stdout arm. Change a wording
        // here and change it there.
        log(`[room] over reason=owner_left id=${member.id}`)
        return
      }

      broadcastChat(postChat(room, { kind: 'system', name: label, text: `${label} left` }, now))
      markOffline(room, member.id, now)
      // T08 / `spec.md` §4.4 rule 1, ADR-061: the room cannot dial an app that is
      // gone. A window that closed is a seat whose node nobody serves, so its
      // address leaves the room's node list here - before the two frames that
      // carry it. Otherwise "the member whose app the room can dial" would be
      // read as "has an address once", and a dead app would win the next
      // transfer and be re-dialled by every node's mesh sweep for the evening.
      // A node that is merely silent keeps its vote: silence is not a close
      // (§4.4's 300 ms settle, against the 10 s / 20 s presence rules).
      const droppedNode = room.nodes.delete(member.id)
      broadcastMembers()
      // The replica's `nodes` went with `roomState` above; the mesh dials off
      // `peers`, so the departure is re-sent there too, and `adopt()` drops the
      // link to the port that no longer answers instead of sweeping it.
      if (droppedNode) broadcastPeers()
    })
  }

  return wss
}

/**
 * T01 / ADR-061: one page socket, one link to the room, frames relayed both
 * ways. The page's `hello` (its seat id and proof) goes to the room, so the room
 * seats it under the rules it already has; the room's `welcome` and every
 * broadcast come back untouched, so the page's apply path is the one it always
 * had.
 *
 * T02 / ADR-061: on the way back the node **keeps the room** - it reads the
 * frames that carry the room's facts (`roomState`, `state`, `chat`) into its
 * replica and forwards every frame, those included, unchanged. Reading them
 * takes nothing from the page: a page ignores what it does not know (§5).
 *
 * T03 / ADR-061, `spec.md` §4.4 rule 2: the node also does three things the page
 * cannot. It puts its own dial address on the `hello` it relays, so the room
 * knows where this node answers. It remembers that `hello`, because when the
 * link **closes** the room has moved and the same hello - the seat id and the
 * proof it holds - is what re-seats this window. And when the room moved to
 * **this** node it hands the page to its own room instead of closing it, so a
 * transfer neither reloads nor remounts the player. A link that dies with no
 * successor at all still closes the page's socket: that is a lost connection,
 * and M3's ladder re-dials it.
 *
 * Frames the page sends before the link is up are held, not dropped: the page
 * sends `hello` in its own `onopen`, which beats this link's handshake.
 */
function relayToRoom(
  page: PeerSocket,
  request: IncomingMessage,
  first: RelayTarget,
  log: (line: string) => void,
  replica: RoomReplica,
  node: NodeHooks,
): void {
  /** The one link that is current; an older one's events are its own business. */
  let link: WebSocket | null = null
  /** True while that link's handshake is done, so a page frame goes straight out. */
  let open = false
  /** The page's frames that arrived while no link was up, in order. */
  let held: string[] = []
  /** The page's own `hello`, with this node's address on it: what a re-dial re-sends. */
  let hello: string | null = null
  /** The app this node is dialling for the page: the room's host, and the code's owner. */
  let dialled: RelayTarget | null = null
  /** The page is gone, or the room moved here: neither is a failover any more. */
  let finished = false
  /** One re-dial per link death; a second failure is the page's own ladder's. */
  let failovers = 0
  /**
   * T246 / §14 row 2: the room's roster as this relay last carried it, and the
   * seat this relay has said is `suspect` (or `null` while the room is heard).
   * The rows are the room's own frame, never a second opinion: one `status` is
   * moved, and the room's own words go back the moment a frame arrives.
   */
  let roster: WireMember[] | null = null
  let suspectSeat: string | null = null
  /** When a frame last came off the link: §4.4's 10 s is measured from here. */
  let heardAt = Date.now()

  /**
   * T246: the room's own roster with one presence moved. `suspect` is §4.4's
   * first rung; `null` puts the room's own `status` back, which is how the badge
   * clears on the first frame after the silence without a reload and with no
   * line in the log.
   */
  const tellRoster = (seatId: string, status: 'suspect' | null): void => {
    if (roster === null) return
    const members = roster.map((member) =>
      member.id === seatId ? { ...member, status: status ?? member.status } : member,
    )
    page.send(JSON.stringify({ type: 'members', members } satisfies ServerFrame))
  }

  /**
   * T246 / §14 row 2: ten seconds without a frame from the app this relay dials
   * is a silent member, and the roster says so. The relay is the only thing that
   * can: the room's own sweep runs in the process that has gone quiet, and a
   * frozen app closes no socket for this window to see (ADR-016's 20 s move is
   * the mesh's, T247). One-second tick, so the badge lands within the second
   * after §4.4's 10 s and is cleared by the next frame off the link.
   */
  const silenceTimer = setInterval(() => {
    if (finished) {
      clearInterval(silenceTimer)
      return
    }
    if (link === null || !open || suspectSeat !== null) return
    if (Date.now() - heardAt < PRESENCE_SUSPECT_MS) return
    const seatId = replica.latest()?.room.authority.memberId ?? ''
    if (seatId === '' || roster === null) return
    if (!roster.some((member) => member.id === seatId)) return
    suspectSeat = seatId
    tellRoster(seatId, 'suspect')
    log(`[node] suspect seat=${seatId}`)
  }, 1000)
  silenceTimer.unref?.()

  const dial = (target: RelayTarget): void => {
    const opened = new WebSocket(`ws://${target.host}:${target.port}/`)
    link = opened
    dialled = target
    open = false
    suspectSeat = null
    heardAt = Date.now()
    opened.on('open', () => {
      if (opened !== link) return
      open = true
      heardAt = Date.now()
      for (const text of held.splice(0)) opened.send(text)
    })
    opened.on('message', (data: unknown) => {
      if (finished || opened !== link) return
      // A frame is JSON text in both directions (§5); anything else is not ours.
      const text = String(data)
      const frame = parseServerFrame(text)
      heardAt = Date.now()
      if (frame !== null) {
        replica.observe(frame)
        // T04 / ADR-061: the room's node list, and every node dials the rest of
        // it - the mesh is one list from the room's one writer, not a vote.
        if (frame.type === 'peers') node.peers(frame.members)
        // §4.4: the seat this node's window holds is the seat that may take the
        // room. The room answers every join with it, so this is where it is read.
        if (frame.type === 'welcome') {
          roster = frame.members
          node.seat(frame.selfId)
          // And the same frame is the one that says which seat and proof this
          // page is: its first `hello` had neither, and a transfer never closes
          // the page's socket for the page to send a second one (§4.4 rule 2).
          if (hello !== null) hello = helloWithSeat(hello, { id: frame.selfId, proof: frame.proof ?? null })
        }
        if (frame.type === 'members') roster = frame.members
      }
      // T246: the room has spoken, so a badge this relay put up is the room's
      // answer no longer. Its own newest `members` frame already carries the
      // cleared row; for any other frame the cached roster is sent again.
      const cleared = suspectSeat
      if (cleared !== null) {
        suspectSeat = null
        if (frame === null || (frame.type !== 'members' && frame.type !== 'welcome')) {
          tellRoster(cleared, null)
        }
      }
      page.send(text)
    })
    opened.on('close', () => {
      if (finished || opened !== link) return
      link = null
      open = false
      void failover(dialled)
    })
    opened.on('error', () => {
      // `close` follows, and that is where the page is told (or the failover runs).
    })
  }

  /**
   * §4.4 rules 1-2: the link to the authority closed with no goodbye. `node.lost`
   * settles and reads the successor off the replica; then this node either serves
   * the page itself or dials the node that took the room and re-sends the page's
   * hello - one hop, and the page's socket never moved.
   */
  const failover = async (dead: RelayTarget | null): Promise<void> => {
    if (finished) return
    if (failovers >= 1) {
      // The successor refused or never answered. The room is unreachable from
      // here, so the page is told the way it has always been told: its socket
      // closes and its own ladder decides what to do next (§14 row 1).
      finished = true
      clearInterval(silenceTimer)
      page.close()
      return
    }
    failovers += 1
    // T04: the address that just stopped answering is the dead app's node, and
    // §4.4 rule 1 must not read it as a candidate (the room's own node may be
    // listed under a seat, and `room.authority.memberId` is `''` until a move).
    const decision = await node.lost(dead === null ? null : `${dead.host}:${dead.port}`)
    if (finished) return
    if (decision.kind === 'serve') {
      finished = true
      // T246: this page is a seat of the room now, so the relay's roster is no
      // longer its source and the badge timer stops with it.
      clearInterval(silenceTimer)
      node.serve(page, request, hello)
      return
    }
    if (decision.kind === 'redial') {
      if (hello !== null) held = [hello, ...held]
      dial(decision.target)
      log(`[node] failover addr=${decision.target.host}:${decision.target.port}`)
      return
    }
    if (decision.kind === 'ended') {
      // T05 / §14, ADR-024: the owner's app is gone, so the room ended - the
      // same word the owner's own app sends when it leaves cleanly, and the page
      // takes the same route back to its first screen (§4.4, R39) with nothing
      // left to re-dial.
      finished = true
      clearInterval(silenceTimer)
      page.send(JSON.stringify({ type: 'roomOver', reason: 'owner_left' } satisfies ServerFrame))
      log('[node] over reason=owner_left')
      page.close()
      return
    }
    finished = true
    clearInterval(silenceTimer)
    page.close()
  }

  /**
   * T247 / §14 row 3, ADR-016: the app this page is relaying to has been silent
   * for the room's 20 s - a frozen app never closes this socket, so the mesh's
   * silence is the close. The relay treats it as one: the same settle, the same
   * successor, and this page handed to whoever took the room with its player
   * untouched. The socket is dropped first so no frame is answered from a room
   * that has moved.
   */
  const stopWatching = node.watchSilence((address) => {
    const target = dialled
    if (finished || target === null) return
    if (`${target.host}:${target.port}` !== address) return
    const current = link
    link = null
    open = false
    if (current !== null) current.terminate()
    void failover(target)
  })

  page.on('message', (data: unknown, isBinary: boolean) => {
    if (isBinary || finished) return
    let text = String(data)
    const frame = parseFrame(text)
    if (frame !== null && frame.type === 'hello') {
      // §4.4: the address this node answers on rides the hello it relays. The
      // page cannot name it - its own sidecar is 127.0.0.1, nobody else's door.
      text = helloWithNodeAddress(text, node.address())
      hello = text
      // T04 / ADR-044: the code on this hello is the **room's**, and a node link
      // is gated by it - this app's own room has a different one.
      if (typeof frame.code === 'string') node.roomCode(frame.code)
    }
    const current = link
    if (open && current !== null) current.send(text)
    else held.push(text)
  })
  page.on('close', () => {
    finished = true
    clearInterval(silenceTimer)
    stopWatching()
    const current = link
    link = null
    if (current === null) return
    if (open) current.close()
    else current.terminate()
  })

  dial(first)
  log(`[node] relay addr=${first.host}:${first.port}`)
}

/** Where a node's page goes when its link to the room closed (`relayToRoom()`). */
type LinkFailover =
  /** The successor is another node: dial it and re-send the page's hello (§4.4 rule 2). */
  | { kind: 'redial'; target: RelayTarget }
  /** The room moved to this node: the page becomes a seat here (rule 2, ADR-033). */
  | { kind: 'serve' }
  /**
   * T05 / §14, ADR-024: the app that died was the owner's, so the room is over.
   * The page is told in one sentence exactly as a room that ended always is -
   * there is nothing to transfer, and a re-dial would meet no room at all.
   */
  | { kind: 'ended' }
  /** Nothing to fail over to: the page's socket closes and its ladder takes it. */
  | { kind: 'none' }

/** What a relaying page socket may ask of the node it belongs to. */
interface NodeHooks {
  /** The address this node's listener answers on, or `null` before it knows. */
  address(): string | null
  /** The seat the room gave this node's page, read off the welcome the relay carried. */
  seat(memberId: string): void
  /** T04: the room's code, read off the page's own `hello` - what a node link presents. */
  roomCode(code: string): void
  /** T04: the room's node list, as the authority broadcast it (`mesh.adopt()`). */
  peers(members: readonly PeerNode[]): void
  /**
   * The link to the room closed: settle, then say where the page goes. The
   * address is the one that stopped answering (`null` when the link never
   * opened), so §4.4 rule 1 can tell the dead node from a candidate.
   */
  lost(deadAddress: string | null): Promise<LinkFailover>
  /** Seat this page in the room this node now serves, with the hello it already sent. */
  serve(socket: PeerSocket, request: IncomingMessage, hello: string | null): void
  /**
   * T247 / §14 row 3: a peer's node link has been silent for the room's 20 s.
   * The relay whose dialled app it is treats that as the close it never got; a
   * relay to anybody else does nothing. The return value stops the telling.
   */
  watchSilence(watcher: (address: string) => void): () => void
}

/**
 * T03 / `spec.md` §4.4: the address a node put on its own `hello`, in the one
 * `host:port` spelling the room stores and a survivor dials - or `null` when the
 * hello named none this room can use (a page that is no node, or a typo).
 */
function remoteAddressOf(frame: { address?: unknown }): string | null {
  const parsed = parseDialAddress(frame.address)
  return parsed === null ? null : `${parsed.host}:${parsed.port}`
}

/** A frame is dispatchable only if it is an object carrying a string `type`. */
function parseFrame(data: unknown): (ClientFrame & Record<string, unknown>) | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(String(data))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const type = (parsed as { type?: unknown }).type
  if (typeof type !== 'string') return null
  return parsed as ClientFrame & Record<string, unknown>
}

/**
 * T02 / ADR-061: the same read for the room's frames, on the relay's way back.
 * The node only needs the three that carry the room's facts (`roomState`,
 * `state`, `chat`); everything else it holds unchanged, and unreadable text is
 * still relayed - it is the page's to ignore, not the relay's to drop.
 */
function parseServerFrame(text: string): ServerFrame | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const type = (parsed as { type?: unknown }).type
  if (typeof type !== 'string') return null
  return parsed as ServerFrame
}


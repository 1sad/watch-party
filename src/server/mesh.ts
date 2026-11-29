/**
 * T04 / ADR-024, ADR-061: the mesh - every app holds a link to every other app.
 *
 * A node is not a room member and relays nothing (ADR-061): the links between
 * nodes carry the mesh's own upkeep - a link's `hello` (gated by the room code,
 * ADR-044, and naming the epoch its side believes in, T247), the room's own 5 s
 * ping (§6.1's beat), and the fact that the peer is up - and nothing else. The
 * one exception is the authority's own `authorityChanged` back to a node that
 * dialled in out of date: one hop from the room, never through a third node.
 *
 * §14's two rungs are here (T247): a peer silent for 10 s is `suspect` and its
 * link is dialled again; a peer silent for 20 s is a host that is gone, and the
 * node that dialled it is told so - a frozen app never closes its socket, so
 * this is the only place the room can learn it has been left behind.
 *
 * The other half of that rung is `tell()` (T247b): the app the room superseded is
 * no longer in the room's list, so it can only be told on a link the mesh keeps
 * for that one purpose - dialled by whichever side it must be, and dialled again
 * until it answers.
 *
 * The authority names the room's nodes in one `peers` frame (T04, `socket.ts`);
 * every node adopts that list: it dials the nodes it has no link to and drops
 * the links to the ones that left. Who dials whom is decided **once per pair**
 * from the two addresses, so a room of N apps holds exactly N(N-1)/2 links and
 * no pair ever holds two - see `dialsFrom()`.
 *
 * Everything pure is here rather than in `socket.ts` (`peersFrame()`,
 * `dialsFrom()`): the frame's shape and the dialling rule are decisions, and a
 * unit test drives them without a socket. The wire itself is `open`, injected so
 * a unit test can hold a peer that never answers.
 */

import { WebSocket } from 'ws'

import type { AuthorityChangedFrame, PeerNode, PeersFrame, ServerFrame } from '../shared/protocol.ts'
import { parseDialAddress } from './node.ts'

/**
 * §6.1's own beat, the one a page already sends: a node link pings every 5 s, so
 * a peer that dies without closing its socket is still noticed.
 */
export const PEER_PING_MS = 5_000

/**
 * §14's first presence rung, applied to a node link: a peer silent for 10 s is
 * `suspect`, so its link is dropped and dialled again. That alone moves nothing
 * in the room - it only says which nodes the mesh thinks are answering.
 */
export const PEER_SILENCE_MS = 10_000

/**
 * T247 / §14 row 3, ADR-016: **20 s** of silence is a host that is gone, not a
 * link that blipped. The room's authority moves on it exactly as it moves on a
 * close (§4.4), because a frozen app never closes its sockets - the mesh is the
 * only thing that can see it, and this is the rung that says so.
 *
 * The count is the peer's, not the link's: the 10 s rung drops and re-dials, so
 * a link-by-link timer would start again at every dial and a frozen host would
 * never be 20 s silent.
 */
export const PEER_DEAD_MS = 20_000

/** The room's node list as a `peers` frame: sorted, so two nodes hold the same list. */
export function peersFrame(nodes: ReadonlyMap<string, string>): PeersFrame {
  const members: PeerNode[] = [...nodes]
    .filter(([, address]) => parseDialAddress(address) !== null)
    .map(([id, address]) => ({ id, address }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
  return { type: 'peers', members }
}

/**
 * Which way a pair dials (T04): the node whose address sorts lower dials, and
 * the other one answers. One rule, the same on both sides, so a pair holds one
 * link and the mesh's count is N(N-1)/2 rather than N(N-1). A node with no
 * address yet dials nobody: its listener is not up, and the sweep asks again.
 */
export function dialsFrom(own: string | null, peer: string): boolean {
  if (own === null || own === peer) return false
  return own < peer
}

/** The part of a `ws` socket this module uses; the library's own types are not installed. */
export interface MeshSocket {
  send(data: string): void
  close(code?: number, reason?: string): void
  on(event: 'open' | 'close' | 'error', listener: () => void): void
  on(event: 'message', listener: (data: unknown) => void): void
}

/** A link a peer dialled in: `socket.ts` owns the socket and hands it the frames. */
export interface InboundLink {
  /** One frame arrived from the peer, as it came off the wire. */
  heard(data: unknown): void
  /** The socket closed; the peer is not up any more. */
  dropped(): void
}

export interface Mesh {
  /** The room's node list, as the authority last sent it: dial what is new, drop what left. */
  adopt(peers: readonly PeerNode[]): void
  /**
   * T247b / §14 row 3, ADR-016: an address the room no longer lists but must
   * still reach - the app this node superseded. The pair's dialling rule does
   * not apply to it (the pair may not hold a link at all any more), and the
   * address is dialled again until that app speaks, because the one thing it
   * needs to hear is this room's epoch. A refused dial says there is no app
   * there to tell, and the address is forgotten.
   */
  tell(address: string): void
  /** A peer dialled this node (`hello.node`): count it and speak to it here. */
  accept(address: string, reply: (frame: ServerFrame) => void): InboundLink
  /** How many peer links this node holds: one end of each of the room's links. */
  ends(): number
  /** The addresses of the peers that are up, sorted. */
  up(): string[]
  /**
   * Frames that reached this node over a peer link and were not the mesh's own
   * (`ping`, `pong`, `peers`). ADR-061 says no node relays another's frames, so
   * this is the count that must stay zero for the life of a room.
   */
  foreign(): number
  close(): void
}

export interface MeshOptions {
  /** The room's code, put on every node link's `hello` (ADR-044). */
  code: () => string
  /** This node's own `host:port`, or `null` before its listener is up. */
  address: () => string | null
  /** How an outbound link is opened; a unit test passes a fake, the app `ws`. */
  open?: (url: string) => MeshSocket
  now?: () => number
  log?: (line: string) => void
  pingMs?: number
  silenceMs?: number
  deadMs?: number
  /**
   * T247 / §14 row 3: a peer has been silent for the room's 20 s. The node that
   * dialled it decides what that costs - for the app that holds the room, the
   * room moves; for any other peer, nothing does.
   */
  dead?: (address: string) => void
  /**
   * ADR-016 rule 3 / T247: the epoch this node's own room believes in, put on
   * every node link's `hello` (`lastEpoch`, §5's field). A node that dials in
   * with an older one is the app the room left behind, and the authority tells
   * it so on the link it just opened.
   */
  epoch?: () => number
  /**
   * The authority on the far side of a node link says the room moved. A node
   * whose own epoch is older has been superseded and must stop serving the room
   * (ADR-016: a returning host never reclaims).
   */
  authority?: (change: AuthorityChangedFrame) => void
}

interface Link {
  address: string
  /** The socket, when this node dialled the peer; `null` for a link a peer dialled. */
  socket: MeshSocket | null
  /** Where a frame goes on a link a peer dialled: `socket.ts`'s own sender. */
  reply: ((frame: ServerFrame) => void) | null
  /** The handshake is done: only then is this link one of the node's ends. */
  open: boolean
  lastSeen: number
  lastPing: number
}

export function createMesh(options: MeshOptions): Mesh {
  const code = options.code
  const ownAddress = options.address
  const open = options.open ?? ((url: string) => new WebSocket(url) as unknown as MeshSocket)
  const now = options.now ?? Date.now
  const log = options.log ?? (() => {})
  const pingMs = options.pingMs ?? PEER_PING_MS
  const silenceMs = options.silenceMs ?? PEER_SILENCE_MS
  // §14 row 3's 20 s in the app; a test that shortens the link's rung shortens
  // this one with it, so the two rungs keep their order.
  const deadMs = options.deadMs ?? (options.silenceMs === undefined ? PEER_DEAD_MS : silenceMs * 2)
  const dead = options.dead
  const epoch = options.epoch ?? (() => 0)
  const authority = options.authority

  /** One link per peer address, whichever way the pair's rule dialled it. */
  const links = new Map<string, Link>()
  /**
   * When each peer was last heard, by address rather than by link: the 10 s rung
   * drops the link and the sweep dials it again, so a per-link clock would never
   * reach §14's 20 s for a host that is frozen rather than gone.
   */
  const lastHeard = new Map<string, number>()
  /** The peers this node has already reported dead once for this silence. */
  const reported = new Set<string>()
  /** The room's node list as the authority last sent it. */
  let wanted: PeerNode[] = []
  /**
   * T247b: the apps this node superseded and must still reach, by address. They
   * are not in the room's list any more (the room cannot dial them), so they are
   * kept here until they answer - the returned host learns the new epoch from
   * the hello on this link, or from the `authorityChanged` its own stale hello
   * earns.
   */
  const tells = new Set<string>()
  /**
   * T247b: when each telling was last tried. A suspended app can have the
   * connection refused while it is away (its own accept queue is where the
   * queued handshakes sit), so a refusal is not an answer - the address is tried
   * again, at the room's own **10 s** pace rather than on every sweep tick.
   */
  const toldAt = new Map<string, number>()
  let foreignFrames = 0
  let closed = false

  const forget = (link: Link): void => {
    link.open = false
    if (links.get(link.address) === link) links.delete(link.address)
  }

  /** The link's own way to answer: a pong, from either direction. */
  const replyOf = (link: Link): ((frame: ServerFrame) => void) | null => {
    if (link.reply !== null) return link.reply
    const socket = link.socket
    return socket === null ? null : (frame) => socket.send(JSON.stringify(frame))
  }

  /**
   * One frame off a peer link. Pings are answered with the room's own `pong`
   * (§6.1's shape, so a node link and a page's are one protocol); anything that
   * is not the mesh's own upkeep is counted as a frame that came through a third
   * node and must never happen (ADR-061).
   */
  const heard = (link: Link, data: unknown): void => {
    link.lastSeen = now()
    // A peer that speaks is a peer that is up: the 20 s clock starts again, and
    // a silence already reported is over.
    lastHeard.set(link.address, link.lastSeen)
    reported.delete(link.address)
    // T247b: the app this node was reaching has answered, so it has been told
    // (or has just told us, and gets the answer on this link).
    tells.delete(link.address)
    toldAt.delete(link.address)
    const frame = readFrame(data)
    if (frame === null) return
    if (frame.type === 'ping') {
      const t0 = frame.t0
      const reply = replyOf(link)
      if (typeof t0 !== 'number' || !Number.isFinite(t0) || reply === null) return
      const t1 = now()
      reply({ type: 'pong', t0, t1, t2: now() })
      return
    }
    if (frame.type === 'pong' || frame.type === 'peers' || frame.type === 'hello') return
    // T247: the authority on the far side of this link says the room moved, one
    // hop and not through a third node (ADR-061) - it is the answer to this
    // node's own stale `lastEpoch`, and the node that hears it must stop serving.
    if (frame.type === 'authorityChanged') {
      const change = readAuthorityChange(frame)
      if (change !== null) authority?.(change)
      return
    }
    foreignFrames += 1
    log(`[mesh] foreign type=${String(frame.type)} addr=${link.address}`)
  }

  const dial = (address: string): void => {
    const target = parseDialAddress(address)
    if (target === null) return
    const socket = open(`ws://${target.host}:${target.port}/`)
    const link: Link = { address, socket, reply: null, open: false, lastSeen: now(), lastPing: 0 }
    links.set(address, link)
    // A peer dialled but not yet heard from counts from the dial: one that never
    // answers is as silent as one that stopped (§14 row 3).
    if (!lastHeard.has(address)) lastHeard.set(address, link.lastSeen)
    socket.on('open', () => {
      if (links.get(address) !== link) return
      link.open = true
      link.lastSeen = now()
      const own = ownAddress()
      socket.send(
        JSON.stringify({
          type: 'hello',
          code: code(),
          node: true,
          ...(own === null ? {} : { address: own }),
          // T247 / ADR-016 rule 3: what this node's room believes. The authority
          // on the other end compares it and tells an old one that it is old.
          lastEpoch: epoch(),
        }),
      )
      log(`[mesh] link addr=${address}`)
    })
    socket.on('message', (data: unknown) => {
      if (links.get(address) !== link) return
      heard(link, data)
    })
    socket.on('close', () => forget(link))
    socket.on('error', () => {
      // `close` follows, and that is where the link is forgotten.
    })
  }

  /**
   * Dial this peer if the pair's rule makes this node the dialling side.
   *
   * `via` names the telling this call is making, if any (`tell()` itself, or the
   * sweep's retry loop): a telling is dialled whichever side the pair's rule
   * names, because the app the room left behind may hold the newer room and, if
   * the rule would have it dial us, it is frozen and cannot (T247b).
   */
  const ensure = (address: string, via: 'tell' | 'retry' | null = null): void => {
    const own = ownAddress()
    const link = links.get(address)
    // T247c: one ASCII line per telling, **before** it decides (AGENTS.md rule
    // 10). T247b's live run showed a promotion and then no dial at all, and
    // nothing in the log said which of these gates had closed.
    const why =
      own === null
        ? 'no-own'
        : address === own
          ? 'self'
          : link?.open === true
            ? 'linked'
            : link !== undefined
              ? 'pending'
              : via === null && !dialsFrom(own, address)
                ? 'not-mine'
                : 'dial'
    if (via !== null) {
      log(
        `[mesh] tell addr=${address} own=${own ?? 'none'} ` +
          `linked=${link === undefined ? 'no' : 'yes'} told=${tells.has(address) ? 'yes' : 'no'} ` +
          `via=${via} why=${why}`,
      )
    }
    if (why !== 'dial') return
    dial(address)
  }

  /**
   * The room's node list. A link is kept for a listed node and dropped for one
   * that left (a window gone for the evening, or a node the successor dropped
   * when it took the room); a node this one has not dialled yet is dialled now
   * if it is this side's turn.
   */
  const adopt = (peers: readonly PeerNode[]): void => {
    wanted = peers.filter((peer) => parseDialAddress(peer.address) !== null)
    const own = ownAddress()
    const keep = new Set(wanted.map((peer) => peer.address))
    for (const link of [...links.values()]) {
      if (link.address === own || keep.has(link.address)) continue
      forget(link)
      if (link.socket !== null) link.socket.close()
    }
    for (const address of [...lastHeard.keys()]) {
      if (keep.has(address)) continue
      lastHeard.delete(address)
      reported.delete(address)
    }
    // T247b: the room lists the app again, so it is a member with a link like
    // any other and the pair's own rule decides who dials.
    for (const address of [...tells]) {
      if (keep.has(address)) tells.delete(address)
      if (!tells.has(address)) toldAt.delete(address)
    }
    for (const peer of wanted) ensure(peer.address)
  }

  /**
   * The sweep is the mesh's whole upkeep, one timer for the node: a silent link
   * is a peer that is down, an open link gets §6.1's ping, and every node the
   * room lists but this one has no link to is dialled again (a peer that was not
   * serving yet when the list arrived, §4.4's patience).
   */
  const sweep = (): void => {
    if (closed) return
    const at = now()
    for (const link of [...links.values()]) {
      if (at - link.lastSeen > silenceMs) {
        forget(link)
        if (link.socket !== null) link.socket.close()
        log(`[mesh] silent addr=${link.address}`)
        continue
      }
      // Only the dialling side pings: the answer is the peer's own liveness.
      if (link.socket === null || !link.open || at - link.lastPing < pingMs) continue
      link.lastPing = at
      link.socket.send(JSON.stringify({ type: 'ping', t0: at }))
    }
    // §14 row 3 / ADR-016: 20 s of silence is a host that is gone. Reported once
    // per silence, and cleared the moment the peer speaks again (`heard()`), so
    // a peer that was merely frozen is re-linked by the sweep above and never
    // reported twice for one episode.
    for (const [address, heardAt] of [...lastHeard]) {
      if (at - heardAt <= deadMs || reported.has(address)) continue
      reported.add(address)
      log(`[mesh] gone addr=${address}`)
      dead?.(address)
    }
    for (const peer of wanted) ensure(peer.address)
    // T247b: and the apps this node superseded - whichever side the pair's rule
    // names, because the one that must hear the epoch may be the frozen one. A
    // dial that was refused is tried again (a suspended app can refuse while it
    // is away), at the room's 10 s pace so a port with nothing behind it is not
    // hammered.
    for (const address of [...tells]) {
      if (at - (toldAt.get(address) ?? 0) < silenceMs) continue
      toldAt.set(address, at)
      ensure(address, 'retry')
    }
  }

  const tickMs = Math.max(20, Math.min(1_000, Math.floor(pingMs / 5)))
  const timer = setInterval(sweep, tickMs)
  timer.unref?.()

  return {
    adopt,

    tell(address) {
      if (parseDialAddress(address) === null) return
      tells.add(address)
      toldAt.set(address, now())
      ensure(address, 'tell')
    },

    accept(address, reply) {
      const previous = links.get(address)
      if (previous !== undefined) {
        forget(previous)
        if (previous.socket !== null) previous.socket.close()
      }
      const link: Link = { address, socket: null, reply, open: true, lastSeen: now(), lastPing: 0 }
      links.set(address, link)
      lastHeard.set(address, link.lastSeen)
      reported.delete(address)
      return {
        heard: (data) => {
          if (links.get(address) === link) heard(link, data)
        },
        dropped: () => forget(link),
      }
    },

    ends: () => [...links.values()].filter((link) => link.open).length,

    up: () =>
      [...links.values()]
        .filter((link) => link.open)
        .map((link) => link.address)
        .sort(),

    foreign: () => foreignFrames,

    close() {
      closed = true
      clearInterval(timer)
      for (const link of links.values()) {
        if (link.socket !== null) link.socket.close()
      }
      links.clear()
      lastHeard.clear()
      reported.clear()
      tells.clear()
      toldAt.clear()
    },
  }
}

/** A frame is readable only if it is an object carrying a string `type` (§5's rule). */
function readFrame(data: unknown): (Record<string, unknown> & { type: string; t0?: unknown }) | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(String(data))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const type = (parsed as { type?: unknown }).type
  if (typeof type !== 'string') return null
  return parsed as Record<string, unknown> & { type: string; t0?: unknown }
}

/** T247: the one frame an authority sends a node that has come back out of date. */
function readAuthorityChange(frame: Record<string, unknown>): AuthorityChangedFrame | null {
  const epoch = frame.epoch
  const memberId = frame.memberId
  if (typeof epoch !== 'number' || !Number.isFinite(epoch)) return null
  if (typeof memberId !== 'string') return null
  return { type: 'authorityChanged', epoch, memberId, reason: 'link_closed' }
}

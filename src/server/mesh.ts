/**
 * T04 / ADR-024, ADR-061: the mesh - every app holds a link to every other app.
 *
 * A node is not a room member and relays nothing (ADR-061): the links between
 * nodes carry the mesh's own upkeep - a link's `hello` (gated by the room code,
 * ADR-044), the room's own 5 s ping (§6.1's beat), and the fact that the peer is
 * up - and nothing else. A page's frames go from its own node straight to the
 * room's authority and back, one hop, never through a third node.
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

import type { PeerNode, PeersFrame, ServerFrame } from '../shared/protocol.ts'
import { parseDialAddress } from './node.ts'

/**
 * §6.1's own beat, the one a page already sends: a node link pings every 5 s, so
 * a peer that dies without closing its socket is still noticed.
 */
export const PEER_PING_MS = 5_000

/**
 * §6.1's first presence rung, applied to a node link: a peer silent for 10 s is
 * down. It is not the room's authority rule (§4.4's transfer runs on a **close**
 * after its 300 ms settle); this only says which nodes the mesh thinks are up.
 */
export const PEER_SILENCE_MS = 10_000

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

  /** One link per peer address, whichever way the pair's rule dialled it. */
  const links = new Map<string, Link>()
  /** The room's node list as the authority last sent it. */
  let wanted: PeerNode[] = []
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
    foreignFrames += 1
    log(`[mesh] foreign type=${String(frame.type)} addr=${link.address}`)
  }

  const dial = (address: string): void => {
    const target = parseDialAddress(address)
    if (target === null) return
    const socket = open(`ws://${target.host}:${target.port}/`)
    const link: Link = { address, socket, reply: null, open: false, lastSeen: now(), lastPing: 0 }
    links.set(address, link)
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

  /** Dial this peer if the pair's rule makes this node the dialling side. */
  const ensure = (address: string): void => {
    const own = ownAddress()
    if (own === null || address === own) return
    if (links.has(address)) return
    if (!dialsFrom(own, address)) return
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
    for (const peer of wanted) ensure(peer.address)
  }

  const tickMs = Math.max(20, Math.min(1_000, Math.floor(pingMs / 5)))
  const timer = setInterval(sweep, tickMs)
  timer.unref?.()

  return {
    adopt,

    accept(address, reply) {
      const previous = links.get(address)
      if (previous !== undefined) {
        forget(previous)
        if (previous.socket !== null) previous.socket.close()
      }
      const link: Link = { address, socket: null, reply, open: true, lastSeen: now(), lastPing: 0 }
      links.set(address, link)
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

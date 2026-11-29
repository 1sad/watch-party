/**
 * T03 / ADR-061, `spec.md` §4.4: the successor, and the address that makes it
 * reachable.
 *
 * A node in website mode is an app: its sidecar relays its own window's frames
 * to the room's authority and keeps the room's replica (T01, T02). When that
 * link **closes** the room must move, and §4.4 rule 1 says who takes it with no
 * vote: the online member with the smallest `joinedAt`, tie by id - the same
 * answer on every replica. Until T04's mesh exists, a successor is only
 * reachable if the room knows where its node answers, so a node puts its own
 * `host:port` on the `hello` it relays and the authority keeps it in the replica
 * (`roomState.nodes`).
 *
 * Everything here is a pure decision - no sockets, no timers - so the choice and
 * the address shape are unit-testable without a room; `socket.ts` owns the
 * waiting (`NODE_SETTLE_MS`), the promotion and the wire.
 */

import type { NodeAddress, RoomStateFrame } from '../shared/protocol.ts'

/**
 * How long a node waits after its link to the authority closed before it acts
 * (`spec.md` §4.4's "after a 300 ms settle"). A close is a process death, not a
 * silence, so this is not a presence timeout: it is only long enough that one
 * dropped packet, or a socket the authority is still tearing down, cannot make
 * two nodes promote themselves.
 */
export const NODE_SETTLE_MS = 300

/** `host:port`, one colon, IPv4 or a DNS name - `relayTargetOf()`'s shape and an invite's. */
const NODE_HOST_PATTERN = /^[A-Za-z0-9.-]+$/

export interface DialAddress {
  host: string
  port: number
}

/**
 * A `host:port` a node or a page named, or `null` when it cannot be read. One
 * home for the shape: the page's `?node=` query and a `hello`'s `address` are
 * the same value on two doors.
 */
export function parseDialAddress(text: unknown): DialAddress | null {
  if (typeof text !== 'string' || text.length === 0) return null
  const parts = text.split(':')
  if (parts.length !== 2) return null
  const [host, portText] = parts as [string, string]
  if (!NODE_HOST_PATTERN.test(host)) return null
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

/** The room's node address for one seat, or `null` when that seat has no node. */
export function addressOf(state: RoomStateFrame, memberId: string): string | null {
  return state.nodes?.find((node) => node.memberId === memberId)?.address ?? null
}

/**
 * §4.4 rule 1 over a replica's roster: the online member with the smallest
 * `joinedAt`, tie by id. The replica's rows carry no presence state (they are
 * the authority's snapshot, not a heartbeat), so **online** here means what a
 * successor needs: a seat whose node the room can dial - `roomState.nodes` is
 * exactly the list of nodes that joined and said where they answer.
 *
 * `excludeMemberId` is the seat whose link just closed: it held the room and is
 * now dead, and no node may hand the room back to it (§4.4 rule 3, a returning
 * host never reclaims).
 *
 * `excludeAddress` is the address that link answered on (T04). A room whose
 * app holds it from the start has no authority seat to exclude
 * (`room.authority.memberId` is `''` until a transfer), and its own node is in
 * the list with the address that just died - so the address, which every
 * survivor measured for itself, is what says which entry is the dead one.
 */
export function successorOf(
  state: RoomStateFrame,
  excludeMemberId: string,
  excludeAddress: string | null = null,
): NodeAddress | null {
  const dead = excludeAddress === null ? null : parseDialAddress(excludeAddress)
  const deadAddress = dead === null ? null : `${dead.host}:${dead.port}`
  const candidates = state.seats
    .filter((seat) => seat.id !== excludeMemberId)
    .slice()
    .sort((left, right) => left.joinedAt - right.joinedAt || (left.id < right.id ? -1 : 1))
  for (const seat of candidates) {
    const address = addressOf(state, seat.id)
    if (address === null) continue
    const parsed = parseDialAddress(address)
    if (parsed === null) continue
    if (deadAddress !== null && `${parsed.host}:${parsed.port}` === deadAddress) continue
    return { memberId: seat.id, address }
  }
  return null
}

/**
 * T247 / `spec.md` §14 ("Old host returns"), ADR-016 rule 3: the epoch on a node
 * link is what keeps a host that was merely frozen from taking the room back.
 * Two readings, both by the number alone, so they are settled here rather than
 * inside the socket:
 *
 * - `peerEpochStale()` - a node dialled in claiming an older epoch than this
 *   room's. It is the app the room left behind and it is told who holds the room
 *   now; a claim it cannot read (no `lastEpoch`, §5's optional field, or a node
 *   that is not a room's) is not a stale one.
 * - `superseded()` - a received `authorityChanged` names an epoch beyond this
 *   node's, so this node's own room is the fork and it must stop serving it.
 */
export function peerEpochStale(mine: number, theirs: unknown): boolean {
  if (typeof theirs !== 'number' || !Number.isFinite(theirs)) return false
  return theirs < mine
}

/** The other half of the same rule: this node is the one that was left behind. */
export function superseded(mine: number, change: { epoch: number; memberId: string }): boolean {
  if (!Number.isFinite(change.epoch)) return false
  return change.epoch > mine
}

/**
 * T05 / `spec.md` §14, ADR-024: the app that just died was the **owner's**, so
 * this room ends rather than moving. File mode is the deliberate exception to
 * "the room outlives its owner": the owner's app holds the only copy of the
 * bytes, so a successor could serve a room whose film nobody can load.
 *
 * The room says which mode it is in by §4.2's rule - file mode sets `media` and
 * clears `page`. And the owner's app is told apart from a guest's by the
 * authority: a room that has never transferred (`authority.memberId` is `''`)
 * is held by the app that created it, which is the app whose own window is the
 * owner (`room.owner` is the seat joined from that app's loopback); after a
 * transfer the authority names a seat, and the owner's app is the one where
 * that seat is the owner. A guest app holding the room in a file room is not
 * the owner's: the owner still serves the bytes, so that death transfers as T03
 * does (`spec.md` §4.4).
 */
export function ownerAppDied(state: RoomStateFrame): boolean {
  if (state.room.media === null) return false
  const authority = state.room.authority.memberId
  return authority === '' || authority === state.room.owner
}

/**
 * The `hello` a node relays: the page's own frame, with this node's dial
 * address on it (`spec.md` §4.4's "a node's `hello` names the address its
 * listener answers on"). The page cannot know that address - it loaded its
 * sidecar on 127.0.0.1, which is nobody else's door - so the node adds it, and
 * a node with no address yet relays the frame untouched.
 *
 * Unreadable text is relayed as it came: the room's refusal is the page's, not
 * this function's (the relay never drops what it does not understand).
 */
export function helloWithNodeAddress(text: string, address: string | null): string {
  if (address === null || parseDialAddress(address) === null) return text
  return rewriteHello(text, { address })
}

/**
 * The same hello, stamped with the seat and the proof the room issued this page.
 *
 * A window's **first** hello carries neither: the id and the proof are the
 * room's answer (`welcome`), and the page keeps them for its own re-dials. A
 * transfer never closes the page's socket - that is the point of ADR-061's
 * topology - so the node is the one that has to hold them and re-send them when
 * it re-seats or re-dials the page. The proof is the page's own secret, which
 * this node already carried when it relayed the page's hello; it is never
 * written into the replica (that is `sha256` only, ADR-053 rule 1, ADR-061).
 */
export function helloWithSeat(text: string, seat: { id: string; proof: string | null }): string {
  return rewriteHello(text, {
    id: seat.id,
    ...(seat.proof === null ? {} : { proof: seat.proof }),
  })
}

/** One rewrite of a `hello`, and nothing else: any other frame comes back as it came. */
function rewriteHello(text: string, fields: Record<string, string>): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return text
  }
  if (typeof parsed !== 'object' || parsed === null) return text
  if ((parsed as { type?: unknown }).type !== 'hello') return text
  return JSON.stringify({ ...(parsed as Record<string, unknown>), ...fields })
}

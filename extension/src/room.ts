/**
 * The add-on's room client (T208).
 *
 * D1: the add-on is a fourth client of the room's existing protocol, not a
 * second implementation. It dials the sidecar's one listener -
 * `ws://<host>:<port>/`, no query string - and the room code rides in the
 * `hello` frame and nowhere else (`src/server/socket.ts` line 236, ADR-044).
 * The frames are the app's own (`src/shared/protocol.ts`), and the timing maths
 * is the app's own too (`estimateOffset`/`authorityNow` in
 * `src/shared/timing.ts`), never a copy - AGENTS.md's one-copy rule.
 *
 * D3: this module is the **background's** - the socket and the stored seat live
 * in the service worker, because the tab navigates and a page's own lifecycle
 * must not take the room away. Nothing here touches the DOM, so `node --test`
 * imports it directly (D2) and a fake socket stands in for the browser's.
 *
 * D6: identity is the add-on's own seat. The app's `wp_member` cookie is
 * per-origin, so the add-on cannot read it from a site's origin; instead a
 * `welcome` fills `{ id, proof, code, name, address }` in the add-on's own
 * storage and every later `hello` presents that id and proof, which is what
 * makes a reload the same person rather than a second one. A refused `hello`
 * fills nothing.
 *
 * T215 / D11: the seat is also the way back from a stopped worker. §10.2's rule
 * is "never hold state only in memory", so the seat carries the room's address -
 * the `http://<host>:<port>/join?c=<code>` invitation the app prints, not the
 * page being watched (that is 218's `room.page`) - written in the same storage
 * write as the rest. A worker that wakes with nothing but storage rebuilds its
 * dial instruction from it (`storedSeat` + `seatTarget`), through the app's own
 * parser, so there is never a second reading of an address in the add-on.
 *
 * T218 / §10.3: the room's page arrives in two frames - `welcome.room.page` on a
 * join, `pageCommitted` on a change - and both become the same `page` event.
 * What a tab should do about one is decided here (`pageTarget` + `tabFollow`),
 * where a unit test can hold it; the background is what moves the tab.
 *
 * The clock (nothing else in the phase owns it, and 209's `rtt` and 210's
 * `nudge` both need it): a `ping` every `PING_INTERVAL_MS`, the offset from the
 * app's estimator, and the offset kept beside the seat so a worker restart
 * starts from the last answer rather than from zero. The same beat is what
 * keeps the member present - the room forgets a member it has not heard from in
 * 20 s (`src/server/socket.ts:273-302`).
 */
import {
  ERROR_SENTENCES,
  ROOM_OVER_SENTENCE,
  type ChatMessage,
  type ClientFrame,
  type ErrorCode,
  type HelloFrame,
  type NudgeFrame,
  type Playback,
  type PongFrame,
  type ReportFrame,
  type ServerFrame,
  type StateFrame,
  type WelcomeFrame,
  type WireMember,
} from '../../src/shared/protocol.ts'
import {
  authorityNow as appAuthorityNow,
  emptyEstimate,
  estimateOffset,
  PING_INTERVAL_MS,
  sampleFrom,
  type OffsetEstimate,
} from '../../src/shared/timing.ts'
import { invitationAddress } from '../../src/ui/invite-address.ts'
import { readJoinLink, UNREACHABLE_ROOM, type JoinTarget } from '../../src/ui/join.ts'
// T05 / ADR-061: the refused-dial rule and its one sentence are the app's own,
// imported rather than copied - the add-on's panel and the browser page say the
// same thing because they read the same constant (AGENTS.md's one-copy rule).
import {
  APP_GONE_SENTENCE,
  dialFailure,
  reportedOnline,
} from '../../src/ui/reconnect.ts'
import { canonicalPage } from '../../src/shared/page.ts'
import { playbackOf } from './bridge.ts'

/** The two keys this add-on keeps in its own storage. One seat, one clock. */
export const SEAT_KEY = 'wpAddonSeat'
export const CLOCK_KEY = 'wpAddonClock'

/**
 * T257 / D3: the tab the room belongs to, and the site pattern whose grant made
 * it work. **Session** storage, beside the seat, and for one reason: the tab id
 * dies with the browser, and the room's address must not gain a second home
 * (§10.2, D3). The seat stays the address's only home, in `local`.
 */
export const JOINED_TAB_KEY = 'wpAddonJoinedTab'

/**
 * T257 / D2: the join the card was in the middle of - the room's invitation and
 * the tab it belongs to - written **before** the card asks the browser for the
 * site, because Chrome closes the card when its own prompt is answered. The
 * background completes the join from `chrome.permissions.onAdded`.
 */
export const PENDING_JOIN_KEY = 'wpAddonPendingJoin'

/** How long the one reconnect waits before dialling again. */
export const RECONNECT_DELAY_MS = 1000

/**
 * The seat: the four values the room issued, plus the address it was reached by
 * (T215). `proof` is `''` when the room issued none (an older room); a hello
 * then presents only the id, which is also what the app's page does when it has
 * no cookie yet. `address` is `''` only for a seat written by a build that did
 * not keep one - it is still a seat to present, but not one that can dial.
 */
export interface Seat {
  id: string
  proof: string
  code: string
  name: string | null
  /** The room's own invitation: `http://<host>:<port>/join?c=<code>` (D11). */
  address: string
}

/**
 * The add-on's own storage, in the two calls a test can stand in. Behind it is
 * `chrome.storage.local`; a page's storage is a page's, and a site that clears
 * its own must not take the add-on's seat with it.
 */
export interface AddonStore {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

/** A store for a session without `chrome.storage`: the seat lasts while it runs. */
export function memoryStore(): AddonStore {
  const data = new Map<string, unknown>()
  return {
    get: async (key: string): Promise<unknown> => data.get(key),
    set: async (key: string, value: unknown): Promise<void> => {
      data.set(key, value)
    },
    remove: async (key: string): Promise<void> => {
      data.delete(key)
    },
  }
}

/** The bits of one `chrome.storage` area this file uses. */
type ChromeStorageArea = {
  get(key: string): Promise<Record<string, unknown>>
  set(items: Record<string, unknown>): Promise<void>
  remove(key: string): Promise<void>
}

/**
 * The add-on's own storage, or null outside an extension (a unit test, or a
 * page that somehow ran this module). `chrome.storage.local` works from a
 * service worker and from a content script with the manifest's `storage`
 * permission; both are the add-on's, never the page's.
 */
export function chromeStore(): AddonStore | null {
  return areaStore('local')
}

/**
 * T257 / D3: `chrome.storage.session`, or null where a browser has none. It
 * holds the two facts that die with the browser - the joined tab and the pending
 * join - and nothing about the room, which stays in `local` (see `SEAT_KEY`).
 */
export function sessionStore(): AddonStore | null {
  return areaStore('session')
}

/** One storage area, as the three calls a test can stand in. */
function areaStore(area: 'local' | 'session'): AddonStore | null {
  const api = (globalThis as { chrome?: { storage?: Record<string, Partial<ChromeStorageArea>> } }).chrome
  const local = api?.storage?.[area]
  if (local === undefined) return null
  if (typeof local.get !== 'function' || typeof local.set !== 'function' || typeof local.remove !== 'function') {
    return null
  }
  const get = local.get.bind(local)
  const set = local.set.bind(local)
  const remove = local.remove.bind(local)
  return {
    get: async (key: string): Promise<unknown> => {
      const found = await get(key)
      return found?.[key]
    },
    set: async (key: string, value: unknown): Promise<void> => {
      await set({ [key]: value })
    },
    remove: async (key: string): Promise<void> => {
      await remove(key)
    },
  }
}

/**
 * The stored seat, whichever room it is for, or null. T215: this is what a
 * worker holding only storage reads, so it cannot be given a code to check
 * against - the seat is the only thing that remembers the room.
 */
export function storedSeat(stored: unknown): Seat | null {
  if (typeof stored !== 'object' || stored === null) return null
  const record = stored as Partial<Seat>
  if (typeof record.id !== 'string' || record.id.trim() === '') return null
  if (typeof record.code !== 'string' || record.code.trim() === '') return null
  return {
    id: record.id,
    proof: typeof record.proof === 'string' ? record.proof : '',
    code: record.code,
    name: typeof record.name === 'string' ? record.name : null,
    address: typeof record.address === 'string' ? record.address : '',
  }
}

/**
 * The stored seat for **this** room, or null. Storage is data from another day
 * - a hand-edited value, an older build's shape, a seat for another room - and
 * each of those reads as "no seat", so a stale proof is never presented to a
 * room that never issued it.
 */
export function parseSeat(stored: unknown, code: string): Seat | null {
  const seat = storedSeat(stored)
  if (seat === null || seat.code !== code) return null
  return seat
}

/**
 * T257 / D3: the tab the room belongs to, and the site pattern whose grant made
 * it reachable - the pair that lives in `chrome.storage.session` (§10.2, D3).
 * The tab id is a browser number, so this record dies with the browser; the
 * room's address stays in the seat, in `local`, and has no home here.
 */
export interface JoinedTab {
  tabId: number
  sitePattern: string
}

/** The stored joined tab, or null. Storage is data from another day: read it as one. */
export function joinedTabOf(stored: unknown): JoinedTab | null {
  if (typeof stored !== 'object' || stored === null) return null
  const record = stored as Partial<JoinedTab>
  if (typeof record.tabId !== 'number' || !Number.isInteger(record.tabId) || record.tabId < 0) return null
  if (typeof record.sitePattern !== 'string' || record.sitePattern.trim() === '') return null
  return { tabId: record.tabId, sitePattern: record.sitePattern }
}

/**
 * T257 / D2: the join the card had started - the room's invitation and the tab
 * it belongs to - written before the browser is asked for the site, so a card
 * the browser closes after its own prompt leaves nothing half-done.
 */
export interface PendingJoin {
  invitation: string
  tabId: number
}

/** The stored pending join, or null. */
export function pendingJoinOf(stored: unknown): PendingJoin | null {
  if (typeof stored !== 'object' || stored === null) return null
  const record = stored as Partial<PendingJoin>
  if (typeof record.invitation !== 'string' || record.invitation.trim() === '') return null
  if (typeof record.tabId !== 'number' || !Number.isInteger(record.tabId) || record.tabId < 0) return null
  return { invitation: record.invitation, tabId: record.tabId }
}

/**
 * The room's own plain invitation for this address - the app's one builder, not
 * a second template (`invitationAddress`, ADR-056) - so the window, the app's
 * page and the add-on's stored seat all name the room the same way.
 */
export function roomAddress(target: JoinTarget): string {
  return (
    invitationAddress({
      surface: 'app-guest',
      code: target.code,
      ownAddress: null,
      roomOrigin: `http://${target.host}:${target.port}`,
      pageOrigin: null,
    }) ?? ''
  )
}

/**
 * The dial instruction a stored seat implies, or null. T215: a woken worker has
 * no page and no live port to tell it where the room is, so the address in the
 * seat is read back through the app's own parser (`readJoinLink`) - and a seat
 * whose address names another room is not this seat's way home.
 */
export function seatTarget(seat: Seat): JoinTarget | null {
  if (seat.address.trim() === '') return null
  const reading = readJoinLink(seat.address)
  if (reading.kind !== 'target' || reading.target.code !== seat.code) return null
  return reading.target
}

/**
 * The seat a `welcome` fills. `selfId` is the room's answer for this
 * connection; `proof` is this connection's alone (ADR-053) and goes to nobody
 * else's screen or storage. `address` is the room this connection was reached
 * by (T215), kept in the same value so it is written by the same storage write.
 */
export function seatFromWelcome(
  welcome: WelcomeFrame,
  code: string,
  name: string | null,
  address: string,
): Seat | null {
  const id = typeof welcome.selfId === 'string' ? welcome.selfId.trim() : ''
  if (id === '') return null
  return { id, proof: typeof welcome.proof === 'string' ? welcome.proof : '', code, name, address }
}

/** The clock record, kept beside the seat: the last answer, and which room's. */
export interface ClockRecord {
  code: string
  offset: number
  rtt: number
}

/** The stored clock for this room, or null. A clock for another room is not ours. */
export function parseClock(stored: unknown, code: string): ClockRecord | null {
  if (typeof stored !== 'object' || stored === null) return null
  const record = stored as Partial<ClockRecord>
  if (record.code !== code) return null
  if (typeof record.offset !== 'number' || !Number.isFinite(record.offset)) return null
  const rtt = typeof record.rtt === 'number' && Number.isFinite(record.rtt) ? record.rtt : 0
  return { code, offset: record.offset, rtt }
}

/** The record to store after a `pong`. */
export function clockRecord(code: string, estimate: OffsetEstimate): ClockRecord {
  return { code, offset: estimate.offset, rtt: estimate.rtt }
}

/**
 * The estimator a stored clock implies: one sample's worth of memory, through
 * the app's own filter, so a restart resumes the same arithmetic rather than
 * inventing a second one.
 */
export function estimateFromClock(record: ClockRecord): OffsetEstimate {
  return estimateOffset({ offset: record.offset, rtt: record.rtt }, emptyEstimate())
}

/** What the room client tells its owner. The background turns these into a view. */
export type RoomEvent =
  | {
      type: 'seated'
      selfId: string
      code: string
      members: WireMember[]
      chat: ChatMessage[]
      /**
       * 220 / D13: `welcome.room.playback`, the room's own snapshot of where the
       * film is - the value the app's page applies as its first command, and the
       * one the add-on used to discard. `null` is a room with no film yet.
       */
      playback: Playback | null
    }
  | { type: 'members'; members: WireMember[] }
  | { type: 'chat'; message: ChatMessage }
  | { type: 'clock'; rtt: number }
  // 210: the room's own decision, and §6.3's one correction for this member.
  // Both are relayed to the page untouched - the background has no opinion
  // about a playhead, and the page's obeying half is where the DOM is (D3).
  | { type: 'state'; frame: StateFrame }
  | { type: 'nudge'; frame: NudgeFrame }
  // 233 / §6.5: the gate is open - the room is waiting for this window's player
  // to reach the seek's target. This client has no player, so the event is the
  // question, and the answer comes back as `ackReady()` once the page's own
  // elected element says it can play.
  | { type: 'gate' }
  // 218 / §10.3: the room's page, at the two moments it arrives. `welcome` is the
  // snapshot a join carries (`welcome.room.page`); `pageCommitted` is the change
  // after it, and the sidecar sends that one to every socket by name
  // (`src/server/socket.ts`, `commitPage`).
  | { type: 'page'; page: string; from: 'welcome' | 'pageCommitted' }
  | { type: 'refused'; code: ErrorCode; sentence: string }
  | { type: 'lost'; sentence: string }

/**
 * What the panel says when the room's page cannot be opened here (§10.3, T218):
 * an address the app refuses to canonicalise is not followed at all. It is the
 * add-on's own sentence - the room never said anything - and it carries no
 * address, because the panel is a page's and its words are the add-on's.
 */
export const UNFOLLOWABLE_PAGE =
  'The room moved to an address this add-on cannot open, so this tab stayed where it was.'

/**
 * §10.3 / T218: the room's own page as a tab target, or `null` when it cannot be
 * shared. The form is the app's (`canonicalPage`, `src/shared/page.ts`), imported
 * and never re-typed: ADR-052 keeps the query and the fragment exactly as
 * pasted, ADR-051 reduces a YouTube address to one id and one watch form, and an
 * add-on that wrote that rule again would be a second answer to "which page".
 */
export function pageTarget(page: unknown): string | null {
  if (typeof page !== 'string') return null
  return canonicalPage(page)
}

/**
 * §10.3 / T218: where to send the tab that is showing `here`, or `null` when the
 * tab must not move at all. Two facts stop a navigation, and both are the loop
 * this ticket has to avoid:
 *
 * - the tab is already there - compared in `canonicalPage`'s form and never as
 *   raw strings, so a host's case or a trailing `#` is the same page;
 * - this tab was already sent to that very page (`sent`) and its document has
 *   since moved on its own: a film site that writes `#t=30` into its address is
 *   the example (§10.3, ADR-052's cost). Sending it back is the loop - load,
 *   rewrite, load - and the app bounds the same flight with ADR-050's put-back
 *   count. The add-on's bound is one send per page, per tab.
 */
export function tabFollow(target: string, here: string | null, sent: string | null): string | null {
  const current = here === null ? null : canonicalPage(here)
  if (current !== null && current === target) return null
  if (sent !== null && sent === target) return null
  return target
}

/**
 * The browser's `WebSocket`, as much of it as this module uses. Narrow on
 * purpose: a unit test's fake is a real stand-in, not a subclass of anything.
 */
export interface SocketLike {
  send(data: string): void
  close(): void
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: unknown) => void) | null
  onerror: ((event: unknown) => void) | null
}

/** The timer calls the client needs, so a test can hold them still. */
export interface Timers {
  every(run: () => void, ms: number): unknown
  after(run: () => void, ms: number): unknown
  cancel(handle: unknown): void
}

/** The browser's timers. One `cancel` for both kinds: `clearTimeout` and `clearInterval` agree in practice. */
export const liveTimers: Timers = {
  every: (run: () => void, ms: number): unknown => setInterval(run, ms),
  after: (run: () => void, ms: number): unknown => setTimeout(run, ms),
  cancel: (handle: unknown): void => {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
    clearInterval(handle as ReturnType<typeof setInterval>)
  },
}

export interface RoomClientOptions {
  /** Where the friend's pasted address points: the app's parser's own answer. */
  target: JoinTarget
  /** The name the room shows for this member. */
  name?: string | null
  store: AddonStore
  onEvent?: (event: RoomEvent) => void
  now?: () => number
  /** Dialling is injected so a test needs no network: the default is the browser's. */
  open?: (url: string) => SocketLike
  timers?: Timers
  reconnectDelayMs?: number
}

/**
 * One room, one socket, one seat. `start()` reads the seat and the clock back
 * out of storage and dials; everything after that is frames.
 */
export class RoomClient {
  private readonly target: JoinTarget
  /** The room's own invitation, written with the seat (T215). */
  private readonly address: string
  private readonly name: string | null
  private readonly store: AddonStore
  private readonly emit: (event: RoomEvent) => void
  private readonly now: () => number
  private readonly open: (url: string) => SocketLike
  private readonly timers: Timers
  private readonly reconnectDelayMs: number

  private socket: SocketLike | null = null
  private seat: Seat | null = null
  private estimate: OffsetEstimate = emptyEstimate()
  private beat: unknown = null
  private retry: unknown = null
  /** The one reconnect this ticket allows; a `welcome` earns it back. */
  private reconnects = 1
  private reports = 0
  /**
   * §6.5's gate: a count that only ever climbs (so no two gates share a number)
   * and whether one is open right now. A `ready` frame opens one; a `state` - the
   * room moving the playhead, which includes the gate's own release - closes it.
   */
  private gate = 0
  private gateOpen = false
  /** The gate this window has already answered. One ack per gate (T233). */
  private ackedGate = 0
  private stopped = false

  constructor(options: RoomClientOptions) {
    this.target = options.target
    this.address = roomAddress(options.target)
    this.name = options.name ?? null
    this.store = options.store
    this.emit = options.onEvent ?? (() => {})
    this.now = options.now ?? (() => Date.now())
    this.open = options.open ?? ((url: string): SocketLike => new WebSocket(url) as unknown as SocketLike)
    this.timers = options.timers ?? liveTimers
    this.reconnectDelayMs = options.reconnectDelayMs ?? RECONNECT_DELAY_MS
  }

  /** The room this client is for. */
  get code(): string {
    return this.target.code
  }

  /** Whether the room has answered with a seat. */
  get seated(): boolean {
    return this.seat !== null
  }

  /** Millis to add to this clock: the authority's time minus ours. */
  get offset(): number {
    return this.estimate.offset
  }

  /** §6.1's `authorityNow()`: this instant, on the room's clock. */
  get authorityNow(): number {
    return appAuthorityNow(this.now(), this.estimate)
  }

  /** The clock's last answer, millis: what a `report` carries as its `rtt` (T209). */
  get rtt(): number {
    return this.estimate.rtt
  }

  /**
   * The estimate itself, not a second copy of it: 210's obeying half needs
   * `authorityNow()`'s input to read a `state`'s `updatedAt` and a `nudge`'s
   * `untilAuthorityMs`, and the background is where the one clock lives (D1, D3).
   */
  get clock(): OffsetEstimate {
    return this.estimate
  }

  /** Whether any `pong` has been accepted: a report before one carries no real round trip. */
  get answered(): boolean {
    return this.estimate.samples > 0
  }

  /** How many `report` frames this connection has sent. The clock's pings are not counted. */
  get reportsSent(): number {
    return this.reports
  }

  /** Read the seat and the clock back, then dial the room's one listener. */
  async start(): Promise<void> {
    this.stopped = false
    this.seat = parseSeat(await this.store.get(SEAT_KEY), this.target.code)
    const clock = parseClock(await this.store.get(CLOCK_KEY), this.target.code)
    this.estimate = clock === null ? emptyEstimate() : estimateFromClock(clock)
    if (this.stopped) return
    this.dial()
  }

  /** Say something. False when there is no room to say it to, or nothing to say. */
  sendChat(text: string): boolean {
    const trimmed = text.trim()
    if (trimmed === '' || this.seat === null) return false
    return this.send({ type: 'chat', text: trimmed })
  }

  /**
   * §5's `report`, already built by the page's sender (`extension/src/report.ts`)
   * and copied to its five numbers by the background. False when there is no
   * seat to report as, or no socket to report on - a report is never buffered
   * and replayed, because a stale position is worse than none.
   */
  sendReport(frame: ReportFrame): boolean {
    if (this.seat === null) return false
    if (!this.send(frame)) return false
    this.reports += 1
    return true
  }

  /**
   * §6.5 step 3: the page's elected player can play the gate's seek, so this
   * window answers the room (T233). One `readyAck` per gate however many times
   * the page offers its answer - a page polls while a film loads, and a second
   * ack would be the same answer said twice. False when no gate is open (or a
   * `state` has released it), when this gate was already answered, or when the
   * socket refuses the frame.
   */
  ackReady(): boolean {
    if (!this.gateOpen || this.ackedGate === this.gate) return false
    if (!this.send({ type: 'readyAck' })) return false
    this.ackedGate = this.gate
    return true
  }

  /** Leave: close the socket, clear the timers, and reconnect to nothing. */
  stop(): void {
    this.stopped = true
    // A gate belongs to the connection that asked it: nothing is open after this.
    this.gateOpen = false
    this.clearTimers()
    const socket = this.socket
    this.socket = null
    if (socket !== null) {
      try {
        socket.close()
      } catch {
        // Already gone: closing twice is not an error worth reporting.
      }
    }
  }

  private dial(): void {
    // A gate belongs to the connection that asked it: a fresh dial has none.
    this.gateOpen = false
    // T05 / ADR-061: the dial's own clock, and whether it ever got a connection -
    // a refusal is one round trip and a timeout is seconds, which is the whole
    // difference between "the app is gone" and "the link blinked".
    const dialledAt = this.now()
    let landed = false
    let socket: SocketLike
    try {
      socket = this.open(this.target.socketUrl)
    } catch {
      this.emit({ type: 'lost', sentence: UNREACHABLE_ROOM })
      return
    }
    this.socket = socket
    socket.onopen = () => {
      if (this.socket !== socket) return
      landed = true
      this.send(this.hello())
      // §6.1: one loop with two jobs - the clock sample and the presence beat.
      this.beat = this.timers.every(() => this.send({ type: 'ping', t0: this.now() }), PING_INTERVAL_MS)
    }
    socket.onmessage = (event) => {
      if (this.socket !== socket) return
      this.receive(event?.data)
    }
    // The close that follows is the signal; an error frame of the browser's own
    // is not the room's `error` frame and carries no sentence of ours.
    socket.onerror = () => {}
    socket.onclose = () => {
      if (this.socket !== socket) return
      this.dropped({ elapsedMs: this.now() - dialledAt, landed })
    }
  }

  /** §5's join: the code, the name, and the stored seat when there is one. */
  private hello(): HelloFrame {
    const frame: HelloFrame = { type: 'hello', code: this.target.code }
    if (this.name !== null && this.name !== '') frame.name = this.name
    if (this.seat !== null) {
      frame.id = this.seat.id
      if (this.seat.proof !== '') frame.proof = this.seat.proof
    }
    return frame
  }

  private receive(raw: unknown): void {
    let frame: ServerFrame
    try {
      frame = JSON.parse(String(raw)) as ServerFrame
    } catch {
      return
    }
    if (typeof frame !== 'object' || frame === null) return

    switch (frame.type) {
      case 'welcome': {
        // D6: the room's answer is the seat; nothing else fills it. T215: the
        // address it was reached by rides in the same value, so one write keeps
        // the seat and the way back to the room together.
        const seat = seatFromWelcome(frame, this.target.code, this.name, this.address)
        if (seat === null) return
        this.seat = seat
        this.reconnects = 1
        void this.rememberSeat(seat)
        this.emit({
          type: 'seated',
          selfId: seat.id,
          code: this.target.code,
          members: Array.isArray(frame.members) ? frame.members : [],
          chat: Array.isArray(frame.chatTail) ? frame.chatTail : [],
          // D13 / 220: the snapshot crosses with the seat, read through the
          // bridge's one reading of a playback (never trusted as JSON before).
          playback: playbackOf(frame.room?.playback),
        })
        // §10.3's first moment: the page the room is already on rides in the
        // snapshot a join carries (`welcome.room.page`), and a member that has
        // just arrived has to be able to reach it without waiting for a change.
        this.emitPage(frame.room?.page, 'welcome')
        return
      }
      case 'pageCommitted':
        // §10.3's second moment, ADR-032: the staged page is now the room's.
        // `by` and `at` are the authority's own and the add-on has no use for
        // them - a guest navigates its tab and nothing else (D1a).
        this.emitPage(frame.page, 'pageCommitted')
        return
      case 'members':
        this.emit({ type: 'members', members: Array.isArray(frame.members) ? frame.members : [] })
        return
      case 'chat':
        this.emit({ type: 'chat', message: frame })
        return
      case 'pong':
        this.takePong(frame)
        return
      case 'state':
        // §5's one state frame: the room's decision, for the page to obey (210).
        // T233: a `state` is also the gate's release - the room moving the
        // playhead ends the seek this window was waiting to answer - so a page
        // that offers its answer afterwards is offering it to nothing.
        this.gateOpen = false
        this.emit({ type: 'state', frame })
        return
      case 'nudge':
        // a->m, this member only: §6.3's rate and its authority bound.
        this.emit({ type: 'nudge', frame })
        return
      case 'ready':
        // §6.5 steps 2-3: the room is waiting for this window to reach the seek's
        // target. The answer belongs to the **player** (T233), and this module has
        // none - it has a socket and a clock (D3) - so it opens a gate and hands
        // the question to the background, which asks the page and comes back
        // through `ackReady()`. An add-on page that never answers lets the room's
        // own 8 s deadline release the gate, exactly as §6.5 says.
        this.gate += 1
        this.gateOpen = true
        this.emit({ type: 'gate' })
        return
      case 'error':
        this.refused(frame.code)
        return
      case 'warning':
        // §4.6's soft half: one sentence, already the app's own.
        this.emit({
          type: 'refused',
          code: frame.code,
          sentence: typeof frame.message === 'string' ? frame.message : ERROR_SENTENCES[frame.code],
        })
        return
      case 'roomOver':
        // §14: the room is over, so there is nothing to reconnect to and no
        // word of ours to add - the app's own sentence says it.
        this.stop()
        this.emit({ type: 'lost', sentence: ROOM_OVER_SENTENCE })
        return
      default:
        // §5: an unknown frame is ignored, so a newer room never breaks this one.
        return
    }
  }

  /**
   * §6.1's four instants: `t0` ours (echoed untouched), `t1`/`t2` the room's,
   * `t3` this instant. The estimate, the jump reset and the sign are the app's
   * own arithmetic.
   */
  private takePong(frame: PongFrame): void {
    const sample = sampleFrom(frame.t0, frame.t1, frame.t2, this.now())
    if (sample === null) return
    this.estimate = estimateOffset(sample, this.estimate)
    void this.store.set(CLOCK_KEY, clockRecord(this.target.code, this.estimate))
    // T209: the page's sender reads its `rtt` from here - one clock, in the
    // background (D3), never a second one in the page.
    this.emit({ type: 'clock', rtt: this.estimate.rtt })
  }

  /**
   * §10.3's page, when the frame really carries one. A room with no page (a file
   * room, or a website room nobody has moved yet) sends `null` and there is
   * nothing for a tab to follow - so no event, rather than an event saying
   * "nothing", which every listener would have to re-read.
   */
  private emitPage(page: unknown, from: 'welcome' | 'pageCommitted'): void {
    if (typeof page !== 'string' || page.trim() === '') return
    this.emit({ type: 'page', page, from })
  }

  /**
   * One sentence per code, from the app's own table - never a new sentence
   * written here. A refused `hello` is not a seat: nothing stays stored for this
   * room, and the client stops rather than knocking again. The seat goes before
   * the sentence is published (T215), so the page's `dataset.wpAddonRoom` - read
   * back from what is held - is already empty when the refusal is painted.
   */
  private refused(code: ErrorCode): void {
    if (code === 'bad_room') {
      this.stopped = true
      this.forgetSeat()
    }
    this.emit({ type: 'refused', code, sentence: ERROR_SENTENCES[code] })
    if (code === 'bad_room') this.stop()
  }

  private async rememberSeat(seat: Seat): Promise<void> {
    try {
      await this.store.set(SEAT_KEY, seat)
    } catch {
      // A seat that cannot be written is still a seat for this connection; the
      // next load simply arrives as a new member.
    }
  }

  private forgetSeat(): void {
    if (this.seat === null) return
    this.seat = null
    this.estimate = emptyEstimate()
    void this.store.remove(SEAT_KEY)
    void this.store.remove(CLOCK_KEY)
  }

  /**
   * The socket dropped. One reconnect, with backoff - the worker's own
   * lifetime is session 2's problem, and a room that stays unreachable has to
   * say so rather than dial forever.
   *
   * T05 / ADR-061: a dial that never got a connection and was **refused** is the
   * app being gone, not a blink. The add-on has no node, so it cannot follow the
   * room: it stops here with the app's own sentence and no timer behind it -
   * re-dialling would only be refused again. A **timed-out** dial keeps the
   * ladder going (R8, ticket 228), so a dropped link still rejoins.
   */
  private dropped(dial: { elapsedMs: number; landed: boolean }): void {
    this.socket = null
    this.clearTimers()
    if (this.stopped) return
    if (!dial.landed && dialFailure({ elapsedMs: dial.elapsedMs, online: reportedOnline() }) === 'refused') {
      this.stopped = true
      this.emit({ type: 'lost', sentence: APP_GONE_SENTENCE })
      return
    }
    if (this.reconnects > 0) {
      const attempt = this.reconnects
      this.reconnects -= 1
      const delay = this.reconnectDelayMs * 2 ** (attempt - 1)
      this.retry = this.timers.after(() => {
        this.retry = null
        if (!this.stopped) this.dial()
      }, delay)
      return
    }
    this.emit({ type: 'lost', sentence: UNREACHABLE_ROOM })
  }

  private send(frame: ClientFrame): boolean {
    if (this.socket === null) return false
    try {
      this.socket.send(JSON.stringify(frame))
      return true
    } catch {
      // A socket that is closing throws here; the close handler is the signal.
      return false
    }
  }

  private clearTimers(): void {
    if (this.beat !== null) {
      this.timers.cancel(this.beat)
      this.beat = null
    }
    if (this.retry !== null) {
      this.timers.cancel(this.retry)
      this.retry = null
    }
  }
}

/**
 * The add-on's background (T205, T208).
 *
 * D3: the background owns the room - the socket and the stored seat - because
 * the tab navigates and a page's own lifecycle must not take the room away. The
 * socket itself is `room.ts`; this file is the half that talks to pages and
 * keeps the one view they are painted from.
 *
 * The bridge is a long-lived `Port` per page (D3, `chrome.runtime.connect`),
 * carrying three verbs from the page - join, say something, report (T209) - and
 * the whole `RoomView` back on every change. A page that loads into a room
 * already joined is painted from that same view, which is what makes a reload
 * keep the room.
 *
 * The safety claim this ticket makes: the add-on dials only the address the
 * friend pasted (`isJoinTarget` refuses anything the parser would not build),
 * sends only `hello`, `ping`, `chat` and `report`, and stores the seat's four
 * values, the room's address and the clock's offset - nothing else leaves the
 * machine. A `report` is a measurement the sidecar cannot move the room with,
 * and the five numbers are copied out of the page's frame one by one
 * (`sanitiseReport`).
 *
 * T215 / D11: §10.2 says the worker is stopped after ~30 s of no events, so
 * this file may not hold the room only in memory. Two repairs:
 *
 *   - `restore()` rebuilds the room from storage alone when the worker wakes to a
 *     page (a port connects, a page loads) - the seat carries the address, and
 *     `seatTarget` is the dial instruction. That is what lets a reload, or 218's
 *     navigation, come back with nobody pressing anything.
 *   - A Join no longer depends on the long-lived port: it arrives as
 *     `runtime.sendMessage`, which starts a stopped worker, and the answer is
 *     sent back to the panel, so a press either works or says why not. The port
 *     still carries views and reports; the page reopens it when it needs it.
 *
 * T218 / §10.3: this is also the half that moves a tab. The room's page arrives
 * as a `page` event (`room.ts`); whether this tab must go there is the app's
 * canonical form plus one guard against sending it twice (`tabFollow`), and the
 * navigation itself is one `chrome.tabs.update` - the manifest's `<all_urls>`
 * host permission covers it, so the permission list stays at two (§10.5).
 */
import {
  chromeStore,
  memoryStore,
  pageTarget,
  RoomClient,
  SEAT_KEY,
  seatTarget,
  storedSeat,
  tabFollow,
  UNFOLLOWABLE_PAGE,
  type AddonStore,
  type RoomEvent,
} from './room.ts'
import {
  emptyView,
  gateMessage,
  isJoinTarget,
  panelHomeMessage,
  pinMessage,
  reportsMessage,
  roomFrameMessage,
  snapshotMessage,
  ROOM_PORT,
  VIEW_CHAT_MAX,
  viewMessage,
  type RoomRequest,
  type RoomView,
  type RoomViewMessage,
} from './bridge.ts'
import { panelHomeOf } from './panel.ts'
import { sanitiseReport } from './report.ts'
import type { ChatMessage, Playback, WireMember } from '../../src/shared/protocol.ts'
import { emptyEstimate, type OffsetEstimate } from '../../src/shared/timing.ts'
import { UNREADABLE_LINK, type JoinTarget } from '../../src/ui/join.ts'

/** The bits of a `chrome.runtime.Port` this file uses. */
interface PortLike {
  name: string
  postMessage(message: unknown): void
  onMessage: { addListener(listener: (message: unknown) => void): void }
  onDisconnect: { addListener(listener: () => void): void }
  /**
   * T218: the tab the port was opened from. A content script's port carries one,
   * and its id is what `chrome.tabs.update` needs - the add-on never asks the
   * browser which tab is active, because the tab it is in is the tab it moves.
   */
  sender?: { tab?: { id?: number } }
}

/** The bits of `chrome.tabs` this file uses (T218). */
export interface TabsLike {
  get(tabId: number): Promise<{ url?: string } | undefined>
  update(tabId: number, properties: { url: string }): Promise<unknown>
}

/** The bits of `chrome.runtime` this file uses. */
interface RuntimeLike {
  onConnect: { addListener(listener: (port: PortLike) => void): void }
  /** T215: the wake path a Join takes when no port is open. */
  onMessage: {
    addListener(
      listener: (message: unknown, from: unknown, answer: (reply: unknown) => void) => boolean | void,
    ): void
  }
}

const runtime = (globalThis as { chrome?: { runtime?: RuntimeLike } }).chrome?.runtime ?? null

/** The one room this background holds, and the one view its pages are painted from. */
let client: RoomClient | null = null
let view: RoomView = emptyView()
const ports = new Set<PortLike>()

/**
 * 220 / D13: the room's playback as this background last knew it - the snapshot
 * a `welcome` carries, then every `state` after it. It is held so a page that
 * connects **after** the welcome (218's navigation, a player frame that loads
 * late) is still told where the room is: a friend who joins mid-film is aligned
 * once, from here, rather than walked in by §6.3's ladder. `null` is a room with
 * no film yet, and nothing is applied then.
 */
let roomPlayback: Playback | null = null

/** The add-on's own storage; a session without it keeps the seat while it runs. */
let store: AddonStore | null = null

/**
 * The one document that draws the panel (T223, ADR-059), by its content script's
 * `DOCUMENT_TOKEN`; `null` is the top document, which is D4's default.
 *
 * The top document and the player's cross-origin frame cannot talk to each other
 * (D3), so this worker is where their two claims meet. Measured 2026-11-28: a
 * frame the page around it fullscreens sees **no** fullscreen element of its own
 * (`document.fullscreenElement` is null in it), because the element is the top
 * document's `<iframe>`. So the route is the top document's: it names the frame
 * by address, and the frame's own claim supplies its token. A frame that
 * fullscreens its own document is the other route, and reports it directly.
 *
 * By address means by **origin and path** (T223b): a player that rewrites its own
 * URL changes only the query, and the `<iframe>` keeps the address the site first
 * gave it, so comparing whole addresses left the home unset on a first load.
 */
let panelHome: string | null = null

/**
 * The session's pin (T224c, ADR-059): whether the panel stays on screen instead
 * of stepping back. One value for the page, not one per document - the top
 * document and the fullscreen frame cannot talk to each other (D3), so a pin
 * pressed in either has to be carried here for the other to obey. It is the same
 * place and the same shape as `panelHome`, and like it, in memory only: a reload
 * is a fresh session ("for the session", ADR-059), so nothing is stored.
 *
 * T221b3: that has one visible consequence the ticket accepts - a worker that
 * went to sleep comes back with `false`, so a pinned panel steps back after a
 * sleep. Storing it is the one thing 221b3 forbids (215's seat is the only
 * stored state), and §10.2 is why the value cannot be assumed to survive. What
 * does survive is the press: a pin pressed after the wake crosses to whichever
 * document draws the panel, exactly as it did before the sleep.
 */
let panelPinned = false

/** One document's own word on where it is (T223): the token, and the address it claimed. */
export interface DocumentClaim {
  token: string
  href: string
}

/** Every document's last claim, by the port it arrived on: its token and address. */
const claims = new Map<PortLike, DocumentClaim>()

/** The document that owns a fullscreen element painting children, if one does. */
let ownerToken: string | null = null

/** The address of the frame the top document says holds the fullscreen element. */
let frameHome: string | null = null

/**
 * The part of an address a page's own URL rewrite leaves alone: its origin and
 * its path (T223b). `null` when the address will not parse, or is empty.
 *
 * The query and the fragment are dropped on purpose. A player that rewrites its
 * own URL rewrites those (`?t=0&autoplay=1`, the episode's own `lang`), and the
 * top document's `<iframe>` still carries the address the site first gave it -
 * so on a first load the two addresses differed and no document was named the
 * panel's home (221 session 3, read 3). The origin and the path are what say
 * *which* document this is; the rest is the same document saying it again.
 */
export function frameAddressKey(href: string): string | null {
  if (href === '') return null
  try {
    const url = new URL(href)
    return `${url.protocol}//${url.host}${url.pathname}`
  } catch {
    return null
  }
}

/**
 * The document at an address, once one has claimed it (T223b).
 *
 * The exact address wins. Failing that, a claim whose origin and path are the
 * same is that document with its query rewritten - and only when it is the one
 * claimant on that path: two documents on one path differ only by their queries,
 * which is exactly what this ignores, so a tie names nobody and the panel stays
 * in the top document rather than moving to a guess.
 */
export function frameTokenAt(frameHref: string, documents: Iterable<DocumentClaim>): string | null {
  const all: DocumentClaim[] = []
  for (const claim of documents) if (claim.href !== '') all.push(claim)
  for (const claim of all) if (claim.href === frameHref) return claim.token
  const key = frameAddressKey(frameHref)
  if (key === null) return null
  const samePath = all.filter((claim) => frameAddressKey(claim.href) === key)
  return samePath.length === 1 ? samePath[0].token : null
}

/** The token of the document at an address, in this worker's claims. */
function tokenAt(href: string): string | null {
  return frameTokenAt(href, claims.values())
}

/**
 * Work out which document draws the panel and tell every page if it changed
 * (T223). The decision itself is `panelHomeOf` in `panel.ts`; this half only
 * keeps the two facts it is made of and the href -> token lookup the top
 * document cannot do for itself.
 */
function settlePanelHome(): void {
  const home = panelHomeOf({
    owner: ownerToken,
    frame: frameHome,
    frameToken: frameHome === null ? null : tokenAt(frameHome),
  })
  if (home === panelHome) return
  panelHome = home
  publishPanelHome()
}

/** Tell every page of every frame which document draws the panel (T223). */
function publishPanelHome(): void {
  sendToPorts(panelHomeMessage(panelHome))
}

/** Tell every page of every frame whether the panel is pinned (T224c). */
function publishPin(): void {
  sendToPorts(pinMessage(panelPinned))
}

/**
 * The pin the whole page obeys (T224c), for the test that says it is one value
 * and for nothing else: the documents learn it from `PIN_KIND`, not from here.
 */
export function panelPin(): boolean {
  return panelPinned
}

function addonStore(): AddonStore {
  if (store === null) store = chromeStore() ?? memoryStore()
  return store
}

/**
 * §10.3 / T218: `chrome.tabs`, or null outside an extension (a unit test, a plain
 * page). Neither call here needs the `tabs` permission: reading a tab's `url` and
 * sending it somewhere are covered by the manifest's `<all_urls>` host
 * permission, and `tabs` stays off the list the manifest test asserts (§10.5).
 */
export function tabsApi(): TabsLike | null {
  const api = (globalThis as { chrome?: { tabs?: Partial<TabsLike> } }).chrome?.tabs
  if (api === undefined) return null
  if (typeof api.get !== 'function' || typeof api.update !== 'function') return null
  return { get: api.get.bind(api), update: api.update.bind(api) }
}

/**
 * The tabs this add-on is in, one entry per port: the id the port came from. The
 * port's tab, never a tab the add-on picked - §10.3 says the add-on takes over
 * the tab it runs in.
 */
const tabs = new Map<PortLike, number>()

/**
 * The page this add-on last sent each tab to, canonical (T218). It is not a cache
 * - it is the loop's off switch: a tab that was sent to a page and whose site
 * then rewrote its own address (`#t=30`) must not be sent back to it.
 */
const sentTo = new Map<number, string>()

/** The tab ids current ports are open in, once each. */
function openTabs(): Set<number> {
  return new Set(tabs.values())
}

/**
 * One tab's address as the browser reports it, or null when it cannot be read -
 * a tab that closed, or an address the extension has no host permission for.
 */
async function tabAddress(api: TabsLike, tabId: number): Promise<string | null> {
  try {
    const tab = await api.get(tabId)
    return typeof tab?.url === 'string' && tab.url.trim() !== '' ? tab.url : null
  } catch {
    return null
  }
}

/**
 * §10.3 / T218: send every tab this add-on is in to the room's page, and only the
 * ones that are not already there. `tabFollow` makes each decision, so the loop
 * guard is one rule in one place rather than a condition in a callback; `sent`
 * is the per-tab record of what each tab was last told, carried in by the caller
 * so a test can hold it.
 */
export async function followTabs(
  page: string,
  tabIds: Iterable<number>,
  api: TabsLike | null,
  sent: Map<number, string>,
): Promise<void> {
  if (api === null) return
  const target = pageTarget(page)
  if (target === null) return
  for (const tabId of tabIds) {
    const url = tabFollow(target, await tabAddress(api, tabId), sent.get(tabId) ?? null)
    if (url === null) continue
    try {
      await api.update(tabId, { url })
      // Recorded only once the browser took it: a refused navigation is still to
      // do, and a tab that went away with the update in flight has no next time.
      sent.set(tabId, target)
    } catch {
      // The tab closed under us: nothing to follow, and nothing to report.
    }
  }
}

/**
 * One message as the panel's list shows it. A system line names no one - it is
 * one sentence about the room - so its `who` is empty and the sentence is the
 * whole line, exactly as the app's own log reads.
 */
export function viewForChat(message: ChatMessage): RoomViewMessage {
  return { who: message.kind === 'user' ? message.name : '', text: message.text }
}

/** Paint every page that is listening. One value, so no page can disagree. */
function publish(): void {
  sendToPorts(viewMessage(view))
}

/**
 * T209's second value: how many report frames went on the wire, and the clock's
 * last answer. The top document writes the first into
 * `dataset.wpAddonSent` (a read, not an argument) and the elected frame's
 * sender takes the second as its `rtt`.
 */
function publishReports(): void {
  sendToPorts(reportsMessage(client?.reportsSent ?? 0, client !== null && client.answered ? client.rtt : null))
}

function sendToPorts(message: unknown): void {
  for (const port of ports) {
    try {
      port.postMessage(message)
    } catch {
      // A page that went away mid-write: its own disconnect listener removes it.
      ports.delete(port)
    }
  }
}

/**
 * How many people the room shows as here: the same reading the app's own chat
 * heading shows (`present` in `src/ui/App.svelte` filters `offline`), so the
 * panel's number and the app's cannot disagree about the evening.
 */
export function presentCount(members: WireMember[]): number {
  return members.filter((member) => member.status !== 'offline').length
}

/** Fold one room event into the view and send it out. */
export function applyRoomEvent(event: RoomEvent): void {
  switch (event.type) {
    case 'seated':
      view = {
        joined: true,
        code: event.code,
        memberCount: presentCount(event.members),
        messages: event.chat.map(viewForChat).slice(-VIEW_CHAT_MAX),
        sentence: null,
      }
      // 220 / D13: the snapshot a join carries, handed to every page - including
      // the frame holding the film, which is the only one that acts on it.
      roomPlayback = event.playback
      sendToPorts(snapshotMessage(roomPlayback, clockEstimate()))
      break
    case 'members':
      view = { ...view, memberCount: presentCount(event.members) }
      break
    case 'chat':
      view = { ...view, messages: [...view.messages, viewForChat(event.message)].slice(-VIEW_CHAT_MAX) }
      break
    case 'clock':
      // Not a change to the view: the page's sender needs the round trip, and
      // nothing the panel shows depends on it.
      publishReports()
      return
    case 'gate':
      // 233 / §6.5: the room is waiting for this member's player to reach the
      // seek's target, and the answer has to come from the player - which this
      // worker has none of (D1a, D3). So the gate is asked of every page, and the
      // one frame holding the elected element answers with `gateReady`. A page
      // that cannot read a player answers nothing, and §6.5's 8 s deadline
      // releases the room rather than an ack nobody's film stands behind.
      sendToPorts(gateMessage())
      return
    case 'state':
    case 'nudge':
      // 210: the room's decision goes to the pages untouched, with the clock
      // estimate it must be read against. Every frame of every page hears it and
      // only the one holding the elected film acts (`content.ts`), so the relay
      // needs no idea which frame that is.
      //
      // 220: a `state` is also the room's newest word on where the film is, so
      // the snapshot kept for a page that has not connected yet stays fresh - a
      // page that loads after this one is told where the room is **now**, not
      // where it was at the join.
      if (event.type === 'state') roomPlayback = event.frame.playback
      sendToPorts(roomFrameMessage(event.frame, clockEstimate()))
      return
    case 'page':
      // §10.3 / T218: the room's page - the snapshot a join carries, and the
      // `pageCommitted` after it. A guest does one thing with it (D1a): its tab
      // goes there, unless it is already there. An address the app cannot
      // canonicalise is not followed at all, and the panel says so rather than
      // leaving a tab somewhere the room never chose.
      if (pageTarget(event.page) === null) {
        view = { ...view, sentence: UNFOLLOWABLE_PAGE }
        break
      }
      void followTabs(event.page, openTabs(), tabsApi(), sentTo)
      return
    case 'refused':
      // A bad_room is not a member: nothing is seated, and the panel keeps the
      // app's own sentence beside the join box it came from.
      view = event.code === 'bad_room'
        ? { ...view, joined: false, memberCount: 0, sentence: event.sentence }
        : { ...view, sentence: event.sentence }
      if (event.code === 'bad_room') roomPlayback = null
      break
    case 'lost':
      view = { ...view, joined: false, memberCount: 0, sentence: event.sentence }
      // Nothing to align a page to in a room that is over (220).
      roomPlayback = null
      break
  }
  publish()
}

/**
 * The clock a position from the room is read against (D1, D3): the background's
 * own estimate, never a second one in the page. Before the first `pong` it is an
 * empty estimate, whose offset is zero - the same value the frames have always
 * carried in that moment.
 */
function clockEstimate(): OffsetEstimate {
  return client?.clock ?? emptyEstimate()
}

/** Join a room, replacing whatever this background held before. */
export function joinRoom(target: JoinTarget, name: string): void {
  client?.stop()
  client = new RoomClient({
    target,
    name: name.trim() === '' ? null : name.trim(),
    store: addonStore(),
    onEvent: applyRoomEvent,
  })
  view = { ...emptyView(), code: target.code }
  // A new room's snapshot is a new room's: the old film's position is not news.
  roomPlayback = null
  publish()
  publishReports()
  void client.start()
}

/**
 * The room this add-on was last in, rebuilt from storage alone (T215). A woken
 * worker has no page, no port and no client - the seat is the whole memory. The
 * address is read back through the app's own parser (`seatTarget`), so nothing
 * here re-types what an address means. Null when there is no seat to dial.
 */
export async function storedRoom(
  store: AddonStore,
): Promise<{ target: JoinTarget; name: string | null; code: string } | null> {
  const seat = storedSeat(await store.get(SEAT_KEY))
  if (seat === null) return null
  const target = seatTarget(seat)
  if (target === null) return null
  return { target, name: seat.name, code: seat.code }
}

/** One restore at a time: a page loads with several frames, and each connects. */
let restoring: Promise<void> | null = null

/**
 * Rebuild the room from storage when the worker wakes with nothing in memory
 * (§10.2's "never hold state only in memory"). The view is painted from the
 * seat before the room answers, so a page that woke the worker shows the room it
 * is in rather than an empty join box - and the member count fills in with the
 * `welcome`.
 */
export async function restoreRoom(): Promise<void> {
  if (client !== null) return
  if (restoring !== null) return restoring
  restoring = (async (): Promise<void> => {
    try {
      const parked = await storedRoom(addonStore())
      if (parked === null || client !== null) return
      const restored = new RoomClient({
        target: parked.target,
        name: parked.name,
        store: addonStore(),
        onEvent: applyRoomEvent,
      })
      client = restored
      view = { joined: true, code: parked.code, memberCount: 0, messages: [], sentence: null }
      publish()
      publishReports()
      await restored.start()
      // A Join landed while this was dialling: the person's room wins.
      if (client !== restored) restored.stop()
    } finally {
      restoring = null
    }
  })()
  return restoring
}

/** What a Join answers: whether the worker took it, and why not when it did not. */
export interface RoomAnswer {
  ok: boolean
  sentence?: string
}

/**
 * What a page may ask for, and the answer when the ask was a Join. Anything
 * else is ignored, like an unknown frame.
 *
 * `from` is the port the request arrived on, when it came that way: T223's
 * fullscreen claim needs it, because the token alone does not say which page has
 * gone away.
 */
export function handleRequest(message: unknown, from: PortLike | null = null): RoomAnswer | null {
  if (typeof message !== 'object' || message === null) return null
  const request = message as RoomRequest
  if (request.type === 'join') {
    if (!isJoinTarget(request.target)) return { ok: false, sentence: UNREADABLE_LINK }
    const name = typeof request.name === 'string' ? request.name : ''
    joinRoom(request.target, name)
    return { ok: true }
  }
  if (request.type === 'fullscreen' && typeof request.token === 'string') {
    // T223 / ADR-059: one document draws the panel. Two facts settle it, and
    // each clears the other: a document that owns a fullscreen element which
    // paints children, or a top document whose fullscreen element is a frame it
    // names by address.
    const href = typeof request.href === 'string' ? request.href : ''
    if (from !== null) claims.set(from, { token: request.token, href })
    const frame = typeof request.frame === 'string' && request.frame !== '' ? request.frame : null
    if (request.owns === true) {
      ownerToken = request.token
      frameHome = null
    } else if (frame !== null) {
      ownerToken = null
      frameHome = frame
    } else {
      if (ownerToken === request.token) ownerToken = null
      // The top document is the only one that ever named a frame, so its word
      // that no frame is fullscreen any more is the word that clears it.
      if (request.top === true) frameHome = null
    }
    settlePanelHome()
    return null
  }
  if (request.type === 'pin' && typeof request.pinned === 'boolean') {
    // T224c / ADR-059: the pin is the session's, not one document's - whichever
    // panel renders obeys this one value. Only a change is published, so a
    // document that pressed the same button twice costs nothing.
    if (request.pinned !== panelPinned) {
      panelPinned = request.pinned
      publishPin()
    }
    return null
  }
  if (request.type === 'chat' && typeof request.text === 'string') client?.sendChat(request.text)
  if (request.type === 'gateReady') {
    // 233 / §6.5 step 3: a page's elected player can play the gate's seek. The
    // client keeps the one-ack-per-gate rule (`ackReady`), so a page that offers
    // the same answer on several beats sends the room nothing extra.
    client?.ackReady()
    return null
  }
  if (request.type === 'report') {
    // The five numbers and nothing else: a page cannot reach the room through
    // this path with anything but a measurement (T209's Safety line).
    const frame = sanitiseReport(request.frame)
    if (frame === null) return null
    if (client?.sendReport(frame) === true) publishReports()
  }
  return null
}

// Registered at the top level so a woken service worker answers a connecting
// page in the same tick: the port itself is what starts a stopped worker
// (§10.2), and `restoreRoom` then builds the room from storage (T215).
runtime?.onConnect.addListener((port: PortLike) => {
  if (port.name !== ROOM_PORT) return
  ports.add(port)
  // T218: the tab this page is in, so the room's page has somewhere to go.
  const tabId = port.sender?.tab?.id
  if (typeof tabId === 'number') tabs.set(port, tabId)
  port.onDisconnect.addListener(() => {
    ports.delete(port)
    tabs.delete(port)
    // T223: the document that held the fullscreen element went away - a
    // navigation, or a tab closing - so the panel goes back to the top document
    // rather than staying with a document that no longer exists.
    const gone = claims.get(port)
    claims.delete(port)
    if (gone !== undefined) {
      if (ownerToken === gone.token) ownerToken = null
      if (frameHome !== null && tokenAt(frameHome) === null) frameHome = null
      settlePanelHome()
    }
  })
  // The answer a port request carries is not sent anywhere: the panel is painted
  // from the view, which one shape serves for every change.
  port.onMessage.addListener((message: unknown) => {
    handleRequest(message, port)
  })
  try {
    port.postMessage(viewMessage(view))
    port.postMessage(reportsMessage(client?.reportsSent ?? 0, client !== null && client.answered ? client.rtt : null))
    // T223: a frame that connects into a page that is already fullscreen is told
    // which document draws the panel, exactly as a newly woken worker tells it.
    port.postMessage(panelHomeMessage(panelHome))
    // T224c: and whether the panel is pinned - a frame that becomes the panel's
    // home after the press (or after a worker woke up) gets the session's pin on
    // the way in, so it does not have to guess.
    port.postMessage(pinMessage(panelPinned))
    // 220: a page that connects into a room this worker already holds gets the
    // room's playback with it. 218's navigation is the case that needs it: the
    // new document was not there for the `welcome`, so without this it would sit
    // at the start and be walked in by the ladder.
    port.postMessage(snapshotMessage(roomPlayback, clockEstimate()))
  } catch {
    ports.delete(port)
  }
  // A page that just loaded is a page that was not in a room yet, as far as this
  // worker remembers: rebuild it, and paint the room before the room answers.
  void restoreRoom()
})

// T215: the Join path that does not depend on a live port. `sendMessage` starts
// a stopped worker, and the panel is told whether the worker took the press -
// a press that can do nothing must not look like one that worked (D11).
runtime?.onMessage.addListener((message: unknown, _from: unknown, answer: (reply: unknown) => void) => {
  const reply = handleRequest(message)
  if (reply === null) return false
  answer(reply)
  return false
})

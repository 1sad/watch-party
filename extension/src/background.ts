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
  CLOCK_KEY,
  JOINED_TAB_KEY,
  joinedTabOf,
  memoryStore,
  pageTarget,
  PENDING_JOIN_KEY,
  pendingJoinOf,
  roomAddress,
  RoomClient,
  SEAT_KEY,
  seatTarget,
  sessionStore,
  storedSeat,
  tabFollow,
  UNFOLLOWABLE_PAGE,
  type AddonStore,
  type JoinedTab,
  type RoomEvent,
} from './room.ts'
import {
  emptyView,
  gateMessage,
  isJoinTarget,
  isTabRequest,
  pageSite,
  panelHomeMessage,
  pinMessage,
  reportsMessage,
  roomFrameMessage,
  snapshotMessage,
  ROOM_PORT,
  VIEW_CHAT_MAX,
  viewMessage,
  type RoomPage,
  type RoomRequest,
  type RoomView,
  type RoomViewMessage,
} from './bridge.ts'
import {
  dropSite,
  hasSite,
  permissionsApi,
  sitePattern,
  type PermissionsLike,
  type SiteFamily,
} from './permission.ts'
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

/** The bits of `chrome.tabs` this file uses (T218, T265). */
export interface TabsLike {
  get(tabId: number): Promise<{ url?: string; title?: string; status?: string } | undefined>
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

/**
 * T257 / §10.3: the room's page as this background last knew it, in the app's
 * canonical form. It is kept beside the playback for the same reason: a tab that
 * becomes the room's **after** the page was announced (a Join waiting on the
 * browser's own prompt) still has to be sent there (`completeJoin`).
 */
let roomPage: string | null = null

/**
 * T265: the browser's own title for the room's page, when it would tell the
 * add-on one - which it does only for a tab the add-on holds that site's grant
 * for. It is never the card's guess: a title the browser did not give is null,
 * and the card falls back to the address and the site's name.
 */
let roomPageTitle: string | null = null

/**
 * T265: the room's page as the one view carries it, for the card's
 * "Watch on &lt;site&gt;" row. `null` is a room with no page (a file room) and a
 * worker that woke with none.
 */
function roomPageView(): RoomPage | null {
  return roomPage === null ? null : { url: roomPage, title: roomPageTitle }
}

/**
 * T270 / ADR-065 (amended): how long a Join's **short read** waits for the room to
 * name the page it is watching.
 *
 * The page crosses with the room's own `welcome` (`room.ts` emits it as a `page`
 * event), so this is one round trip of the address the person just joined - the
 * deadline is for a room that is slow to answer, not a second dial and not a stay.
 * A read that runs out is not a failed Join: the press asks for the invitation's
 * origin alone and the film site arrives as `Watch on <site>` (D2).
 */
export const ROOM_PAGE_READ_MS = 1200

/**
 * The page a Join's short read found, written **beside the pending join** (T270).
 *
 * The record is beside it rather than inside it because `room.ts` owns the pending
 * record's shape and its reader keeps the two fields it knows - and because the two
 * are written at different moments: the pending join before the card asks, this one
 * when the room answers. It has to outlive the card for the pending join's own
 * reason (Chrome closes the card at its prompt): `permissions.onAdded` then finishes
 * a join that must switch the add-on on for **both** origins in one go.
 *
 * It lives in `chrome.storage.session` for D3's reason - it dies with the browser,
 * like the tab id beside it - and it is a page's address, never the room's: the seat
 * stays the room's one home (§10.2).
 */
export const PENDING_FILM_KEY = 'wpAddonJoinFilm'

/** The stored film page of a pending join, or null. Storage is data: read it as one. */
export function pendingFilmOf(stored: unknown): { tabId: number; url: string } | null {
  if (typeof stored !== 'object' || stored === null) return null
  const record = stored as { tabId?: unknown; url?: unknown }
  if (typeof record.tabId !== 'number' || !Number.isInteger(record.tabId) || record.tabId < 0) return null
  if (typeof record.url !== 'string' || record.url.trim() === '') return null
  return { tabId: record.tabId, url: record.url }
}

/**
 * T274 / T275: the origins a pending join has been granted and that have not yet
 * been spent by the join, in the order they arrived.
 *
 * A browser may report the one prompt's origins in more than one event - the
 * invitation's origin and the film site's, one per origin - and an origin the
 * browser already held may be reported by no event at all. The join itself stands as
 * soon as the invitation's origin is granted (completeJoin, T275); the origins
 * that have arrived are kept here so a later event can be matched to the site the
 * press asked for and remembered for Leave, and so a Leave before the join
 * completes can release what the browser gave. It lives in session storage for
 * the pending join's own reason: the worker may have slept between the events,
 * and the record has to outlive it.
 */
export const PENDING_GRANTS_KEY = 'wpAddonJoinGrants'

/** The origins a pending join has been granted so far. Storage is data: read it as one. */
function grantedOriginsOf(stored: unknown): string[] {
  if (!Array.isArray(stored)) return []
  const origins: string[] = []
  for (const one of stored) {
    if (typeof one !== 'string') continue
    const origin = one.trim()
    if (origin === '' || origins.includes(origin)) continue
    origins.push(origin)
  }
  return origins
}

/**
 * T270: the room's page as of now, waiting up to `ms` for a room that is still
 * answering. `null` is a room watching nothing, or one that did not answer in time
 * - both ask for the invitation's origin alone.
 */
async function roomPageWithin(ms: number): Promise<string | null> {
  if (roomPage !== null) return roomPage
  const step = 40
  for (let waited = 0; waited < ms; waited += step) {
    await new Promise((resolve) => setTimeout(resolve, step))
    if (roomPage !== null) return roomPage
  }
  return null
}

/**
 * The view every page is painted from, so a unit test can read what the card is
 * told without a port (T265). Nothing else reads it: a page hears the view.
 */
export function roomView(): RoomView {
  return view
}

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

/** T274: the one `chrome.tabs` event this file listens to - a tab that finished loading. */
interface TabsEventsLike {
  onUpdated?: { addListener(listener: (tabId: number, change: { status?: string }) => void): void }
}

/** `chrome.tabs.onUpdated`, or null outside an extension. No `tabs` permission is needed for `status`. */
function tabsEvents(): TabsEventsLike | null {
  const api = (globalThis as { chrome?: { tabs?: TabsEventsLike } }).chrome?.tabs
  return api !== undefined && api.onUpdated !== undefined ? api : null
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

/**
 * T257 / D3: the tab the room belongs to, as this worker remembers it. It is a
 * cache, never the truth - `chrome.storage.session` holds the record, and every
 * verb and every wake reads it back (`refreshJoinedTab`) - and the room's `page`
 * event reads it back again before it moves anything (`followRoomPage`). `null`
 * means the record names no tab: the room then follows nothing (T261), because a
 * tab that merely holds a port is not a tab anyone joined.
 */
let joinedTabId: number | null = null

/**
 * The tabs the room's page may move: the joined tab and no other (T257, "the
 * room belongs to one tab"; T261, "the boundary is the stored tab, everywhere").
 *
 * It used to fall back to every tab holding a port, which made the room's page
 * follow an old site's leftover tab, and a woken worker's memory was never read
 * back - so a tab the person never joined could be navigated. With no joined
 * record there is nothing to follow, and `followRoomPage` refreshes the record
 * from storage before every decision, so this can never be a stale answer.
 */
function tabsToFollow(): Set<number> {
  return joinedTabId === null ? new Set<number>() : new Set([joinedTabId])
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
 * Send the room's page where it belongs, with the **stored** joined tab as the
 * only thing that says where (T261, D3). This is the one path a `page` event and
 * a just-completed join both take, and it reads the joined tab from
 * `chrome.storage.session` first: a woken worker has no memory of it, and a
 * worker whose memory is the join of an hour ago must not move a tab the record
 * no longer names. With no joined record, nothing is followed at all.
 */
export async function followRoomPage(
  page: string,
  deps: TabDeps = tabDeps(),
  api: TabsLike | null = tabsApi(),
  sent: Map<number, string> = sentTo,
): Promise<void> {
  await refreshJoinedTab(deps)
  await followTabs(page, tabsToFollow(), api, sent)
}

/**
 * T265 / D2: take one tab to the room's page **now**, because a person pressed
 * for it. `followTabs` is the room's own quiet loop and swallows a tab that went
 * away (nothing is waiting on it); this one answers a press, so a tab the browser
 * cannot find is one sentence back to the card.
 *
 * The same two facts stop a navigation (`tabFollow`): the tab is already there,
 * or this tab was already sent to that very page. Returns the sentence to show,
 * or null when the tab is on the room's page.
 */
async function moveTabTo(
  page: string,
  tabId: number,
  api: TabsLike | null,
  sent: Map<number, string>,
): Promise<string | null> {
  if (api === null) return TAB_GONE
  let here: string | null = null
  try {
    const tab = await api.get(tabId)
    here = typeof tab?.url === 'string' && tab.url.trim() !== '' ? tab.url : null
  } catch {
    return TAB_GONE
  }
  const url = tabFollow(page, here, sent.get(tabId) ?? null)
  if (url === null) return null
  try {
    await api.update(tabId, { url })
    sent.set(tabId, page)
  } catch {
    return TAB_GONE
  }
  return null
}

/**
 * T265: the browser's own title for the room's page, painted when the joined tab
 * is really on it. A browser hides a tab's address and its title until the add-on
 * holds that site's grant (T259's report) - which is why the card cannot read one
 * itself - so this is best effort: the card always has the address and the site's
 * name, and a title is what it shows when there is one to show.
 */
export async function fillPageTitle(page: string, api: TabsLike | null = tabsApi()): Promise<void> {
  const tabId = joinedTabId
  if (api === null || tabId === null) return
  let tab: { url?: string; title?: string } | undefined
  try {
    tab = await api.get(tabId)
  } catch {
    return
  }
  if (tab === undefined) return
  const at = typeof tab.url === 'string' ? pageTarget(tab.url) : null
  if (at === null || at !== pageTarget(page)) return
  const title = typeof tab.title === 'string' && tab.title.trim() !== '' ? tab.title.trim() : null
  if (roomPage === page && roomPageTitle === title) return
  roomPage = page
  roomPageTitle = title
  view = { ...view, page: roomPageView() }
  publish()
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
        // T265: the page is the same room's page until a `page` event says
        // otherwise, and the card's row is drawn from it.
        page: roomPageView(),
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
      // T257: kept, because the room's own tab may only become known after this
      // page was announced - a Join still waiting on the browser's prompt.
      // T261: which tab follows is read from storage at the moment of following,
      // never from this worker's memory: a woken worker and an old site's tab
      // are exactly what the fallback used to get wrong.
      roomPage = event.page
      // T265: a new page is a new title, and the card is told the page it is on
      // before this tab has had a chance to load it - so the view is published
      // below, like every other change.
      roomPageTitle = null
      view = { ...view, page: roomPageView() }
      void followRoomPage(event.page).then(() => fillPageTitle(event.page))
      break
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
  // A new room's snapshot is a new room's: the old film's position is not news,
  // and neither is the page the last room was watching (T257).
  roomPlayback = null
  roomPage = null
  roomPageTitle = null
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
      view = { joined: true, code: parked.code, memberCount: 0, messages: [], page: roomPageView(), sentence: null }
      publish()
      publishReports()
      await restored.start()
      // A Join landed while this was dialling: the person's room wins.
      if (client !== restored) restored.stop()
      // T261 / D3: the wake ends by reading the joined tab back from storage, so
      // the room's next `page` event has an answer that is the record's and not a
      // sleeping worker's guess. A worker woken with no joined tab follows
      // nothing at all.
      await refreshJoinedTab(tabDeps())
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
  /**
   * T257: `isJoinedTab`'s answer - whether the tab that asked is the room's own.
   * Absent on every other verb, so a card can tell "no" from "not asked".
   */
  joined?: boolean
  /**
   * T270: `roomPage`'s answer - the page the room is watching now, or null for a
   * room watching nothing and for a read that ran out of time. Absent on every
   * other verb, for the reason `joined` is.
   */
  page?: RoomPage | null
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
  // T257: `join`, `isJoinedTab` and `leave` read and write storage, so they
  // answer later - `handleTabRequest` is their one handler and the listeners at
  // the bottom of this file sort a message before either runs.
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

/* -------------------------------------------------------------------------- *
 * T257 / D2-D3: the room belongs to one tab, and the background knows which.
 *
 * Two records, in the one storage area each belongs in (§10.2):
 *
 *   chrome.storage.local     the seat (T215) - the room's address, and the only
 *                            home it has
 *   chrome.storage.session   { tabId, sitePattern }, the sites this join granted
 *                            (T266) and the pending join
 *
 * Nothing here holds either in memory, so a worker woken by any verb - a report,
 * a chat line, a `leave` - rebuilds both from storage and answers as one that
 * never slept. The grant itself is not storage: it is the browser's, it outlives
 * the worker, and only `leave` or the person's own settings take it away.
 * -------------------------------------------------------------------------- */

/** The one dynamic content script this add-on registers (T257): one id, so a re-join replaces it. */
export const CONTENT_SCRIPT_ID = 'wpAddonRoomSite'

/** The file that registration injects, as `npm run addon` writes it beside the background. */
export const CONTENT_SCRIPT_FILE = 'content.js'

/** The browser would not switch the add-on on for that site (T257: said in words, never swallowed). */
export const SCRIPT_NOT_REGISTERED =
  'That site was granted, but the add-on could not switch itself on for it. Press Join again.'

/**
 * T261: the site is on, but the tab that was already showing it did not take the
 * one injection this join makes - so the room is joined and no panel is drawn
 * until the page is loaded again. Said in words, because the alternative is a
 * join that looks like it worked and shows nothing.
 */
export const SCRIPT_NOT_INJECTED =
  'The room is joined, but this tab would not take the add-on\'s panel; reload the page to see the room.'

/** A verb that names no tab at all - the card could not read its own tab's id. */
export const NO_TAB_SENTENCE = 'The add-on could not tell which tab this card belongs to.'

/**
 * T262: Leave ended the room, but the tab record that carried the site's pattern
 * was already gone (a browser restart, or a registration that failed), so the
 * add-on cannot name the grant to ask the browser for. Said in words: the room
 * is over and the access may not be.
 */
export const LEAVE_GRANT_UNNAMED =
  'The room has ended, but the add-on could not tell which site to release; check its own settings.'

/**
 * T265: a `switchSite` for a tab the stored record does not name. Leave's rule
 * (D3): nothing about the room comes back to another tab - but the card asked a
 * question, so it gets one sentence rather than silence.
 */
export const NOT_ROOMS_TAB = 'That tab is not the one the room belongs to.'

/**
 * T265: the tab a person pressed for was closed, or the browser will not let the
 * add-on move it. The registration and the record stand; the tab does not.
 */
export const TAB_GONE = 'The add-on could not find that tab; it may have been closed.'

/** One dynamic script, as `chrome.scripting.registerContentScripts` takes it (T257). */
export interface DynamicScript {
  id: string
  matches: string[]
  js: string[]
  runAt: 'document_start'
  allFrames: boolean
  persistAcrossSessions: boolean
}

/**
 * One injection, as `chrome.scripting.executeScript` takes it (T261): the tab the
 * join belongs to, every frame it has, and the one file the registration names
 * (`CONTENT_SCRIPT_FILE`) - never a second copy of the content script.
 */
export interface Injection {
  target: { tabId: number; allFrames: boolean }
  files: string[]
}

/** The bits of `chrome.scripting` this file uses (T257's registration, T261's one injection). */
export interface ScriptingLike {
  registerContentScripts(scripts: DynamicScript[]): Promise<void> | void
  unregisterContentScripts(filter?: { ids?: string[] }): Promise<void> | void
  executeScript?(injection: Injection): Promise<unknown> | void
}

/** `chrome.permissions.onAdded`'s argument: what a person just granted (D2). */
export interface GrantedEvent {
  origins?: string[]
  permissions?: string[]
}

/** `chrome.permissions`'s one event, kept apart from the three asks `permission.ts` wraps. */
interface PermissionsEventsLike {
  onAdded?: { addListener(listener: (granted: GrantedEvent) => void): void }
}

/** The browser's dynamic-script API, or null outside one (a unit test, a plain page). */
export function scriptingApi(): ScriptingLike | null {
  const api = (globalThis as { chrome?: { scripting?: Partial<ScriptingLike> } }).chrome?.scripting
  if (api === undefined) return null
  if (typeof api.registerContentScripts !== 'function') return null
  if (typeof api.unregisterContentScripts !== 'function') return null
  return api as ScriptingLike
}

/** `chrome.permissions.onAdded`, or null where there is no `chrome.permissions`. */
function permissionsEvents(): PermissionsEventsLike | null {
  const api = (globalThis as { chrome?: { permissions?: PermissionsEventsLike } }).chrome?.permissions
  return api !== undefined && api.onAdded !== undefined ? api : null
}

/**
 * Which browser's match-pattern grammar a grant is asked for in (D2). Firefox
 * drops the port (bug 1362809), so the same site is two strings; the extension's
 * own URL says which family this build is running in, because the manifest is
 * the only difference between the two bundles (T255).
 */
export function browserFamily(): SiteFamily {
  const getURL = (globalThis as { chrome?: { runtime?: { getURL?: (path: string) => string } } }).chrome?.runtime
    ?.getURL
  if (typeof getURL !== 'function') return 'chrome'
  try {
    return getURL('').startsWith('moz-extension:') ? 'firefox' : 'chrome'
  } catch {
    return 'chrome'
  }
}

/**
 * Everything the tab verbs read, injected so a unit test needs no browser and a
 * woken worker needs no memory: the two storage areas, the two APIs, and which
 * browser's grammar this is.
 */
export interface TabDeps {
  /** The seat's one home (T215): the room's address is read from here, in every verb. */
  local: AddonStore
  /** The joined tab and the pending join (§10.2, D3): the two facts that die with the browser. */
  session: AddonStore
  scripting: ScriptingLike | null
  permissions: PermissionsLike | null
  family: SiteFamily
}

/** The real deps: the browser's storage, APIs and grammar. */
export function tabDeps(): TabDeps {
  return {
    local: addonStore(),
    session: sessionStore() ?? memoryStore(),
    scripting: scriptingApi(),
    permissions: permissionsApi(),
    family: browserFamily(),
  }
}

/** What the tab verbs do to the room itself, so a test can hold the socket still. */
export interface RoomControl {
  /** Join the room: the socket, its seat and its view (T215). */
  join(target: JoinTarget, name: string): void
  /** End the room here: the socket stops, and the seat goes with it - a woken worker then finds nothing to dial. */
  leave(local: AddonStore): void
}

/** The real room control: this file's own client, and the seat's one home. */
export function roomControl(): RoomControl {
  return {
    join: (target: JoinTarget, name: string): void => joinRoom(target, name),
    leave: (local: AddonStore): void => endRoom(local),
  }
}

/**
 * T257 / R62: Leave. The room stops, the seat and clock go from the one area
 * they live in (so a woken worker has no address to dial), the view is empty,
 * and the tabs this worker was following are no longer followed.
 */
export function endRoom(local: AddonStore = addonStore()): void {
  client?.stop()
  client = null
  view = emptyView()
  roomPlayback = null
  roomPage = null
  roomPageTitle = null
  joinedTabId = null
  sentTo.clear()
  void local.remove(SEAT_KEY)
  void local.remove(CLOCK_KEY)
  publish()
  publishReports()
}

/**
 * Read the joined tab back from session storage (T257). Everything that needs to
 * know which tab the room belongs to reads it from here first: a woken worker has
 * nothing else, and it must answer as one that never slept (§10.2).
 */
export async function refreshJoinedTab(deps: TabDeps = tabDeps()): Promise<JoinedTab | null> {
  const joined = joinedTabOf(await deps.session.get(JOINED_TAB_KEY))
  joinedTabId = joined === null ? null : joined.tabId
  return joined
}

/** Whether a tab is the room's own, read from storage every time (T257, D3). */
export async function tabIsJoined(session: AddonStore, tabId: number): Promise<boolean> {
  const joined = joinedTabOf(await session.get(JOINED_TAB_KEY))
  return joined !== null && joined.tabId === tabId
}

/**
 * T266 / R62: every site pattern the join path took and `leave` has not released
 * - the invitation's own origin, and then each site a press added (T265).
 *
 * The joined record carries one pattern, the last site a press switched to, so
 * the record alone lost the grant the person made at Join: Leave dropped the
 * newest site and the browser still held the room's own origin. This is the list
 * that keeps them all.
 *
 * It lives in **session** storage beside the joined record, for the same reason
 * that record does (D3): a pattern is an origin, and the room's address must not
 * gain a second home. The grant itself is the browser's and survives a restart;
 * this list dies with the browser, so a Leave after a restart still cannot name
 * the site (`LEAVE_GRANT_UNNAMED`, T262).
 */
export const GRANTS_KEY = 'wpAddonGrantedSites'

/** The granted patterns as stored - data from another day, so read it as data (T266). */
export function grantedOf(stored: unknown): string[] {
  if (!Array.isArray(stored)) return []
  const patterns: string[] = []
  for (const one of stored) {
    if (typeof one !== 'string') continue
    const pattern = one.trim()
    if (pattern === '' || patterns.includes(pattern)) continue
    patterns.push(pattern)
  }
  return patterns
}

/**
 * Remember one pattern the join path has just taken from the browser (T266). It
 * is written before the registration is switched on, because a registration the
 * browser refuses does not give the grant back: the add-on has it either way, so
 * Leave must be able to release it either way.
 */
async function rememberGrant(session: AddonStore, pattern: string): Promise<void> {
  const patterns = grantedOf(await session.get(GRANTS_KEY))
  if (patterns.includes(pattern)) return
  await session.set(GRANTS_KEY, [...patterns, pattern])
}

/**
 * Let go of every site this room granted (T266): the patterns the join path
 * remembered, plus the one the joined record carries - which covers a record
 * written by a build that kept no list. Returns the patterns the browser still
 * holds, or would not answer about, so Leave can name them in one sentence
 * rather than assume they went.
 */
async function releaseSites(deps: TabDeps, recordPattern: string | null): Promise<string[]> {
  const patterns = new Set(grantedOf(await deps.session.get(GRANTS_KEY)))
  if (recordPattern !== null) patterns.add(recordPattern)
  const held: string[] = []
  for (const pattern of patterns) {
    const answer = await dropSite(deps.permissions, pattern)
    // `dropped` is the only answer that says the browser let go; `kept` and
    // `refused` both mean it may still hold the site.
    if (answer.kind !== 'dropped') held.push(pattern)
  }
  await deps.session.remove(GRANTS_KEY)
  return held
}

/**
 * T266 / R62: what Leave says when the browser would not let go of a site. It
 * names every pattern that survives, because there can be more than one - the
 * invitation's origin and each site a press added - and the add-on's own
 * settings are the only other place a person can see them.
 */
export function leaveHeldSentence(held: readonly string[]): string {
  return `The room has ended, but this browser still holds ${held.join(', ')}; take it away in the add-on's own settings.`
}

/** What a completed join leaves behind, for the caller that asked. */
export interface JoinDone {
  ok: boolean
  sentence?: string
  /** The joined tab that is now stored, or null when nothing was completed. */
  joined: JoinedTab | null
}

/**
 * T274: whether the document on the tab is one a refused injection is really
 * about. A room watching nothing (`page` null) keeps the tab where it is, so the
 * one injection is the whole answer there. A room with a page the tab is not on
 * yet - or a tab the browser says is still loading - is going to receive a new
 * document, which the registration reaches by itself; the one injection into the
 * old document failing is not "no panel". With no tabs API to ask (a unit test,
 * a plain page) the sentence keeps the older, conservative answer.
 */
async function stillTheRoomsDocument(page: string | null, tabId: number, api: TabsLike | null): Promise<boolean> {
  if (page === null || api === null) return true
  const target = pageTarget(page)
  if (target === null) return true
  let tab: { url?: string; title?: string; status?: string } | undefined
  try {
    tab = await api.get(tabId)
  } catch {
    return false
  }
  if (tab === undefined) return false
  if (tab.status === 'loading') return false
  const at = typeof tab.url === 'string' ? pageTarget(tab.url) : null
  return at !== null && at === target
}

/**
 * T257 / D2: finish the join the card started. One function, one place: the
 * `permissions.onAdded` listener calls it, and so does a `join` whose site is
 * already granted - the card cannot be the one that decides, because Chrome
 * closes it the moment its own prompt is answered.
 *
 * It does four things and in this order: put the site's content script in place
 * (one id, so a second join for the same site replaces the first), clear the
 * pending record, record the joined tab, and inject that tab's current document
 * once - a tab already on the room's page would otherwise wait for a reload, and
 * a tab the record already names is skipped so no document is booted twice. A register that fails is said in words rather than swallowed, and
 * leaves no joined tab behind - the person presses Join once more, which is a
 * fresh pending record and another try.
 */
export async function completeJoin(
  deps: TabDeps,
  granted: readonly string[],
  api: TabsLike | null = tabsApi(),
): Promise<JoinDone> {
  const pending = pendingJoinOf(await deps.session.get(PENDING_JOIN_KEY))
  if (pending === null) return { ok: false, joined: null }
  const reading = sitePattern(pending.invitation, deps.family)
  if (reading.kind === 'refused') {
    await deps.session.remove(PENDING_JOIN_KEY)
    await deps.session.remove(PENDING_FILM_KEY)
    await deps.session.remove(PENDING_GRANTS_KEY)
    return { ok: false, sentence: reading.sentence, joined: null }
  }
  // T270: the page the Join's short read found, so the one prompt granted that site
  // too. Its pattern is derived here from the page's own address (`pageSite`, the
  // one grammar for a page) rather than trusted as a string - so a film site the
  // browser cannot enter is simply not there, and the join stays D2's one origin.
  const film = pendingFilmOf(await deps.session.get(PENDING_FILM_KEY))
  const filmSite = film === null || film.tabId !== pending.tabId ? null : pageSite(film.url, deps.family)
  // T275: the browser may report the one prompt's origins in more than one
  // `onAdded`, and an origin it already held before the press may be reported by
  // no event at all. Which of the press's sites the browser has given the add-on is
  // therefore read from both: the origins that arrived, and the ones it already
  // holds. Only those are remembered for Leave here; an origin that arrives after
  // the join is remembered by its own event (`grantArrived`).
  const arrived = grantedOriginsOf(await deps.session.get(PENDING_GRANTS_KEY))
  for (const origin of granted) {
    if (typeof origin !== 'string') continue
    const trimmed = origin.trim()
    if (trimmed === '' || arrived.includes(trimmed)) continue
    arrived.push(trimmed)
  }
  const wanted: Array<{ pattern: string; origin: string }> = [
    { pattern: reading.pattern, origin: reading.origin },
  ]
  if (filmSite !== null && filmSite.pattern !== reading.pattern) {
    wanted.push({ pattern: filmSite.pattern, origin: filmSite.origin })
  }
  const given = new Set<string>()
  for (const site of wanted) {
    if (arrived.some((origin) => sameSite(origin, site.pattern, site.origin))) given.add(site.pattern)
    else if ((await hasSite(deps.permissions, site.pattern)).kind === 'held') given.add(site.pattern)
    if (given.has(site.pattern)) await rememberGrant(deps.session, site.pattern)
  }
  // T275: the invitation's origin is the join's own site, so the join stands as
  // soon as the browser has given it - by an event now, or by holding it before
  // the press. The rest of the press (the film site) never holds the join back:
  // an origin already held sends no event, and one that arrives later is
  // remembered then. Both patterns are still registered below, and every origin
  // this press is known to hold is recorded for Leave above.
  if (!given.has(reading.pattern)) {
    // Another site's grant arrived, or the invitation's own has not: this join is
    // still waiting for its own.
    await deps.session.set(PENDING_GRANTS_KEY, arrived)
    return { ok: false, joined: null }
  }
  // One registration covers both origins of the press (the content script runs in
  // whichever of them the room's tab lands on); a page on the room's own origin is
  // the same pattern twice, and one site is still one site.
  const patterns =
    filmSite === null || filmSite.pattern === reading.pattern
      ? [reading.pattern]
      : [reading.pattern, filmSite.pattern]
  // T266: every site this press is known to hold was remembered above, before
  // the registration, because the browser keeps a grant whose registration
  // failed, and Leave has to be able to give it back.
  const failure = await switchSiteOn(deps.scripting, patterns)
  await deps.session.remove(PENDING_JOIN_KEY)
  await deps.session.remove(PENDING_FILM_KEY)
  await deps.session.remove(PENDING_GRANTS_KEY)
  if (failure !== null) {
    view = { ...view, sentence: failure }
    publish()
    return { ok: false, sentence: failure, joined: null }
  }
  const joined: JoinedTab = { tabId: pending.tabId, sitePattern: reading.pattern }
  // T261: one injection per tab, never one per press. A record that already names
  // this tab is a tab whose document was injected by the join that wrote it (or
  // loaded after the registration): booting the content script a second time in
  // one document would be a second panel's worth of listeners.
  const previous = joinedTabOf(await deps.session.get(JOINED_TAB_KEY))
  await deps.session.set(JOINED_TAB_KEY, joined)
  joinedTabId = joined.tabId
  // T261: the registration reaches only documents loaded after it, and the tab a
  // person joins from is often already on the room's page. That one document is
  // injected here; a document loaded later is the registration's.
  const notInjected =
    previous !== null && previous.tabId === joined.tabId ? null : await injectInto(deps.scripting, joined.tabId)
  // T274: an injection that has nowhere to land is only the truth while the tab
  // is sitting on the room's page. A tab that is still navigating - or that the
  // join is about to send to the room's page, below - is handed a new document,
  // and the registration reaches that one, so this document's refusal is not
  // "this tab would not take the panel".
  const sentence =
    notInjected !== null && (await stillTheRoomsDocument(roomPage, joined.tabId, api)) ? notInjected : null
  if (sentence !== null) {
    // The join itself stands - the room, the registration and the joined tab are
    // all in place - so this is a sentence beside a room that is joined, not a
    // failed join.
    view = { ...view, sentence }
    publish()
  }
  // §10.3 / T218: the room's page may have been announced while this join was
  // still waiting for its grant - the `welcome` arrives long before a person
  // answers a prompt. The tab that is the room's now gets the page the room is
  // on, which is the whole point of the card's Join. T261: read from storage as
  // it is followed, not from what this worker remembers.
  if (roomPage !== null) {
    const page = roomPage
    void followRoomPage(page, deps).then(() => fillPageTitle(page))
  }
  return sentence === null ? { ok: true, joined } : { ok: true, joined, sentence }
}

/**
 * Whether a granted origin is the one this room's site was asked for. Chrome
 * grants `http://host:port/*`, Firefox `http://host/*` (D2), and both may name
 * the bare origin instead - so a grant counts when it is the pattern, the
 * origin, or an origin wildcard on it.
 */
function sameSite(origin: string, pattern: string, bare: string): boolean {
  return origin === pattern || origin === bare || origin === `${bare}/*`
}

/**
 * Put the sites' content script in place (T257): `document_start`, every frame,
 * one id. The registration is removed first so a second join for the same site
 * replaces the first rather than colliding with it - an id is unique, so
 * registering twice is an error, and `unregisterContentScripts` with an id that
 * was never registered is another. Both are expected here, and neither is a
 * failure of this ticket: the register that follows is the one that matters.
 *
 * T270: `patterns` is every origin one press granted - the invitation's and the
 * page the room is watching - in **one** registration with one id, so Leave still
 * takes the whole thing off with one call. The browser injects only where it has
 * given the add-on the site, so a registration that names both is not a wider
 * permission than the grants behind it.
 *
 * T272: a `switchSite` hands it every origin the join still holds, not only the
 * site the card pressed for, so a press for a later site never narrows the room
 * back to one origin - the registration and the list Leave releases are the same
 * set.
 *
 * Returns the sentence to show, or null when the site is switched on.
 */
async function switchSiteOn(scripting: ScriptingLike | null, patterns: readonly string[]): Promise<string | null> {
  if (scripting === null) return SCRIPT_NOT_REGISTERED
  const script: DynamicScript = {
    id: CONTENT_SCRIPT_ID,
    matches: [...patterns],
    js: [CONTENT_SCRIPT_FILE],
    runAt: 'document_start',
    allFrames: true,
    persistAcrossSessions: true,
  }
  try {
    await scripting.unregisterContentScripts({ ids: [CONTENT_SCRIPT_ID] })
  } catch {
    // Nothing was registered under that id: a first join.
  }
  try {
    await scripting.registerContentScripts([script])
    return null
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.warn(`wp-addon: registerContentScripts failed: ${reason}`)
    return SCRIPT_NOT_REGISTERED
  }
}

/**
 * Put the content script into the joined tab's **current** document, once
 * (T261). A dynamic registration only reaches documents loaded after it, and the
 * tab a person joins from may already be sitting on the room's page - so without
 * this the room is joined, the panel never appears, and only a reload shows it.
 *
 * One injection, one file: the same `CONTENT_SCRIPT_FILE` the registration names,
 * every frame of that tab. No document **load** ever injects - a document the
 * registration reached is never handed a second copy of the script - and
 * `completeJoin` skips the call altogether for a tab the record already names.
 *
 * Returns the sentence to show, or null when the document took it.
 */
async function injectInto(scripting: ScriptingLike | null, tabId: number): Promise<string | null> {
  if (scripting === null || typeof scripting.executeScript !== 'function') return SCRIPT_NOT_INJECTED
  const injection: Injection = { target: { tabId, allFrames: true }, files: [CONTENT_SCRIPT_FILE] }
  try {
    await scripting.executeScript(injection)
    return null
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.warn(`wp-addon: executeScript failed: ${reason}`)
    return SCRIPT_NOT_INJECTED
  }
}

/** Whether one granted origin is the site a match pattern names (the three forms `sameSite` takes). */
function grantedCovers(origin: string, pattern: string): boolean {
  const bare = pattern.endsWith('/*') ? pattern.slice(0, -2) : pattern
  return sameSite(origin, pattern, bare)
}

/**
 * T274: whether a content script from this tab is connected - which is the panel
 * being on it. A frame opens its port once the tab is confirmed the room's own
 * (`content.ts`'s `beginFrame`), so a port from the tab is the one fact that says
 * the panel arrived without asking the page.
 */
export function panelIsConnected(tabId: number): boolean {
  for (const port of ports) {
    if (tabs.get(port) === tabId) return true
  }
  return false
}

/**
 * T274: the join's "no panel" sentence goes the moment the panel is really there.
 * Only that one sentence: every other line in the view is the room's or the
 * browser's, and this function never wrote it.
 */
function clearPanelSentence(): void {
  if (view.sentence !== SCRIPT_NOT_INJECTED) return
  view = { ...view, sentence: null }
  publish()
}

/**
 * T274: the panel a join promised, checked again - and repaired.
 *
 * Two shapes of the same moment: a join that finishes while its tab is still
 * navigating (the one injection has no document to land in; the document that
 * arrives next is the registration's), and a grant that may land after the join
 * completed or while it still waits for its invitation's origin. Neither means
 * the panel is gone.
 *
 * It is called when the browser says the joined tab finished loading, when
 * another grant lands, and when a content script connects. It does nothing while
 * a panel from that tab is connected; otherwise it switches every site the join
 * holds on (the same list Leave reads, T272) and injects into the document on
 * the tab now. The one sentence it may write is `SCRIPT_NOT_INJECTED`, and it
 * clears that sentence when the panel arrives. A tab that has gone somewhere the
 * add-on is not switched on for is not a tab the panel is owed on.
 */
export async function repairPanel(
  deps: TabDeps,
  tabId?: number,
  api: TabsLike | null = tabsApi(),
): Promise<boolean> {
  const joined = joinedTabOf(await deps.session.get(JOINED_TAB_KEY))
  if (joined === null) return false
  if (tabId !== undefined && joined.tabId !== tabId) return false
  if (panelIsConnected(joined.tabId)) {
    clearPanelSentence()
    return true
  }
  const patterns = new Set(grantedOf(await deps.session.get(GRANTS_KEY)))
  patterns.add(joined.sitePattern)
  if (api !== null) {
    const address = await tabAddress(api, joined.tabId)
    const here = address === null ? null : pageSite(address, deps.family)
    if (here === null || !patterns.has(here.pattern)) return false
  }
  const failure = await switchSiteOn(deps.scripting, [...patterns])
  if (failure !== null) return false
  const notInjected = await injectInto(deps.scripting, joined.tabId)
  if (notInjected !== null) {
    if (view.joined && (view.sentence === null || view.sentence === SCRIPT_NOT_INJECTED)) {
      view = { ...view, sentence: notInjected }
      publish()
    }
    return false
  }
  clearPanelSentence()
  return true
}

/**
 * T274: one `permissions.onAdded` answer, as the worker's listener takes it.
 *
 * The join completes through `completeJoin`, which needs only the invitation's
 * origin (T275). A grant can also land beside a join that already completed: the
 * invitation's origin was granted first, so the verb finished at once, and the
 * site of the page the room is watching may arrive afterwards. That origin is
 * still the join's to remember for Leave and to check the panel for - only when
 * it is the room's own site or the site of the page the room is watching, never a
 * site the person granted by hand.
 */
export async function grantArrived(
  deps: TabDeps,
  granted: readonly string[],
  api: TabsLike | null = tabsApi(),
): Promise<JoinDone> {
  const done = await completeJoin(deps, granted, api)
  const pending = pendingJoinOf(await deps.session.get(PENDING_JOIN_KEY))
  const joined = joinedTabOf(await deps.session.get(JOINED_TAB_KEY))
  if (joined === null || pending !== null) return done
  const page = roomPage === null ? null : pageSite(roomPage, deps.family)
  for (const origin of granted) {
    if (typeof origin !== 'string') continue
    if (grantedCovers(origin, joined.sitePattern)) await rememberGrant(deps.session, joined.sitePattern)
    if (page !== null && grantedCovers(origin, page.pattern)) await rememberGrant(deps.session, page.pattern)
  }
  if (done.ok && done.sentence === undefined) return done
  await repairPanel(deps, joined.tabId, api)
  return done
}

/** Take the site's content script away again (T257's Leave). Nothing to remove is not a failure. */
async function switchSiteOff(scripting: ScriptingLike | null): Promise<void> {
  if (scripting === null) return
  try {
    await scripting.unregisterContentScripts({ ids: [CONTENT_SCRIPT_ID] })
  } catch {
    // The id was never registered: the site is off already.
  }
}

/**
 * The bits of a message's sender this file uses (T262): the tab it came from.
 *
 * It is the browser's own word on where a message started (`chrome.runtime`'s
 * `MessageSender`, and a port's `sender`), and it is the only side that can say
 * which tab asked: a content script has no `chrome.tabs` (`bridge.ts`, T258).
 */
export interface SenderLike {
  tab?: { id?: number }
}

/**
 * T262 / D3: the tab a verb is about - the message's own `tabId` when it names
 * one, and the sender's tab otherwise.
 *
 * The card is an extension page and can read its own tab (`chrome.tabs.query`),
 * so it names it, and a name it sent still wins here. A page cannot: `content.ts`
 * sends `{ type: 'isJoinedTab' }` with no id, so the sender is the whole answer -
 * without it every page ask was answered "not joined" and a real joined tab drew
 * no panel (T260's AFTER read could not pass).
 *
 * `null` is "cannot say", and every verb answers that with `ok: false` rather
 * than a yes: the add-on never picks a tab for a message (D3).
 */
export function askedTabId(message: unknown, sender: SenderLike | null): number | null {
  const named = (message as { tabId?: unknown }).tabId
  if (typeof named === 'number' && Number.isInteger(named) && named >= 0) return named
  const fromTab = sender?.tab?.id
  if (typeof fromTab === 'number' && Number.isInteger(fromTab) && fromTab >= 0) return fromTab
  return null
}

/**
 * The tab verbs, and the one place each of them is answered (T257, D3):
 *
 *   join          write the pending join **before** the card asks (D2: Chrome
 *                 closes the card at its own prompt), start the room, and finish
 *                 at once when the site is already granted
 *   isJoinedTab   yes or no, read from storage - no other tab gets anything else
 *   roomPage      (T270) the page the room is watching, read once between the
 *                 pending join and the card's one prompt
 *   leave         the room, the joined tab, the registration and every grant the
 *                 join path took (T266)
 *   switchSite    (T265) switch the add-on on for the site the room moved to and
 *                 take the joined tab there - the card has already asked for it
 *
 * A verb naming a tab that is not the room's gets nothing back: that is the
 * boundary this phase draws in code, because the browser's grant is per origin
 * and never per tab (D3). `sender` is the browser's word on where the message
 * came from, and it answers the tab a message does not name (T262). `api` and
 * `sent` are `chrome.tabs` and its loop guard, injected so a unit test can read
 * what a press moved (T265).
 */
export async function handleTabRequest(
  message: unknown,
  deps: TabDeps,
  room: RoomControl,
  sender: SenderLike | null = null,
  api: TabsLike | null = tabsApi(),
  sent: Map<number, string> = sentTo,
): Promise<RoomAnswer | null> {
  if (!isTabRequest(message)) return null
  // The room's own tab, as storage has it: this is the wake path too.
  await refreshJoinedTab(deps)
  const tabId = askedTabId(message, sender)

  if (message.type === 'isJoinedTab') {
    if (tabId === null) return { ok: false, joined: false, sentence: NO_TAB_SENTENCE }
    return { ok: true, joined: await tabIsJoined(deps.session, tabId) }
  }

  if (message.type === 'roomPage') {
    // T270 / ADR-065 (amended): the card's short read, between its pending join
    // and the browser's one prompt. Only a join that is **still waiting** has a
    // page to add: a join that finished at once (the invitation's site was
    // already held) asked for that one origin and never had a prompt to widen.
    if (tabId === null) return { ok: false, page: null }
    const pending = pendingJoinOf(await deps.session.get(PENDING_JOIN_KEY))
    if (pending === null || pending.tabId !== tabId) return { ok: false, page: null }
    const page = await roomPageWithin(ROOM_PAGE_READ_MS)
    // A room watching nothing, and one that did not answer in time, both come
    // back as null: the card then asks for the invitation's origin alone (D2), so
    // a slow room costs the second site, never the Join.
    if (page === null) return { ok: true, page: null }
    // The page is written **beside** the pending join, because `completeJoin` runs
    // from `permissions.onAdded` after the card may already be gone: it is what
    // makes the one prompt's second origin a site the add-on is switched on for,
    // remembers for Leave, and moves the tab onto.
    await deps.session.set(PENDING_FILM_KEY, { tabId, url: page })
    return { ok: true, page: { url: page, title: roomPage === page ? roomPageTitle : null } }
  }

  if (message.type === 'join') {
    if (tabId === null) return { ok: false, sentence: NO_TAB_SENTENCE }
    if (!isJoinTarget(message.target)) return { ok: false, sentence: UNREADABLE_LINK }
    // One reading of the address: the seat's own builder (`roomAddress`), through
    // the app's parser (`sitePattern`), so the site asked for is the room's own.
    const invitation = roomAddress(message.target)
    const reading = sitePattern(invitation, deps.family)
    if (reading.kind === 'refused') return { ok: false, sentence: reading.sentence }
    // D2: before the card asks, so a card the browser closes at its prompt
    // leaves a join the background can still finish.
    await deps.session.set(PENDING_JOIN_KEY, { invitation, tabId })
    // T274: a fresh press starts a fresh join: no earlier press's film site or
    // half-arrived grants are this join's to finish.
    await deps.session.remove(PENDING_FILM_KEY)
    await deps.session.remove(PENDING_GRANTS_KEY)
    room.join(message.target, typeof message.name === 'string' ? message.name : '')
    // A site this browser already holds needs no second prompt, and no prompt
    // means no `onAdded`: the join finishes here instead of waiting for it.
    if ((await hasSite(deps.permissions, reading.pattern)).kind === 'held') {
      const done = await completeJoin(deps, [reading.pattern], api)
      // T261: a join that stands but whose one injection was refused keeps its
      // `ok` and carries the sentence, so the card can show it.
      if (done.ok && done.sentence === undefined) return { ok: true }
      return { ok: done.ok, sentence: done.sentence }
    }
    return { ok: true }
  }

  if (message.type === 'switchSite') {
    // T265 / D2: the card has asked the browser for the page's own origin; this
    // half switches the add-on on for that site and takes the joined tab there.
    if (tabId === null) return { ok: false, sentence: NO_TAB_SENTENCE }
    // D3: the room's own tab, read from storage, and no other. Another tab learns
    // nothing about the room - only that the press was not its to make.
    const joined = joinedTabOf(await deps.session.get(JOINED_TAB_KEY))
    if (joined === null || joined.tabId !== tabId) {
      return { ok: false, joined: false, sentence: NOT_ROOMS_TAB }
    }
    const named = typeof message.url === 'string' ? message.url : ''
    const page = pageTarget(roomPage ?? named)
    const site = page === null ? null : pageSite(page, deps.family)
    if (page === null || site === null) return { ok: false, sentence: UNFOLLOWABLE_PAGE }
    // The registration comes first: a tab sent to a site the add-on is not
    // switched on for would load the room's page with no panel on it.
    // T272: and it keeps **every** origin this join holds - the invitation's own,
    // the film site the one Join prompt granted, and this press's - because one
    // registration for the newest site alone left the earlier origins granted but
    // not registered: a room that returned to one of them followed the tab and
    // drew no panel, and the card had nothing to offer while the grant was still
    // held. The two lists are the ones Leave reads, so what is registered and what
    // is released stay the same set.
    const patterns = new Set(grantedOf(await deps.session.get(GRANTS_KEY)))
    patterns.add(joined.sitePattern)
    patterns.add(site.pattern)
    const failure = await switchSiteOn(deps.scripting, [...patterns])
    if (failure !== null) return { ok: false, sentence: failure }
    // T266: the press granted this site, so it is remembered beside the
    // invitation's own origin. Leave releases every pattern the join path took,
    // not only the one this record carries.
    await rememberGrant(deps.session, site.pattern)
    // The record carries the site the person has just granted, so Leave releases
    // that one and not the invitation's (T257, T262).
    const record: JoinedTab = { tabId, sitePattern: site.pattern }
    await deps.session.set(JOINED_TAB_KEY, record)
    joinedTabId = tabId
    const move = await moveTabTo(page, tabId, api, sent)
    if (move !== null) return { ok: false, sentence: move }
    roomPage = page
    view = { ...view, page: roomPageView() }
    publish()
    void fillPageTitle(page, api)
    return { ok: true, joined: true }
  }

  // leave
  const joined = joinedTabOf(await deps.session.get(JOINED_TAB_KEY))
  const pending = pendingJoinOf(await deps.session.get(PENDING_JOIN_KEY))
  // T266: who asked. A message from a page always carries its sender's tab, and
  // the card - an extension page - never does; the card names its own tab in the
  // message instead (T259, T262).
  const senderTab = sender?.tab?.id
  const fromPage = typeof senderTab === 'number' && Number.isInteger(senderTab) && senderTab >= 0
  if (joined === null && pending === null) {
    // T262: a live room the session records no longer name. A browser restart
    // clears `chrome.storage.session` and keeps the seat, and a registration the
    // browser refused leaves the room joined with no joined tab - in both, the
    // room is real and the seat in `local` is what a woken worker rebuilds
    // (`restoreRoom`). Leave ends it through the seat's own path (`room.leave`),
    // so nothing is left for a wake to dial. With nothing stored at all - or a
    // worker memory alone - Leave is still idempotent and says ok.
    //
    // T266: and this branch is the door nobody named. With no record there is no
    // tab the room can be said to belong to, so a leave that came **from a page**
    // is not the room's: it ends nothing and answers no. A page on a granted
    // origin reaches this after a restart, when the record that named its tab is
    // gone - it must not be able to end the room it merely sits in. The card has
    // no sender tab, so its Leave still ends this room (T262).
    if (fromPage) return { ok: false, joined: false }
    const seat = storedSeat(await deps.local.get(SEAT_KEY))
    if (seat === null && client === null) return { ok: true, joined: false }
    // The registration's one id is fixed (`CONTENT_SCRIPT_ID`), so the site still
    // comes off. T266: the grants the join path remembered come off with it, and
    // whatever the browser keeps is named in the sentence below. A record that
    // died with the browser leaves no pattern to ask about - that is
    // `LEAVE_GRANT_UNNAMED`, and it is said rather than swallowed.
    await switchSiteOff(deps.scripting)
    // A record the reads above could not parse is still a record: it goes too, so
    // nothing about this room outlives the press.
    await deps.session.remove(JOINED_TAB_KEY)
    await deps.session.remove(PENDING_JOIN_KEY)
    await deps.session.remove(PENDING_FILM_KEY)
    await deps.session.remove(PENDING_GRANTS_KEY)
    const known = grantedOf(await deps.session.get(GRANTS_KEY))
    const heldHere = await releaseSites(deps, null)
    room.leave(deps.local)
    joinedTabId = null
    if (heldHere.length > 0) return { ok: true, joined: false, sentence: leaveHeldSentence(heldHere) }
    if (known.length === 0) return { ok: true, joined: false, sentence: LEAVE_GRANT_UNNAMED }
    return { ok: true, joined: false }
  }
  if (joined !== null && joined.tabId !== tabId) return { ok: false, joined: false }
  if (joined === null && pending !== null && pending.tabId !== tabId) return { ok: false, joined: false }
  await deps.session.remove(JOINED_TAB_KEY)
  await deps.session.remove(PENDING_JOIN_KEY)
  await deps.session.remove(PENDING_FILM_KEY)
  await deps.session.remove(PENDING_GRANTS_KEY)
  await switchSiteOff(deps.scripting)
  // T266: every grant the join path took, not only the site the record happens to
  // carry - the invitation's own origin and each site a press added (T265). What
  // the browser would not let go of is named in the sentence, because Leave is
  // over and the access is not, and the person can take it away themselves in the
  // add-on's own settings.
  const held = await releaseSites(deps, joined?.sitePattern ?? null)
  room.leave(deps.local)
  joinedTabId = null
  return held.length > 0 ? { ok: true, joined: false, sentence: leaveHeldSentence(held) } : { ok: true, joined: false }
}

// Registered at the top level so a woken service worker answers a connecting
// page in the same tick: the port itself is what starts a stopped worker
// (§10.2), and `restoreRoom` then builds the room from storage (T215).
runtime?.onConnect.addListener((port: PortLike) => {
  if (port.name !== ROOM_PORT) return
  ports.add(port)
  // T218: the tab this page is in, so the room's page has somewhere to go.
  const tabId = port.sender?.tab?.id
  if (typeof tabId === 'number') {
    tabs.set(port, tabId)
    // T274: a content script that has connected is the panel being on that tab.
    // A sentence saying the tab would not take it is no longer true.
    void repairPanel(tabDeps(), tabId)
  }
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
    if (isTabRequest(message)) {
      // T257: the tab verbs answer later (they read and write storage), and a
      // page that asked is owed its one answer - the view is not the answer to
      // "is this the room's tab". T262: the port is the sender, so a page's ask
      // that names no tab is still answered for the tab it came from.
      void handleTabRequest(message, tabDeps(), roomControl(), port.sender ?? null).then((reply) => {
        if (reply === null) return
        try {
          port.postMessage(reply)
        } catch {
          ports.delete(port)
        }
      })
      return
    }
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
runtime?.onMessage.addListener((message: unknown, from: unknown, answer: (reply: unknown) => void) => {
  if (isTabRequest(message)) {
    // T257: `join`, `isJoinedTab` and `leave` come this way from the card - a
    // popup has no port and pressing Join must work on a worker that is asleep
    // (T215). The answer is the card's whole feedback, so it is always sent.
    // T262: `from` is the browser's own word on the sending tab, which is the
    // only tab id a content script's ask has.
    void handleTabRequest(message, tabDeps(), roomControl(), from as SenderLike | null)
      .then((reply) => {
        answer(reply ?? { ok: false })
      })
      .catch(() => {
        answer({ ok: false, sentence: SCRIPT_NOT_REGISTERED })
      })
    // `true`: the channel stays open until the storage read or write is done.
    return true
  }
  const reply = handleRequest(message)
  if (reply === null) return false
  answer(reply)
  return false
})

// T257 / D2: the browser closes the card when it answers its own permission
// prompt, so the join is finished here rather than in a page that may be gone.
// This listener is registered at the top level, which is what starts a stopped
// worker for the event (§10.2) - and `completeJoin` reads the pending record
// from storage, so nothing has to have survived in memory.
permissionsEvents()?.onAdded?.addListener((granted: GrantedEvent) => {
  const origins = Array.isArray(granted?.origins) ? granted.origins : []
  void grantArrived(tabDeps(), origins).then((done) => {
    // The room is rebuilt from the stored seat: the tab that was granted is the
    // tab the room belongs to, and a page loading there will connect to it.
    if (done.ok) void restoreRoom()
  })
})

// T274: a join can finish while its tab is still navigating - the one injection
// then has no document to land in, and the document that arrives next is the
// registration's. A tab that has just finished loading is the moment to check
// that the join's panel is really there: a port from the tab says it is, and an
// injection that still fails has nowhere left to be wrong about.
tabsEvents()?.onUpdated?.addListener((tabId, change) => {
  if (change?.status !== 'complete') return
  void repairPanel(tabDeps(), tabId)
})

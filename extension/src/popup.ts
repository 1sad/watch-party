/**
 * The toolbar card's own page - the shell (T254), the card itself (T259), and
 * (T265) the row that names the site the room is watching.
 *
 * This is an extension page, not a content script and not a worker, so it is the
 * one add-on entry that may be an ES module: its `<script type="module">` lives in
 * `extension/popup.html`, which `scripts/build-addon.mjs` copies beside this
 * bundle. It is also the only place in the add-on that may call
 * `chrome.permissions` (D4: a content script cannot), which is why the card - not
 * the panel - is the way into a room from T259 on.
 *
 * Three of this phase's decisions are the card's own rules:
 *
 *   D2  the pending join is written **before** the browser is asked, because
 *       Chrome closes the card the moment its own permission prompt is answered
 *       (Firefox does not). Join therefore sends the background a `join` - the
 *       verb that writes the pending record - and only then asks for the site. A
 *       card that dies at the prompt has lost nothing: the background finishes the
 *       join from `chrome.permissions.onAdded` (T257).
 *   D2  the prompt is the room's own site and the page it is watching, and never
 *       "all sites": the one or two patterns come from `permission.ts`
 *       (`sitePattern`) and `bridge.ts` (`pageSite`), the only places an address
 *       becomes a match pattern, and they are asked for in **one** call (T270,
 *       ADR-065 amended by the owner's 2026-11-29 answer). Chrome keeps the port,
 *       Firefox drops it.
 *   D3  every verb names this tab's id, read with `chrome.tabs.query`, because a
 *       popup has no page to read one from - and a verb naming another tab is
 *       answered with nothing.
 *
 * The pure half below takes everything it touches as an argument (the tab query,
 * `sendMessage`, `chrome.permissions`, the grammar family), so
 * `tests/unit/addon-popup.test.ts` drives every press, in order, against a fake
 * `chrome` with no DOM and no browser. The last block is the small glue that
 * binds it to the markup in `extension/popup.html`.
 *
 * Nothing here imports `background.ts`: that module registers the worker's
 * listeners at the top level, so a card that imported it would carry the worker
 * inside the popup document. The two sentences the two files share are therefore
 * written twice, and each says so where it is written.
 *
 * Log lines stay ASCII (AGENTS.md rule 10).
 */
import { isViewMessage, pageSite, ROOM_PORT, type RoomPage, type RoomView } from './bridge.ts'
import {
  hasSite,
  permissionsApi,
  requestSite,
  SITE_NOT_GRANTED,
  sitePattern,
  type PermissionsLike,
  type SiteFamily,
} from './permission.ts'

declare const __WP_ADDON_VERSION__: string

/** `package.json`'s version, stamped into the bundle by the build. */
export const version: string = typeof __WP_ADDON_VERSION__ === 'string' ? __WP_ADDON_VERSION__ : '0.0.0'

/** The card's one line naming the build: the number the manifests carry too (T205, D2). */
export function versionLine(at: string): string {
  return `Watch Party ${at}`
}

/* -------------------------------------------------------------------------- *
 * The card's words. Every refusal the person can meet is one plain sentence,
 * and every one of them comes from the table that already owns it where such a
 * table exists - the invitation's own refusals from `sitePattern`/`readJoinLink`,
 * the site's from `permission.ts`. The three below are the card's own, because
 * the background cannot answer in them.
 * -------------------------------------------------------------------------- */

/** `sendMessage` rejected, or nothing answered: the worker is not there (T215's lesson, D11). */
export const NO_ANSWER = 'The add-on did not answer. Try again in a moment.'

/**
 * The card could not read its own tab's id.
 *
 * The same words as `background.ts`'s `NO_TAB_SENTENCE`, and deliberately a
 * second copy: importing the worker's module into the card would run its
 * listeners in the popup document (see the file comment).
 */
export const NO_TAB = 'The add-on could not tell which tab this card belongs to.'

/**
 * T267: the add-on answered **no** - the tab that asked is not the one the room
 * belongs to (D3).
 *
 * The background's `leave` answers a tab that is not the room's with `ok: false`
 * and no sentence at all, and the card read that as `NO_ANSWER` - "The add-on did
 * not answer" - about an add-on that answered. The refusal is not silence, and it
 * is not a failure to reach the worker, so it gets its own words. The same words
 * as `background.ts`'s `NOT_ROOMS_TAB`, deliberately a second copy for the reason
 * `NO_TAB` gives.
 */
export const NOT_ROOMS_TAB = 'That tab is not the one the room belongs to.'

/** The invite face's one status line. */
export const INVITE_STATUS = 'Paste the invitation your friend sent, then press Join.'

/** Between the press and the browser's answer. */
export const ASKING_STATUS = 'Asking this browser for the room\'s site...'

/** The room's face, once the background has it. */
export const JOINED_STATUS = 'You are in the room.'

/** After Leave: the invitation is still in the field, the room is not. */
export const LEFT_STATUS = 'The room has ended.'

/** This tab is the one the room belongs to (D3), said rather than implied. */
export const TAB_IS_ROOMS = 'This tab holds the room.'

/** The room is joined but nobody has been counted yet. */
export const WAITING_MEMBERS = 'Waiting for the room'

/** T265: between the row's press and the browser's answer. */
export const WATCH_STATUS = 'Asking this browser for that site...'

/** T265: the card knows the room is on a page but not which site it is, so there is nothing to ask for. */
export const NO_PAGE_SITE = 'The add-on could not tell which site the room is watching.'

/** How many people are in the room, in the card's own words. */
export function memberLine(count: number): string {
  if (count <= 0) return WAITING_MEMBERS
  return count === 1 ? '1 person in the room' : `${count} people in the room`
}

/* -------------------------------------------------------------------------- *
 * The card's state and the browser it talks to.
 * -------------------------------------------------------------------------- */

/** Which face the card shows. */
export type CardFace = 'invite' | 'joined'

/**
 * The page the room is watching, as the card shows it (T265, D2).
 *
 * `url` and `title` are the background's: the card cannot read a tab's address
 * itself, because a browser hides a tab's address and its title until the add-on
 * holds that site's grant - which is exactly the state `covered: false` is about.
 * `site` is the one name the row says, `pattern` the one origin it asks for, and
 * `covered` the browser's own answer about the grant the add-on holds now: null
 * until it has been asked, false when the row should be offered.
 */
export interface Watching {
  url: string
  title: string | null
  /** The page's site, as the row names it: its host, with the port Chrome keeps (D2). */
  site: string
  /** The one pattern for that origin, in this browser's grammar - one site, never all sites. */
  pattern: string
  /** Whether the grant the add-on holds already covers the page, or null until the browser said. */
  covered: boolean | null
}

/**
 * Whether the card offers D2's row: the room is on a site this browser has not
 * let the add-on into. A covered page offers nothing - there is nothing to ask.
 */
export function showsWatchRow(state: CardState): boolean {
  if (state.face !== 'joined' || state.watching === null) return false
  return state.watching.covered === false
}

/** Everything the card draws, as one value: the glue paints it, the tests read it. */
export interface CardState {
  face: CardFace
  /** The typed invitation, kept so Leave returns to the same words. */
  invitation: string
  /** The room's code, once the card knows it: the invitation's own, or the background's. */
  code: string | null
  /** How many people the background counts in the room. */
  memberCount: number
  /** Whether this tab is the room's tab (D3). */
  joinedTab: boolean
  /** The page the room is watching (T265), or null before the background has named one. */
  watching: Watching | null
  /** The one status line. */
  status: string
  /** The one error line, or null - the card is never blank, and never says two things. */
  sentence: string | null
  /** A press is in flight: the buttons are disabled, and a second press does nothing. */
  busy: boolean
  /** This card's tab, as `chrome.tabs.query` named it. */
  tabId: number | null
}

/** Nothing pressed, nothing joined. */
export function initialCard(): CardState {
  return {
    face: 'invite',
    invitation: '',
    code: null,
    memberCount: 0,
    joinedTab: false,
    watching: null,
    status: INVITE_STATUS,
    sentence: null,
    busy: false,
    tabId: null,
  }
}

/** The invitation as the person types it. Nothing else changes. */
export function setInvitation(state: CardState, text: string): CardState {
  return { ...state, invitation: text }
}

/**
 * The three browser calls the card makes, and the grammar its ask is written in.
 *
 * Each is nullable because a unit test and a plain page have none of them, and a
 * missing one must read as the refusal value it really is - never a crash.
 */
export interface CardApis {
  /** `chrome.runtime.sendMessage`: how the card reaches the worker's verbs. */
  send: ((message: unknown) => Promise<unknown>) | null
  /** `chrome.permissions`, through `permission.ts`. */
  permissions: PermissionsLike | null
  /** `chrome.tabs.query({active, currentWindow})`, as this card's own tab. */
  activeTab: (() => Promise<{ id?: unknown } | null>) | null
  /** Which browser's match-pattern grammar this build is running in (D2). */
  family: SiteFamily
}

/** One answer from the worker: the tab verbs' reply, or null when none came. */
interface WorkerAnswer {
  ok?: boolean
  sentence?: string
  joined?: boolean
  /** `roomPage`'s answer (T270): the page the room is watching, or null. */
  page?: unknown
}

/**
 * Ask the worker one verb.
 *
 * `null` means the worker did not answer at all - `sendMessage` rejected, or what
 * came back was not a reply - which the card says in `NO_ANSWER` rather than
 * swallowing. A worker that is asleep is not this case: `sendMessage` wakes it
 * (T215).
 */
async function askWorker(apis: CardApis, message: unknown): Promise<WorkerAnswer | null> {
  if (apis.send === null) return null
  try {
    const answer = await apis.send(message)
    if (typeof answer !== 'object' || answer === null) return null
    return answer as WorkerAnswer
  } catch {
    return null
  }
}

/**
 * This card's own tab id, from the browser. Null when the query failed, named no
 * tab, or the id is not one a verb can carry - the card says so and presses
 * nothing.
 */
async function tabIdOf(apis: CardApis): Promise<number | null> {
  if (apis.activeTab === null) return null
  try {
    const tab = await apis.activeTab()
    const id = tab?.id
    return typeof id === 'number' && Number.isInteger(id) && id >= 0 ? id : null
  } catch {
    return null
  }
}

/* -------------------------------------------------------------------------- *
 * The presses.
 * -------------------------------------------------------------------------- */

/**
 * T270 / ADR-065 (amended): the room's own state, read once between the pending
 * join and the browser's one prompt.
 *
 * The card cannot read a tab's address before the add-on holds that site (that is
 * why `Watch on <site>` exists at all), so the room's page is the background's to
 * tell: the room's `welcome` carries it, and the worker answers after its own
 * short wait. `null` is every read that names nothing - a room watching nothing,
 * a read that ran out of time, a worker that did not answer - because none of
 * them may cost the Join: the ask then carries the invitation's origin alone (D2).
 */
async function readRoomPage(apis: CardApis, tabId: number): Promise<RoomPage | null> {
  const asked = await askWorker(apis, { type: 'roomPage', tabId })
  if (asked === null || asked.ok !== true) return null
  const page = asked.page
  if (typeof page !== 'object' || page === null) return null
  const read = page as { url?: unknown; title?: unknown }
  if (typeof read.url !== 'string' || read.url.trim() === '') return null
  return { url: read.url, title: typeof read.title === 'string' ? read.title : null }
}

/**
 * What the card shows when it opens (T259's "after joining, the card shows the
 * room"): the background is asked whether **this** tab is the room's own, because
 * the boundary is the tab (D3) and a card in another tab is a stranger to the
 * room. A room that is live in another tab is not this card's to show or to end.
 *
 * T267: the answer is about the **tab**, and it says nothing about the page's
 * panel - so the sentence the card already holds is kept, never reset. A join whose
 * one injection the tab refused (`SCRIPT_NOT_INJECTED`) leaves the room joined with
 * no panel on the page, and that sentence is the whole difference between "you are
 * in the room" and "you are in the room and nothing is on the page". It arrives in
 * the room's own view (`cardFromView`) and a reopened card must not throw it away
 * on the way in.
 */
export async function cardOnOpen(state: CardState, apis: CardApis): Promise<CardState> {
  const tabId = await tabIdOf(apis)
  if (tabId === null) return { ...state, tabId: null }
  const asked = await askWorker(apis, { type: 'isJoinedTab', tabId })
  if (asked === null) return { ...state, tabId, sentence: NO_ANSWER }
  if (asked.joined !== true) return { ...state, tabId, face: 'invite', joinedTab: false }
  return {
    ...state,
    tabId,
    face: 'joined',
    joinedTab: true,
    status: JOINED_STATUS,
    sentence: state.sentence,
  }
}

/**
 * Join, in the order D2 requires.
 *
 *   1. the invitation is read by the app's own parser, through `sitePattern`
 *   2. `join` names this tab, and the **background writes the pending join** -
 *      so a card Chrome closes at its prompt leaves a join the worker finishes
 *   3. the room's own state is read once - the wait the card already shows - so
 *      the one prompt below can carry both origins a join needs (T270)
 *   4. only then is the browser asked, **once**, for the invitation's origin and
 *      the origin of the page the room is watching (ADR-065 D2 as amended)
 *   5. a refused grant ends the join it started, and says why in one sentence
 *
 * The card does not send a second verb after a granted ask: the background's
 * `permissions.onAdded` is the finisher (D2, T257), and it moves the tab with the
 * room's page. Re-pressing Join for a room this tab already holds does nothing.
 *
 * A room watching nothing, and a read that found no site the browser can enter,
 * both ask for the invitation's origin alone - a slow room costs the film site,
 * never the Join. `Watch on <site>` stays for the room that moves to a third site
 * after this press, and for one whose film site was not yet known.
 */
export async function pressJoin(state: CardState, apis: CardApis): Promise<CardState> {
  if (state.busy) return state
  if (state.face === 'joined') return state

  const invitation = state.invitation.trim()
  const reading = sitePattern(invitation, apis.family)
  if (reading.kind === 'refused') {
    return { ...state, invitation, sentence: reading.sentence }
  }

  const tabId = await tabIdOf(apis)
  if (tabId === null) return { ...state, invitation, sentence: NO_TAB }

  // Step 2: the pending join, written by the background before the ask below.
  const joined = await askWorker(apis, { type: 'join', target: reading.target, name: '', tabId })
  if (joined === null) return { ...state, invitation, sentence: NO_ANSWER }
  if (joined.ok !== true) {
    return { ...state, invitation, sentence: typeof joined.sentence === 'string' ? joined.sentence : NO_ANSWER }
  }

  // Step 3: the room's own state, so the prompt below can name both origins.
  const page = await readRoomPage(apis, tabId)
  const film = page === null ? null : pageSite(page.url, apis.family)

  // Step 4: one call, and it is the room's own site plus the page it is watching
  // (T270). A film on the room's own server is the same pattern twice, and one
  // site is still one site - neither is ever `<all_urls>` (D2).
  const wanted = [reading.pattern]
  if (film !== null && film.pattern !== reading.pattern) wanted.push(film.pattern)

  const answer = await requestSite(apis.permissions, wanted)
  if (answer.kind !== 'granted') {
    // Step 4: a room the person did not grant a site for is not a room they
    // joined - end it, so nothing half-joined is left behind. Its own sentence is
    // the card's, from `permission.ts` (an ask answers granted, denied or
    // refused, and the last two carry it; anything else is the browser's no).
    const sentence = answer.kind === 'denied' || answer.kind === 'refused' ? answer.sentence : SITE_NOT_GRANTED
    await askWorker(apis, { type: 'leave', tabId })
    return { ...state, invitation, face: 'invite', joinedTab: false, code: null, sentence }
  }

  return {
    ...state,
    invitation,
    face: 'joined',
    code: reading.target.code,
    memberCount: 0,
    joinedTab: true,
    status: JOINED_STATUS,
    sentence: null,
    tabId,
  }
}

/**
 * Leave: one verb, and the card returns to its invite face with the invitation
 * still typed (R62). A Leave the worker did not answer keeps the room's face and
 * says why - a card that showed the invite over a live room would be lying.
 *
 * A Leave that ends the room but leaves the site granted says so in the
 * background's own sentence (`leaveHeldSentence`, T266), and it is the error line.
 *
 * T267: a Leave the background **refuses** is not a Leave nobody answered. Its
 * `leave` answers `{ ok: false }` with no sentence for a tab that is not the room's
 * (D3), and the card used to print `NO_ANSWER` over that - telling the person the
 * add-on was silent when it had said no. The refusal now carries its own words, and
 * `NO_ANSWER` is kept for the one thing it means: nothing answered at all.
 */
export async function pressLeave(state: CardState, apis: CardApis): Promise<CardState> {
  if (state.busy) return state
  const tabId = state.tabId ?? (await tabIdOf(apis))
  if (tabId === null) return { ...state, sentence: NO_TAB }
  const asked = await askWorker(apis, { type: 'leave', tabId })
  if (asked === null) return { ...state, tabId, sentence: NO_ANSWER }
  if (asked.ok !== true) {
    return { ...state, tabId, sentence: typeof asked.sentence === 'string' ? asked.sentence : NOT_ROOMS_TAB }
  }
  return {
    ...initialCard(),
    invitation: state.invitation,
    status: LEFT_STATUS,
    sentence: typeof asked.sentence === 'string' ? asked.sentence : null,
    tabId,
  }
}

/**
 * The page a view names, as the card's own value (T265): one origin, one pattern,
 * one name - and the grant answer kept from the last time it was asked, because
 * views arrive on every chat line and re-asking the browser there would flicker
 * the row.
 */
function watchingFrom(state: CardState, page: RoomPage | null, family: SiteFamily): Watching | null {
  if (page === null) return null
  const site = pageSite(page.url, family)
  if (site === null) return null
  const known = state.watching
  const covered = known !== null && known.pattern === site.pattern ? known.covered : null
  return { url: page.url, title: page.title, site: site.site, pattern: site.pattern, covered }
}

/**
 * The background's view, as the card's state (T257's port, the same one the
 * panel reads).
 *
 * A room that is gone says why in `view.sentence` - `UNREACHABLE_ROOM`, the app's
 * own line - and the card goes back to its invitation with that one sentence.
 * A view with nothing joined and no sentence is the moment between the press and
 * the first `seated`: it is not a reason to take the room away from the person
 * who just pressed Join, and it is not a reason to wipe the sentence a refused
 * grant has just written either.
 *
 * T265: the page the room is watching rides in the same view, and `family` says
 * which grammar its one pattern is written in - the card's own, because the row
 * is the card's.
 *
 * T267: the view is painted **only** into the room's own tab. D3 makes the room
 * the joined tab's, so a card open anywhere else is a stranger to it: one chat
 * line in another tab used to set this card's face to `joined`, offering a Leave
 * that could only be refused. Being the room's tab is `joinedTab`, and the only
 * two things that set it are the open's answer (`cardOnOpen`) and this card's own
 * Join - so a stranger card stays exactly as it was, and learns nothing.
 */
export function cardFromView(state: CardState, view: RoomView, family: SiteFamily = 'chrome'): CardState {
  if (!state.joinedTab) return state
  const sentence = typeof view.sentence === 'string' ? view.sentence : null
  if (!view.joined) {
    if (sentence === null) return state
    return {
      ...state,
      face: 'invite',
      joinedTab: false,
      code: null,
      memberCount: 0,
      watching: null,
      sentence,
    }
  }
  return {
    ...state,
    face: 'joined',
    code: typeof view.code === 'string' ? view.code : state.code,
    memberCount: typeof view.memberCount === 'number' ? view.memberCount : 0,
    watching: watchingFrom(state, view.page, family),
    status: JOINED_STATUS,
    sentence,
  }
}

/**
 * Ask the browser whether the grant the add-on holds already covers the page the
 * room is on (T265, D2), through T256's own `contains` wrapper. A browser that
 * cannot answer reads as "not covered": the row is the way to ask, and the press
 * says why when there is nothing to ask with.
 */
export async function settleWatching(state: CardState, apis: CardApis): Promise<CardState> {
  const watching = state.watching
  if (watching === null || watching.covered !== null) return state
  const answer = await hasSite(apis.permissions, watching.pattern)
  return { ...state, watching: { ...watching, covered: answer.kind === 'held' } }
}

/**
 * The row's press (T265, D2), in the one order that works:
 *
 *   1. this card's tab, because every verb names one (D3)
 *   2. the browser is asked for that page's one origin - `permission.ts`'s ask,
 *      never a second copy, and one pattern rather than all sites
 *   3. only after the grant: the background switches the add-on on for that site
 *      and takes the joined tab there - the tab, and no other
 *
 * A refused grant changes nothing about the room: this tab is still the room's
 * tab, the row is still offered, and the refusal is one sentence. A grant that
 * the background could not act on - a registration the browser refused, a tab it
 * cannot find - is that background's own sentence, and the row goes because the
 * site is the browser's now.
 */
export async function pressWatch(state: CardState, apis: CardApis): Promise<CardState> {
  if (state.busy) return state
  const watching = state.watching
  if (watching === null) return { ...state, sentence: NO_PAGE_SITE }
  // The row is drawn only for a site the add-on may not enter yet; a press for one
  // it already holds has nothing to ask for.
  if (watching.covered === true) return state

  const tabId = state.tabId ?? (await tabIdOf(apis))
  if (tabId === null) return { ...state, sentence: NO_TAB }

  // Step 2: exactly that origin, asked by the card because only an extension page
  // may ask (D4), and by `permission.ts` so the grammar has one home. One origin,
  // not the Join's two: the room's own site is already granted by now (T270).
  const answer = await requestSite(apis.permissions, [watching.pattern])
  if (answer.kind !== 'granted') {
    const sentence =
      answer.kind === 'denied' || answer.kind === 'refused' ? answer.sentence : SITE_NOT_GRANTED
    return { ...state, tabId, sentence, watching: { ...watching, covered: false } }
  }

  // Step 3: the grant is the browser's; the registration and the move are the
  // background's, and it moves the joined tab only.
  const asked = await askWorker(apis, { type: 'switchSite', tabId, url: watching.url })
  if (asked === null) return { ...state, tabId, sentence: NO_ANSWER, watching: { ...watching, covered: true } }
  const sentence = typeof asked.sentence === 'string' ? asked.sentence : null
  return {
    ...state,
    tabId,
    status: JOINED_STATUS,
    sentence: asked.ok === true ? sentence : sentence ?? NO_ANSWER,
    watching: { ...watching, covered: true },
  }
}

/* -------------------------------------------------------------------------- *
 * The glue: the markup in `extension/popup.html`, painted from the state above.
 * Nothing below runs in the unit test - there is no `document` there - and
 * nothing below decides anything: every press calls the functions above.
 * -------------------------------------------------------------------------- */

/** The bits of the browser this page uses, never the whole API. */
interface BrowserLike {
  runtime?: {
    sendMessage?: (message: unknown) => Promise<unknown>
    connect?: (info: { name: string }) => PortLike | null
    getURL?: (path: string) => string
  }
  tabs?: {
    query?: (query: { active: boolean; currentWindow: boolean }) => Promise<Array<{ id?: unknown }>>
  }
}

/** The one method of a port this page uses. */
interface PortLike {
  onMessage?: { addListener(listener: (message: unknown) => void): void }
}

/**
 * Which grammar this build's ask is written in (D2): a Firefox build's own pages
 * are served from `moz-extension:`, and that is the whole difference between the
 * two bundles (T255). The same rule as `background.ts`'s `browserFamily`, kept a
 * second copy for the reason the file comment gives.
 */
export function cardFamily(getURL: ((path: string) => string) | null): SiteFamily {
  if (getURL === null) return 'chrome'
  try {
    return getURL('').startsWith('moz-extension:') ? 'firefox' : 'chrome'
  } catch {
    return 'chrome'
  }
}

/** The card's three browser calls, from the real browser. */
function cardApis(browser: BrowserLike | null): CardApis {
  const getURL = browser?.runtime?.getURL
  const query = browser?.tabs?.query
  const sendMessage = browser?.runtime?.sendMessage
  return {
    send:
      typeof sendMessage === 'function'
        ? (message: unknown) => sendMessage.call(browser?.runtime, message)
        : null,
    permissions: permissionsApi(),
    activeTab:
      typeof query === 'function'
        ? async () => {
            const tabs = await query.call(browser?.tabs, { active: true, currentWindow: true })
            return Array.isArray(tabs) && tabs.length > 0 ? tabs[0] : null
          }
        : null,
    family: cardFamily(typeof getURL === 'function' ? (path: string) => getURL.call(browser?.runtime, path) : null),
  }
}

/** One element's text, and nothing when the markup does not carry it. */
function setText(doc: Document, id: string, text: string): void {
  const element = doc.getElementById(id)
  if (element !== null) element.textContent = text
}

/** One element shown or hidden, and nothing when the markup does not carry it. */
function setShown(doc: Document, id: string, shown: boolean): void {
  const element = doc.getElementById(id)
  if (element !== null) element.hidden = !shown
}

/** The card, as the markup draws it: two faces, one status line, one error line, and (T265) the page the room is on. */
export function paintCard(doc: Document, state: CardState): void {
  setText(doc, 'version', versionLine(version))
  setShown(doc, 'invite', state.face === 'invite')
  setShown(doc, 'room', state.face === 'joined')
  setText(doc, 'status', state.status)
  setText(doc, 'room-code', state.code === null ? '' : `Room ${state.code}`)
  setText(doc, 'room-members', state.face === 'joined' ? memberLine(state.memberCount) : '')
  setText(doc, 'room-tab', state.face === 'joined' && state.joinedTab ? TAB_IS_ROOMS : '')
  setShown(doc, 'room-tab', state.face === 'joined' && state.joinedTab)

  // T265: the page the room is watching, and the one row that offers its site.
  const watching = state.face === 'joined' ? state.watching : null
  const title = watching === null ? null : watching.title
  setText(doc, 'room-title', title ?? '')
  setShown(doc, 'room-title', title !== null && title !== '')
  setText(doc, 'room-page', watching === null ? '' : watching.url)
  setShown(doc, 'room-page', watching !== null)
  setText(doc, 'watch-site', watching === null ? '' : `Watch on ${watching.site}`)
  setShown(doc, 'watch-site', showsWatchRow(state))

  setText(doc, 'error', state.sentence ?? '')
  setShown(doc, 'error', state.sentence !== null)

  const invitation = doc.getElementById('invitation') as HTMLInputElement | null
  if (invitation !== null && invitation.value !== state.invitation) invitation.value = state.invitation
  const sendable = !state.busy
  for (const id of ['join', 'leave', 'watch-site']) {
    const button = doc.getElementById(id) as HTMLButtonElement | null
    if (button !== null) button.disabled = !sendable
  }
}

/**
 * The card, in the browser: the markup's presses, the background's view, and the
 * one thing a popup must do that CSS cannot - put the caret in the invitation
 * field (nothing inline, so no autofocus-only answer: an extension page's CSP
 * refuses an inline handler, and the panel's lesson (T207) is that a refusal
 * there is silent).
 */
function openCard(): void {
  const browser = (globalThis as { chrome?: BrowserLike }).chrome ?? null
  const apis = cardApis(browser)
  let state = initialCard()

  const show = (next: CardState): void => {
    state = next
    paintCard(document, state)
  }
  const press = async (step: (from: CardState) => Promise<CardState>, status: string | null): Promise<void> => {
    const before = state
    show({ ...before, busy: true, ...(status === null ? {} : { status }) })
    show(await step(before))
  }

  // The background's view, over the same port the panel opens (T257): the room's
  // code, who is in it, the page it is on, and the one sentence when the room is
  // gone or the page would not take its panel.
  //
  // T267: the port is opened once the card knows whose tab it is, and not before. A
  // view is painted only into the room's own tab (D3), and until `cardOnOpen` has
  // answered, this card cannot say whether it is that tab - so a view that arrived
  // first would either paint a room in a stranger tab's name or be thrown away by
  // that rule. It is one worker round trip, and the port opens no later than it did.
  const listen = (): void => {
    const port = browser?.runtime?.connect?.({ name: ROOM_PORT }) ?? null
    port?.onMessage?.addListener((message: unknown) => {
      if (!isViewMessage(message)) return
      const painted = cardFromView(state, message.view, apis.family)
      show(painted)
      // T265: whether the held grant already covers the page the room is on is the
      // browser's answer, so the row is settled after the view is painted - and only
      // if the view that named that page is still the one on screen.
      void settleWatching(painted, apis).then((settled) => {
        if (settled === painted || state.watching !== painted.watching) return
        show({ ...state, watching: settled.watching })
      })
    })
  }

  const invitation = document.getElementById('invitation') as HTMLInputElement | null
  invitation?.addEventListener('input', () => {
    state = setInvitation(state, invitation.value)
  })
  const form = document.getElementById('invite') as HTMLFormElement | null
  form?.addEventListener('submit', (event: Event) => {
    // Enter in the field submits the form: one press, one join, no page load.
    event.preventDefault()
    void press((from) => pressJoin(from, apis), ASKING_STATUS)
  })
  const leave = document.getElementById('leave')
  leave?.addEventListener('click', () => {
    void press((from) => pressLeave(from, apis), null)
  })
  const watch = document.getElementById('watch-site')
  watch?.addEventListener('click', () => {
    void press((from) => pressWatch(from, apis), WATCH_STATUS)
  })

  paintCard(document, state)
  invitation?.focus()
  void cardOnOpen(state, apis).then((opened) => {
    // T267: the answer speaks for the tab, so it is laid over the card rather than
    // replacing it - what the person has typed meanwhile is theirs - and the room's
    // own view is opened after it, so the room is painted once, with its tab known.
    show({ ...opened, invitation: state.invitation })
    listen()
  })
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => openCard())
  } else {
    openCard()
  }
}

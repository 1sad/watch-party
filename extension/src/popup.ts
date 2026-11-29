/**
 * The toolbar card's own page - the shell (T254) and the card itself (T259).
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
 *       verb that writes the pending record - and only then asks for the one
 *       origin. A card that dies at the prompt has lost nothing: the background
 *       finishes the join from `chrome.permissions.onAdded` (T257).
 *   D2  the prompt is the room's own site and never "all sites": the one pattern
 *       comes from `permission.ts` (`sitePattern`), the only place an invitation
 *       becomes a match pattern. Chrome keeps the port, Firefox drops it.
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
import { isViewMessage, ROOM_PORT, type RoomView } from './bridge.ts'
import {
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
 * What the card shows when it opens (T259's "after joining, the card shows the
 * room"): the background is asked whether **this** tab is the room's own, because
 * the boundary is the tab (D3) and a card in another tab is a stranger to the
 * room. A room that is live in another tab is not this card's to show or to end.
 */
export async function cardOnOpen(state: CardState, apis: CardApis): Promise<CardState> {
  const tabId = await tabIdOf(apis)
  if (tabId === null) return { ...state, tabId: null }
  const asked = await askWorker(apis, { type: 'isJoinedTab', tabId })
  if (asked === null) return { ...state, tabId, sentence: NO_ANSWER }
  if (asked.joined !== true) return { ...state, tabId, face: 'invite', joinedTab: false }
  return { ...state, tabId, face: 'joined', joinedTab: true, status: JOINED_STATUS, sentence: null }
}

/**
 * Join, in the order D2 requires.
 *
 *   1. the invitation is read by the app's own parser, through `sitePattern`
 *   2. `join` names this tab, and the **background writes the pending join** -
 *      so a card Chrome closes at its prompt leaves a join the worker finishes
 *   3. only then is the browser asked for that one origin
 *   4. a refused grant ends the join it started, and says why in one sentence
 *
 * The card does not send a second verb after a granted ask: the background's
 * `permissions.onAdded` is the finisher (D2, T257), and it moves the tab with the
 * room's page. Re-pressing Join for a room this tab already holds does nothing.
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

  // Step 3: one origin, and it is the room's own site (D2).
  const answer = await requestSite(apis.permissions, reading.pattern)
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
 * background's own sentence (`LEAVE_SITE_HELD`), and it is the error line.
 */
export async function pressLeave(state: CardState, apis: CardApis): Promise<CardState> {
  if (state.busy) return state
  const tabId = state.tabId ?? (await tabIdOf(apis))
  if (tabId === null) return { ...state, sentence: NO_TAB }
  const asked = await askWorker(apis, { type: 'leave', tabId })
  if (asked === null) return { ...state, tabId, sentence: NO_ANSWER }
  if (asked.ok !== true) {
    return { ...state, tabId, sentence: typeof asked.sentence === 'string' ? asked.sentence : NO_ANSWER }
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
 * The background's view, as the card's state (T257's port, the same one the
 * panel reads).
 *
 * A room that is gone says why in `view.sentence` - `UNREACHABLE_ROOM`, the app's
 * own line - and the card goes back to its invitation with that one sentence.
 * A view with nothing joined and no sentence is the moment between the press and
 * the first `seated`: it is not a reason to take the room away from the person
 * who just pressed Join, and it is not a reason to wipe the sentence a refused
 * grant has just written either.
 */
export function cardFromView(state: CardState, view: RoomView): CardState {
  const sentence = typeof view.sentence === 'string' ? view.sentence : null
  if (!view.joined) {
    if (sentence === null) return state
    return { ...state, face: 'invite', joinedTab: false, code: null, memberCount: 0, sentence }
  }
  return {
    ...state,
    face: 'joined',
    code: typeof view.code === 'string' ? view.code : state.code,
    memberCount: typeof view.memberCount === 'number' ? view.memberCount : 0,
    status: JOINED_STATUS,
    sentence,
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

/** The card, as the markup draws it: two faces, one status line, one error line. */
export function paintCard(doc: Document, state: CardState): void {
  setText(doc, 'version', versionLine(version))
  setShown(doc, 'invite', state.face === 'invite')
  setShown(doc, 'room', state.face === 'joined')
  setText(doc, 'status', state.status)
  setText(doc, 'room-code', state.code === null ? '' : `Room ${state.code}`)
  setText(doc, 'room-members', state.face === 'joined' ? memberLine(state.memberCount) : '')
  setText(doc, 'room-tab', state.face === 'joined' && state.joinedTab ? TAB_IS_ROOMS : '')
  setShown(doc, 'room-tab', state.face === 'joined' && state.joinedTab)
  setText(doc, 'error', state.sentence ?? '')
  setShown(doc, 'error', state.sentence !== null)

  const invitation = doc.getElementById('invitation') as HTMLInputElement | null
  if (invitation !== null && invitation.value !== state.invitation) invitation.value = state.invitation
  const sendable = !state.busy
  const join = doc.getElementById('join') as HTMLButtonElement | null
  if (join !== null) join.disabled = !sendable
  const leave = doc.getElementById('leave') as HTMLButtonElement | null
  if (leave !== null) leave.disabled = !sendable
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
  // code, who is in it, and the one sentence when the room is gone.
  const port = browser?.runtime?.connect?.({ name: ROOM_PORT }) ?? null
  port?.onMessage?.addListener((message: unknown) => {
    if (isViewMessage(message)) show(cardFromView(state, message.view))
  })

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

  paintCard(document, state)
  invitation?.focus()
  void cardOnOpen(state, apis).then(show)
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => openCard())
  } else {
    openCard()
  }
}

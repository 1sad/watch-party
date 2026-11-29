/**
 * ADR-049: the room's transient lines are notices, not chat.
 *
 * A notice is a line the page raises about the person's own state - chat is
 * muted for ten seconds, the flood warning, the site's player has not caught up,
 * this window was put back - drawn between the messages and the input. It is
 * never a `ChatMessage`: it does not enter the ring buffer, it is not replayed
 * to a late joiner, and it does not scroll away with the messages.
 *
 * The decision kept here is the one a picture cannot check twice - **when the
 * line goes** - so it lives in a module a unit test can hold, the same
 * arrangement as `popup-notice.ts` and `preview.ts` in this folder. Ticket 147
 * reuses it for the put-back line, so the shape is the contract:
 *
 * - `until` is an instant on the page's own clock (`performance.now()`): the
 *   line is gone at that instant, whether or not anyone is looking. The mute is
 *   timed from the server's `retryAfterMs`, so the window the sidecar began is
 *   the window this page counts.
 * - `when` is a condition re-checked on every tick: the line **stays while it
 *   is true** and goes the first tick it is false. The condition is therefore
 *   the state the line is about, not its end - "this window is still waiting"
 *   for the sync line, "the room is still on that page" for the put-back, "no
 *   message has been accepted since" for the flood warning. A notice may carry
 *   both `until` and `when`, and is removed by whichever end arrives first.
 * - `dismiss` is the person's own end, at once. Every notice can be dismissed;
 *   nothing else on screen is a demand, so the line never becomes one.
 */

import type { PlayerReason } from '../shared/player.ts'
import { ERROR_SENTENCES } from '../shared/protocol.ts'

/**
 * R35 and ADR-031: the peer line - one line naming the site whose page tried to
 * connect directly to other computers, with the one switch that allows it. It
 * lives here because it is the same question this module answers for every other
 * line - **when it goes** - and because a picture cannot check twice that three
 * attempts are one line.
 *
 * It is not a `Notice`: its end is not a timer or a condition the person's own
 * dismiss answers, but **the host's word about the allow**, and its one action
 * sends that allow rather than dismissing the line. So it keeps its own small
 * state, with the same arrangement: a pure fold the page calls and a unit test
 * can hold, the shape `popup-notice.ts` established one refusal at a time.
 *
 * T231 keeps the host's side - it blocks, remembers, and reports once per
 * navigation - and T232b made it answer the switch (`{kind:'peerAllowed',site,
 * ok}`). So elapsed time no longer ends anything: `PEER_ALLOW_WAIT_MS` is only
 * the point at which the line stops claiming the allow is in flight and starts
 * saying the window has not answered yet. It stays either way, because the one
 * thing this line must never do is claim a site was allowed when nothing said so.
 */
export const PEER_ALLOW_WAIT_MS = 4_000

/** One blocked attempt, as the host reports it: the site, and its navigation. */
export interface PeerBlockedEvent {
  /** The site's host and port, as the guard read it (`127.0.0.1:8123`). */
  site: string
  /** The host's count of site-view navigations, so a page can name its own. */
  nav: number
}

/** The host's answer to an allow: the same site back, and whether it took. */
export interface PeerAllowedEvent {
  /** The site the allow named, as the page sent it. */
  site: string
  /** `true`: the file is written and the guard is installed again; `false`: not remembered. */
  ok: boolean
}

/** `blocked`: waiting for the press; `allowing`: sent, the host has not answered yet;
 *  `waiting`: the wait ran out and it still has not; `refused`: the host could not
 *  remember the site, so the block stays on. */
export type PeerLinePhase = 'blocked' | 'allowing' | 'waiting' | 'refused'

/** The line as it is shown: which site blocked, and what the host last said. */
export interface PeerLine {
  site: string
  nav: number
  phase: PeerLinePhase
  /** When the current phase began (this page's clock). */
  at: number
}

/** What the app view knows about peer blocks: what it already said, and the line up now. */
export interface PeerLineState {
  /** Sites this run has already pointed at, so a page that retries says nothing more. */
  said: string[]
  /** The line on screen, or `null` between blocks. */
  line: PeerLine | null
}

/** Nothing blocked yet: the state a window starts in. */
export function noPeerLine(): PeerLineState {
  return { said: [], line: null }
}

/**
 * One block folded into the state. The same object comes back when the news is
 * already on screen - the same site in the same run, whether the page tried once
 * or three times - so the caller can test identity and leave the line alone.
 */
export function notePeerBlocked(state: PeerLineState, event: PeerBlockedEvent, now: number): PeerLineState {
  if (event.site.length === 0 || state.said.includes(event.site)) return state
  return {
    said: [...state.said, event.site],
    line: { site: event.site, nav: event.nav, phase: 'blocked', at: now },
  }
}

/**
 * The switch pressed: the allow has gone to the host and nothing has come back
 * yet, so the line says so rather than claiming the site is allowed. The same
 * press is the answer to a refusal and to a window that never answered.
 */
export function peerAllowAsked(state: PeerLineState, now: number): PeerLineState {
  const line = state.line
  if (line === null || line.phase === 'allowing') return state
  return { ...state, line: { ...line, phase: 'allowing', at: now } }
}

/**
 * One tick of the line's life. `blocked` waits for the person, and every other
 * phase waits for the host. A wait that runs out stops the claim but **not the
 * line**: `allowing` becomes `waiting`, which still names the site and says the
 * window has not answered. T232b: the line never goes on elapsed time alone.
 */
export function settlePeerLine(state: PeerLineState, now: number): PeerLineState {
  const line = state.line
  if (line === null || line.phase !== 'allowing') return state
  if (now - line.at < PEER_ALLOW_WAIT_MS) return state
  return { ...state, line: { ...line, phase: 'waiting', at: now } }
}

/**
 * The host's word about the allow, which is now the line's only end. A yes
 * clears it: the file is written and the guard re-installed, so the next
 * document the site view loads is the allowed one. A no keeps the line and makes
 * it say the site could not be remembered - the block is still on, and the
 * person needs to know why their click did nothing. An answer naming another
 * site is not about this line, so it changes nothing.
 */
export function peerAllowAnswered(
  state: PeerLineState,
  event: PeerAllowedEvent,
  now: number,
): PeerLineState {
  const line = state.line
  if (line === null || line.site !== event.site) return state
  if (event.ok) return { ...state, line: null }
  return { ...state, line: { ...line, phase: 'refused', at: now } }
}

/**
 * R35's sentence. ADR-031's words, with the site named first: the difference
 * between "something wanted a peer connection" and a decision the person can
 * make. The block is the state of the page, so the line is information with one
 * switch on it, never a refusal to be argued with (ADR-031's "nothing else").
 */
export function peerSentence(site: string): string {
  return `${site} tried to connect directly to other computers, so Watch Party blocked it.`
}

/**
 * The line's sentence in the phase it is in. `waiting` says so rather than
 * vanishing (T232b), and `refused` names what failed: the allow list is a file
 * beside the app, and a file this copy cannot write leaves the block on.
 */
export function peerLineSentence(line: PeerLine): string {
  if (line.phase === 'refused') {
    return (
      `${line.site} is still blocked: this window could not remember the site, ` +
      'so the allow list it keeps beside the app could not be written.'
    )
  }
  if (line.phase === 'waiting') {
    return `${peerSentence(line.site)} The window has not answered yet.`
  }
  return peerSentence(line.site)
}

/**
 * T241b, spec §14's "The page cannot load at all" row: the site view's own line -
 * the address that would not load and the reason the engine gave, with one way
 * out, "Open in your normal browser". T241 keeps the host's side (one report per
 * address, `{kind:'siteLoadFailed',url,error,status,nav}`, and it opens the
 * address on `{kind:'openInBrowser',url}`); the page draws, as T232's split does.
 *
 * It is not a `Notice`: a notice ends on a timer or a condition, and always
 * carries a Dismiss - but dismissing this line would take away the only way out
 * of a dead address, so its one action is the way out itself. It keeps its own
 * small state instead, the arrangement the peer line above established: a pure
 * fold the page calls, and the same state object back when the news is not new,
 * so a retry of the same address is still one line.
 *
 * The end here is the one a picture cannot check twice: **the site view is no
 * longer on the failed address**. The page has no word from the host about a
 * load that worked, so the fold is given the room's page on every tick: the line
 * stays while that page is the address that failed **or** the page the report was
 * raised against (the failed navigation is the person's own preview, so it
 * completes while the room is still on the previous page - the commit that
 * follows must not take the line away), and goes the first tick the room is on
 * any other page. That is what "loading a good page afterwards" looks like from
 * here, and a room that has gone to a file (`null`) has no site view left to
 * show the error.
 */
export interface SiteLoadFailedEvent {
  /** The address the person asked for, as the host remembered it. */
  url: string
  /** The engine's own word for why (`ConnectionRefused`, `HostNameNotResolved`). */
  error: string
  /** The engine's HTTP status, `0` when the load never answered. */
  status: number
  /** The host's count of site-view navigations, so a line can name its own. */
  nav: number
}

/** The failed load as it is shown: the address, why, and the page it was raised against. */
export interface LoadFailedLine {
  url: string
  error: string
  status: number
  nav: number
  /** The room's page when the report arrived; the line stays while the room is still on it. */
  page: string | null
}

/** What the app view knows about failed loads: what it already said, and the line up now. */
export interface LoadFailedState {
  /** Addresses this run has already said would not load, so a retry says nothing more. */
  said: string[]
  /** The line on screen, or `null` between failures. */
  line: LoadFailedLine | null
}

/** Nothing failed yet: the state a window starts in. */
export function noLoadFailed(): LoadFailedState {
  return { said: [], line: null }
}

/**
 * One failed load folded into the state. `page` is the room's page at the moment
 * the report arrived - the page the site view was showing before the address that
 * failed. The same object comes back for an address already said, so a retry and
 * the host's own repeat are still one line.
 */
export function noteLoadFailed(
  state: LoadFailedState,
  event: SiteLoadFailedEvent,
  page: string | null,
): LoadFailedState {
  if (event.url.length === 0 || state.said.includes(event.url)) return state
  return {
    said: [...state.said, event.url],
    line: { url: event.url, error: event.error, status: event.status, nav: event.nav, page },
  }
}

/**
 * One tick of the line's life: it goes the first time the room is on a page that
 * is neither the address that failed nor the page it was raised against. A room
 * still on the failed address keeps the line - that is what the person is looking
 * at - and the commit of the failed address itself is not a page that loaded.
 */
export function settleLoadFailure(state: LoadFailedState, page: string | null): LoadFailedState {
  const line = state.line
  if (line === null || page === line.url || page === line.page) return state
  return { ...state, line: null }
}

/**
 * The other half of "a page loads": the site view is *sent* somewhere else while
 * the room's page stays put - Cancel takes it back to the committed page, the
 * put-back returns it there, T26 hides it for a file - so the tick above cannot
 * see it. `address` is where the site view is going, `null` when it is taken
 * away; either way the line about the address that failed goes, unless that is
 * the address being loaded again (its own retry, which the host does not repeat).
 */
export function pageLoaded(state: LoadFailedState, address: string | null): LoadFailedState {
  const line = state.line
  if (line === null || address === line.url) return state
  return { ...state, line: null }
}

/**
 * §14's sentence, with the address first and the engine's reason after it. The
 * HTTP status is added when the engine gave one, because "HTTP 404" is a reason a
 * person can act on and the engine's own name for it is not. `Unknown` is the
 * engine's word for having none (measured: `127.0.0.1:59999/` completes as
 * `error=Unknown status=0`), so the line says that rather than showing a person a
 * status name that tells them nothing.
 */
export function loadFailedSentence(line: LoadFailedLine): string {
  const reason =
    line.status > 0
      ? line.error.length > 0
        ? `${line.error} (HTTP ${line.status})`
        : `HTTP ${line.status}`
      : line.error.length > 0 && line.error !== 'Unknown'
        ? line.error
        : 'the browser engine gave no reason'
  return `This window could not load ${line.url}: ${reason}.`
}

/** One line between the messages and the input. */
export interface Notice {
  /** Stable name for this line (`mute`, `flood`, `align`, `putback`): raising
   *  it again replaces it rather than stacking a second copy. */
  id: string
  /** The sentence as shown; ASCII is not required, the page renders it. */
  text: string
  /** Gone at this instant (the page's clock), or never, when absent. */
  until?: number
  /** Gone the first tick this returns false, or never, when absent. */
  when?: () => boolean
}

/**
 * One notice raised. A notice already on screen under the same `id` is replaced
 * in place - the news is the sentence, not a count - so a condition that fires
 * twice an evening cannot leave two lines saying the same thing.
 */
export function raiseNotice(list: Notice[], notice: Notice): Notice[] {
  const at = list.findIndex((entry) => entry.id === notice.id)
  if (at === -1) return [...list, notice]
  const next = list.slice()
  next[at] = notice
  return next
}

/** The person's dismiss: the line with this id is gone now, and only it. */
export function dismissNotice(list: Notice[], id: string): Notice[] {
  if (!list.some((entry) => entry.id === id)) return list
  return list.filter((entry) => entry.id !== id)
}

/**
 * One tick of the lifetime: every notice whose end has arrived is dropped. The
 * same array comes back when nothing ended, so the caller can leave the DOM (and
 * the person's scroll position) exactly where it is.
 */
export function reapNotices(list: Notice[], now: number): Notice[] {
  const kept = list.filter(
    (entry) =>
      (entry.until === undefined || now < entry.until) && (entry.when === undefined || entry.when()),
  )
  return kept.length === list.length ? list : kept
}

/**
 * R33 and §14: a refused press says why.
 *
 * A member without control who presses the site's or the file player's own
 * pause is refused by the room (`not_controller`) and the picture is put back,
 * so the person is looking at a film that ignored them. §14's row gives the
 * words: the controller's own name - "only Sam can change this" - rather than the
 * generic sentence the front door keeps for the same code. It is a notice, not a
 * `ChatMessage` (ADR-049): it is about this person's own press, it is not
 * replayed to a late joiner, and the room's log stays the room's.
 *
 * The two decisions a picture cannot check twice live here, as the header asks:
 * **whose name** the sentence carries, and **when it is the same press again**.
 * The room can refuse a command and the report that travelled with it, and one
 * gesture must not raise two lines.
 *
 * T240's other half - a control the page draws says the same sentence in its
 * `title` and its accessible name, so the line is not the only place the reason
 * lives - is drawn in `Player.svelte`, which this ticket does not touch.
 * `refusalSentence()` is the one home for those words when it is.
 */
export const REFUSAL_NOTICE_ID = 'refusal'

/** How long the line stays: long enough to read while the picture is put back,
 *  which itself is immediate. Nothing else ends it; the person may dismiss it. */
export const REFUSAL_NOTICE_MS = 6_000

/** One press's refusals land well inside this of each other; a second press comes
 *  after it. Inside the window the sentence is already up and is not raised again. */
export const REFUSAL_REPEAT_MS = 1_000

/**
 * §14's sentence with the controller named. `null` is a page that does not know
 * who holds control - a room whose `controllers` named nobody this window could
 * read - and then the generic words for the same code are honest rather than
 * inventing a name (R33's "a clear reason" is about the reason, not the name).
 */
export function refusalSentence(name: string | null): string {
  if (name === null || name.trim().length === 0) return ERROR_SENTENCES.not_controller
  return `Only ${name} can change this.`
}

/**
 * One `not_controller` folded in. `saidAt` is when this page last raised the line
 * (`null` before the first); a refusal inside `REFUSAL_REPEAT_MS` of it is the
 * same press answered twice and returns `null`, so the line is said once per
 * press. The caller stores `now` as the new `saidAt` whenever this is not `null`.
 */
export function refusalNotice(
  saidAt: number | null,
  name: string | null,
  now: number,
): Notice | null {
  if (saidAt !== null && now < saidAt + REFUSAL_REPEAT_MS) return null
  return { id: REFUSAL_NOTICE_ID, text: refusalSentence(name), until: now + REFUSAL_NOTICE_MS }
}

/**
 * T242, `spec.md` §14's "The page's player is replaced by the site mid-film" row:
 * the realign says so. ADR-029 rule 1 makes every player a follower, so a site
 * that rebuilds its own player mid-film - a mirror switch, an episode change, a
 * quality reload - is put back on the room's position instead of restarting at 0.
 * T238's row 7 measured that happening on `probe-swap.html` (`{"now":"now 6.38",
 * "t":6.5,"paused":false}`) and `sentence: null` with it: the realign lands
 * silently. This is the row's words, drawn in the notice slot (ADR-049), never
 * chat - it is about this window's own picture, and a late joiner has nothing to
 * be told.
 *
 * The two decisions a picture cannot check twice live here, as the header asks:
 *
 * - **which election is a replacement.** `replaced`, `removed` and `outscored`
 *   put a *new* element where the page was already playing one, which is
 *   ADR-029's rebuilt player. `appeared` is the page's first player - a page load
 *   or a commit, where the slot was empty and there is nothing to reconnect to -
 *   and `null` is an ordinary report. A room seek never reaches this decision at
 *   all: the plan for one is `planFromState`, not the follower step, so a page
 *   that obeys a seek stays silent.
 * - **when the line goes.** Two ends, whichever arrives first: the landing, which
 *   is `waiting()` turning false - the page answers it from the replaced player's
 *   first report *after* it is back on the room's position - and its own short
 *   stretch for a site that never answers. So a realign that lands inside a
 *   report is a blink, and one the site ignores does not outlive the fault.
 */
export const RECONNECT_NOTICE_ID = 'reconnect'

/** §14's words, as the row gives them. */
export const RECONNECT_SENTENCE = 'Reconnecting to the player.'

/** How long the line stays when the replacement never reports again: long enough
 *  to be read over the picture, short enough not to outlive the wait it names. */
export const RECONNECT_NOTICE_MS = 4_000

/**
 * Whether this election is the site replacing a player the page already had. The
 * three reasons left out are a page's first player (`appeared`) and "nothing
 * changed" (`null`), and neither is a replaced player.
 */
export function replacedPlayer(reason: PlayerReason | null): boolean {
  return reason === 'replaced' || reason === 'removed' || reason === 'outscored'
}

/**
 * The line for one replacement, gone by whichever end comes first. `waiting` is
 * the realign itself: true until the new element reports from the room's
 * position. Raising it again replaces the line under the same id, so a site that
 * rebuilds its player twice running still says so once.
 */
export function reconnectNotice(now: number, waiting: () => boolean): Notice {
  return {
    id: RECONNECT_NOTICE_ID,
    text: RECONNECT_SENTENCE,
    until: now + RECONNECT_NOTICE_MS,
    when: waiting,
  }
}

/**
 * T251, `spec.md` §14 row 4 (R22, ADR-061): the room moved, and every window says
 * one line about it.
 *
 * The decision here is the one the frames make hard, and the reason this is a
 * function rather than two lines in `apply()`: a transfer **re-seats every window
 * through a `welcome`**, and that welcome is sent with the transfer's own
 * `authorityChanged` right behind it (`socket.ts`'s `seatConnection`), so the
 * holder the welcome writes in `authorityMemberId` is *already* the new one by the
 * time the frame arrives. A rule that compares the frame against what the window
 * believes therefore finds nothing new in exactly the case the line exists for:
 * T248's "the same holder again is not news" made the transfer silent in every
 * window, the new host's included. So the question is not "is this the holder I
 * know" but "what moved": the window's belief **before** the welcome that
 * re-seated it, and its belief right now.
 *
 * The three shapes the ticket names, and the two more the frames can produce:
 *
 * - **this window is the new holder**: "You have the room now" (row 4's words for
 *   the new host).
 * - **another seat is**: "<name> has the room now" (row 4's words for the others).
 * - **a seat that was demoted rather than promoted**: no line here. The room's own
 *   sentence for it is §14 row 5's "Someone else has the room", and the `welcome`
 *   that re-seated it has already said it (T248) - this frame must not overwrite it
 *   with "<name> has the room now", which is T248's whole target.
 * - **a first seat**: no line. A window landing in a room whose transfer happened
 *   before it arrived is told who holds the room by the frame that sent it - it did
 *   not see a room change hands, and saying so would be inventing news.
 * - **a frame that corrects this window's own belief** - a step-down's word, sent
 *   before the close that re-dials the window (T247d) - is news by construction: the
 *   seat whose room it was reads §14 row 5's sentence, anyone else row 4's.
 */

/** §14 row 4's words for the window that now holds the room. */
export const TRANSFER_PROMOTED_SENTENCE = 'You have the room now'

/** §14 row 5's words for the seat the room was (T248): not "X has the room now". */
export const TRANSFER_DEMOTED_SENTENCE = 'Someone else has the room'

/** One `authorityChanged` frame, read against what this window knew (T251). */
export interface AuthorityMove {
  /** The frame's new holder. */
  holderId: string
  /** This window's own seat; `null` before its first `welcome`. */
  selfId: string | null
  /** Who this window believed held the room when the frame arrived. */
  believedId: string | null
  /**
   * Who it believed before the `welcome` that re-seated it, when this frame is the
   * one that came with that welcome; `null` when no welcome came between them.
   */
  beforeWelcomeId: string | null
  /** The new holder's roster name, or `null` when this window cannot read the row. */
  holderName: string | null
}

/** §14 row 4's line for one frame, or `null` when this window has nothing to say. */
export function authorityLine(move: AuthorityMove): string | null {
  const mine = (id: string | null): boolean => id !== null && id === move.selfId
  const named = (): string => `${move.holderName ?? 'Another window'} has the room now`
  if (move.holderId !== move.believedId) {
    // The frame corrects this window's own belief - the step-down's word, before
    // the close that re-dials it.
    if (mine(move.believedId)) return TRANSFER_DEMOTED_SENTENCE
    return mine(move.holderId) ? TRANSFER_PROMOTED_SENTENCE : named()
  }
  // The welcome already carried this holder, so the news is the move between the
  // window's two beliefs.
  if (move.beforeWelcomeId === null) return null
  if (mine(move.beforeWelcomeId)) return null
  if (mine(move.holderId)) return TRANSFER_PROMOTED_SENTENCE
  if (move.holderId === move.beforeWelcomeId) return null
  return named()
}

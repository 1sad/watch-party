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

/**
 * R35 and ADR-031: the peer line - one line naming the site whose page tried to
 * connect directly to other computers, with the one switch that allows it. It
 * lives here because it is the same question this module answers for every other
 * line - **when it goes** - and because a picture cannot check twice that three
 * attempts are one line.
 *
 * It is not a `Notice`: its end is not a timer or a condition the person's own
 * dismiss answers, but the host's confirmation of an allow, and its one action
 * sends that allow rather than dismissing the line. So it keeps its own small
 * state, with the same arrangement: a pure fold the page calls and a unit test
 * can hold, the shape `popup-notice.ts` established one refusal at a time.
 *
 * T231 already keeps the host's side: it blocks, remembers, and reports once per
 * navigation. This module only decides what the app view says back.
 */
export const PEER_ALLOW_WAIT_MS = 4_000

/** One blocked attempt, as the host reports it: the site, and its navigation. */
export interface PeerBlockedEvent {
  /** The site's host and port, as the guard read it (`127.0.0.1:8123`). */
  site: string
  /** The host's count of site-view navigations, so a page can name its own. */
  nav: number
}

/** The line as it is shown: which site blocked, and whether the switch was pressed. */
export interface PeerLine {
  site: string
  nav: number
  /** `blocked`: waiting for the press; `allowing`: sent, not yet answered. */
  phase: 'blocked' | 'allowing'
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
 * yet, so the line says so rather than claiming the site is allowed.
 */
export function peerAllowAsked(state: PeerLineState, now: number): PeerLineState {
  const line = state.line
  if (line === null || line.phase === 'allowing') return state
  return { ...state, line: { ...line, phase: 'allowing', at: now } }
}

/**
 * One tick of the line's life. `blocked` waits for the person. `allowing` waits
 * for the host: T231's host answers an allow with no message of its own, so the
 * page gives the answer `PEER_ALLOW_WAIT_MS` to arrive and then drops the line -
 * it never turns into "allowed", because nothing confirmed it. The site is kept
 * in `said` either way, so a page that keeps trying is not a second line.
 */
export function settlePeerLine(state: PeerLineState, now: number): PeerLineState {
  const line = state.line
  if (line === null || line.phase !== 'allowing') return state
  if (now - line.at < PEER_ALLOW_WAIT_MS) return state
  return { ...state, line: null }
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

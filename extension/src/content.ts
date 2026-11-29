/**
 * The page half of the add-on (T205, T206).
 *
 * D4: every frame runs the bridge and the top frame owns the panel, and the one
 * thing a tool can read without knowing what the add-on looks at is one
 * attribute on the top document - `document.documentElement.dataset.wpAddon`.
 * `scripts/cdp.mjs eval <id> "document.documentElement.dataset.wpAddon"` is how
 * the live check reads it, and it must print the version from `package.json`.
 *
 * T206 adds the second read: `dataset.wpAddonFilm`, `JSON.stringify` of the
 * elected film - `{ src, frameHref, duration, readyState }` - or the string
 * `null` when the page has no player. It is the proof R58 asks for: on a site
 * whose film is in a cross-origin frame, the read names that frame, not this one.
 *
 * What goes on the wire between frames is `window.postMessage` to the top
 * window: no socket, no request, nothing leaving the machine (the safety line in
 * the ticket). The route is chosen because a content script cannot reach across
 * an origin, while a cross-origin postMessage is exactly the channel a browser
 * gives two frames of the same tab.
 *
 * T207 adds the panel: one host element in the top document, one shadow root,
 * one constructed stylesheet (never a `<style>` element - a strict page CSP
 * blocks inline styles without saying so), the room's chat as a list, an input
 * and a Send button. It keeps its own keyboard: one capture listener per key
 * event on `window` (T211b - `keys.ts`), so a page that binds a letter, space or
 * an arrow on `window` or `document` in either phase never sees a message being
 * typed (R19). The panel takes no focus on load; a click is what focuses the
 * input.
 *
 * T208 makes the panel the way into a room (D5: no toolbar popup, the panel is
 * the door). It gains a join box - paste the room's link, type a name, press
 * Join - and the link is read by the app's own parser, `src/ui/join.ts`, never a
 * copy of it. The panel itself still holds no socket: it opens one long-lived
 * `Port` to the background (D3), sends two verbs (join, say something) and is
 * painted from the whole `RoomView` the background answers with. A refusal is
 * printed from the app's own table - `ERROR_SENTENCES[error.code]` - so the
 * add-on never invents a sentence of its own.
 *
 * T209 adds the third verb, `report`: while the film plays, the frame that owns
 * the elected element sends §5's measurement every `REPORT_INTERVAL_MS` (the
 * app's own constant, imported by `report.ts`). The election is the top frame's,
 * so it tells each frame whether the winner is its own (`ELECTED_KIND`), and
 * exactly one sender on the page holds an element. `dataset.wpAddonSent` counts
 * those report frames and nothing else - not the clock's pings - and is written
 * on the top document from the background's own count, so the live check reads
 * a value rather than believing one.
 *
 * T210 adds the other direction: the frame that holds the elected element obeys
 * the room (`obey.ts`). The background relays the room's `state` and `nudge`
 * frames to every page with the clock estimate, and only the frame the top
 * document named acts on them - the same signal that picks the one sender, so
 * one element is ever moved. A press the echo set does not claim is handed back
 * as one immediate `report` (a measurement, never a command: D1a).
 *
 * T211 keeps the panel where it can be seen and keeps its presses its own: on
 * `fullscreenchange` the host moves into `document.fullscreenElement` and back
 * home on exit (only the fullscreen element's subtree renders), and
 * `pointerdown`/`mousedown`/`click`/`dblclick`/`wheel`/touch are stopped on the
 * host as they leave it, so reading the chat cannot pause or seek the film
 * (R19's other half). `dataset.wpAddonFullscreen` reads `off` | `in` |
 * `unpainted` on the top document, so a check can see which of the three it got.
 *
 * T211b closes the hole T207 left in the keyboard guard: the stop moved from the
 * shadow container and the input to one capture listener per key type on
 * `window` (`keys.ts`), which is first on a key event's path. Enter-to-send and
 * Escape-to-collapse live in that same listener, before the stop, because a stop
 * at `window` runs before any handler on the input itself.
 *
 * T219 is `§10.6`'s self-healing item: a page that moves between episodes by
 * replacing what the document element holds takes the host with it, and the
 * panel disappears without a word. One interval, `HOST_CHECK_INTERVAL_MS`, asks
 * `ensureHostHome` (`panel.ts`) whether the host is still there and moves it
 * back when it is not - the same element, so never a second panel, and the
 * remembered position comes with it. A page that replaces only `document.body`
 * needs none of this: the host is the document element's child, not the body's.
 *
 * T223 is ADR-059's first half and amends D4: the panel is drawn **where the
 * film is fullscreen**, which for the owner's site is the player's cross-origin
 * iframe - a document this one cannot reach. Every frame runs this script, so
 * every frame can answer one question about itself (`ownsFullscreen`: does the
 * fullscreen element this document holds paint children?) and report it to the
 * background, which names exactly one panel home and tells every frame. The
 * frame that is named builds its own panel here, in its own document, painted
 * over its own port; the top document's panel leaves the page for that time and
 * comes back with the position and the unread count it had (a message that
 * arrives meanwhile is counted, not lost). A page that fullscreens the top
 * document's own element is the top document's claim, so nothing moves - that
 * is the fixture's old behaviour, unchanged.
 *
 * T264 makes one document's half idempotent: Join, Leave, Join again in the same
 * tab injects this script a second time, and the second boot reads the marks T258
 * writes (`bootStep`). A live boot means nothing is added - the panel, the key
 * listeners, the port and the poll are already there - a live boot whose panel a
 * page took away draws that panel again and nothing else, and Leave deletes the
 * marks so the next join starts clean.
 */
import { electFilm, type ElectedFilm, type FrameVideos, type FrameVideo } from './election.ts'
import {
  clampPosition,
  defaultPosition,
  drawsPanel,
  ensureHostHome,
  entryFocused,
  FALLBACK_SIZE,
  hostHomeOf,
  JOIN_FROM_ICON,
  minimalMessages,
  MINIMAL_MAX,
  newMessagesSince,
  resolvePosition,
  shouldStepBack,
  STEP_BACK_MS,
  storageKey,
  storedPosition,
  type FullscreenClaim,
  type PanelMode,
  type PanelPosition,
  type PanelSize,
  type Viewport,
} from './panel.ts'
import { PLAYER_REPORT_TTL_MS, reportIsNewer, type FrameReport } from '../../src/shared/player.ts'
import {
  GateAnswer,
  isGateMessage,
  isPanelHomeMessage,
  isPinMessage,
  isReportsMessage,
  isRoomFrameMessage,
  isSnapshotMessage,
  isViewMessage,
  ROOM_PORT,
  type RoomView,
} from './bridge.ts'
import { ReportSender } from './report.ts'
import { ObeyPlayer } from './obey.ts'
import { installKeyGuard, innerTarget, pathHasHost } from './keys.ts'

// Stamped in by `scripts/build-addon.mjs` from package.json, so the marker and
// the manifest never carry two different versions.
declare const __WP_ADDON_VERSION__: string

/**
 * The version the build stamped in. The fallback keeps this module importable
 * by `node --test` and by a future unit test that runs no bundler (D2).
 */
export const version: string = typeof __WP_ADDON_VERSION__ === 'string' ? __WP_ADDON_VERSION__ : '0.0.0'

/** The one message shape a frame posts to the top window (D4). */
export const CANDIDATES_KIND = 'wpAddonFilm:candidates'

/**
 * How often a frame looks for the film and posts what it sees: section 10.1's
 * "about 1 s", which is the poll. The room's own cadence is different and is the
 * app's constant (`REPORT_INTERVAL_MS`, 3 s, imported by `report.ts`).
 */
export const POLL_INTERVAL_MS = 1000

/**
 * How often the panel checks that its host is still in the document (T219,
 * `§10.6`'s self-healing item): **500 ms**.
 *
 * Half a second rather than a second because the ticket asks the panel back
 * "within a second" and a 1 s interval would spend the whole of that bound
 * waiting; half of it leaves the repair a full interval of slack. Why that costs
 * nothing measurable: each tick is one `Node.contains` walk up the host's own
 * ancestor chain - no query, no layout, no allocation, no style read - twice a
 * second, and the interval is **cleared** while the document is hidden rather
 * than merely skipped, so a tab in the background runs no timer at all. There is
 * nothing to poll on a page that has not swapped its document element, and the
 * page's own poll (`POLL_INTERVAL_MS`) is already ten times the work.
 */
export const HOST_CHECK_INTERVAL_MS = 500

/**
 * This document's own identity (T213): random per document, never reused, so a
 * frame that reloads is a **new** reporter rather than the old one with a small
 * count. The token `src/shared/player.ts` calls `doc`, and the reason it needs
 * one is the same: the reloaded document's count starts again at 1.
 */
export function documentToken(random: () => number = Math.random): string {
  return `${Date.now().toString(36)}-${Math.floor(random() * 0x100000000).toString(36)}`
}

/** This document's token, fixed for the life of the document. */
export const DOCUMENT_TOKEN = documentToken()

/** How many reports this document has posted; it restarts with the document. */
let reportSeq = 0

/** What a frame posts. Deliberately only what the election reads. */
export interface CandidatesMessage {
  kind: typeof CANDIDATES_KIND
  frameHref: string
  /** Which document of that frame reports (T213): a reload is a different `doc`. */
  doc: string
  /** That document's own count, from 1. Only `doc` can tell a reload from a gap. */
  seq: number
  candidates: FrameVideo[]
}

/**
 * Every `<video>` this document can see, in DOM order, **open shadow roots
 * included**: a site's player is often a component whose film lives one shadow
 * root down, where `document.querySelectorAll('video')` does not look.
 */
export function videosIn(root: Document | ShadowRoot): HTMLVideoElement[] {
  const found: HTMLVideoElement[] = []
  for (const video of root.querySelectorAll('video')) found.push(video)
  for (const element of root.querySelectorAll('*')) {
    // Open only: a closed root is unreachable from any script, ours included.
    if (element.shadowRoot !== null) found.push(...videosIn(element.shadowRoot))
  }
  return found
}

/** One element as the election's candidate. Field for field with the app's own bridge. */
export function describeVideo(video: HTMLVideoElement): FrameVideo {
  const box = typeof video.getBoundingClientRect === 'function' ? video.getBoundingClientRect() : null
  const readyState = Number(video.readyState)
  const rawDuration = Number(video.duration)
  return {
    src: video.currentSrc || video.src || '',
    // A live stream's duration is Infinity and JSON has no number for it; 0 is
    // the same "no duration yet" the app's bridge reports.
    duration: Number.isFinite(rawDuration) ? rawDuration : 0,
    readyState: Number.isFinite(readyState) ? readyState : 0,
    muted: video.muted === true,
    width: box === null ? 0 : Math.max(0, Math.round(box.width)),
    height: box === null ? 0 : Math.max(0, Math.round(box.height)),
    // Section 10.1's last criterion: what is actually playing, not merely loaded.
    playing: video.paused === false && video.ended !== true && readyState > 2,
  }
}

/** What this frame can see right now. */
export function describeFrame(root: Document | ShadowRoot = document): FrameVideo[] {
  return videosIn(root).map(describeVideo)
}

/** Set the attribute the live check reads. Idempotent: it writes one string. */
export function boot(addonVersion: string = version): void {
  document.documentElement.dataset.wpAddon = addonVersion
}

/**
 * The top document's memory of what each frame last said. `at` is this clock,
 * so a frame that stops reporting stops holding the election after
 * `PLAYER_REPORT_TTL_MS` - the same expiry the app's own election uses. `source`
 * is how the top frame answers that frame: a cross-origin frame can be posted
 * to, even though its document cannot be read. `doc`/`seq` are that frame's
 * document and count (`src/shared/player.ts`), so a reload is recognisable.
 */
type FrameMemory = {
  frameHref: string
  doc: string
  seq: number
  candidates: FrameVideo[]
  at: number
  source: Window | null
}

/**
 * The top frame's word to the frames (T209): which frame holds the elected film,
 * and its source. A frame that is told its own href is the elected one reports;
 * every other frame reports nothing. `frameHref` null means the page has no film
 * at all, so a frame that was the winner lets go of it.
 */
export const ELECTED_KIND = 'wpAddonFilm:elected'

export interface ElectedMessage {
  kind: typeof ELECTED_KIND
  frameHref: string | null
  src: string | null
}

/** Shape check for what arrives on a frame's `message` event. */
export function isElectedMessage(data: unknown): data is ElectedMessage {
  if (typeof data !== 'object' || data === null) return false
  const message = data as { kind?: unknown; frameHref?: unknown; src?: unknown }
  if (message.kind !== ELECTED_KIND) return false
  if (message.frameHref !== null && typeof message.frameHref !== 'string') return false
  return message.src === null || typeof message.src === 'string'
}

/** The element in this document with this source, or null: what a report reads. */
export function videoFor(src: string): HTMLVideoElement | null {
  if (src === '') return null
  return videosIn(document).find((video) => video.currentSrc === src || video.src === src) ?? null
}

/**
 * The top frame's side: records each frame's list, elects, and writes the one
 * attribute (D4). The top document's own list is kept separately so it is
 * always index 0 - the tie-break's "shallower frame".
 */
export class FilmReporter {
  private readonly frames = new Map<string, FrameMemory>()
  private own: FrameVideo[] = []
  private written: string | null = null

  /** T209: told once per change of winner, so one frame's sender follows it. */
  onWinner: ((winner: ElectedFilm | null) => void) | null = null

  /** The election as last written: what a frame whose document is new must hear. */
  private winner: ElectedFilm | null = null

  /** Record the top document's own candidates: depth 0. */
  reportOwn(candidates: FrameVideo[]): void {
    this.own = candidates
    this.elect()
  }

  /**
   * Record a frame's report (`CandidatesMessage`), keyed by its own href.
   *
   * T213: the election is one merged string, so it does not move when a frame
   * reloads on the same URL with the same plain-file source - the reloaded
   * document reports the same candidates the old one did. But it has **no
   * listener** (its predecessor is gone), so it never heard the "you are
   * elected" message and would report and obey nothing for the rest of the
   * session. `reportIsNewer` (imported, not copied) says a different `doc` is
   * news whatever its count says; that news is answered by telling the frame
   * again even though the election did not change.
   */
  report(message: CandidatesMessage, source: Window | null = null, now: number = Date.now()): void {
    if (typeof message.frameHref !== 'string' || !Array.isArray(message.candidates)) return
    const doc = typeof message.doc === 'string' ? message.doc : ''
    const seq = typeof message.seq === 'number' && Number.isFinite(message.seq) ? message.seq : 0
    const previous = this.frames.get(message.frameHref)
    // `reportIsNewer` is written for the room's `FrameReport`; the two fields it
    // reads are exactly what a frame's memory keeps, so it is handed that shape.
    if (previous !== undefined && !reportIsNewer(previous as unknown as FrameReport, { doc, seq })) return
    this.frames.set(message.frameHref, {
      frameHref: message.frameHref,
      doc,
      seq,
      candidates: message.candidates,
      at: now,
      source,
    })
    const moved = this.elect(now)
    if (!moved && (previous === undefined || previous.doc !== doc)) this.announce(source)
  }

  /** The frames still worth counting, shallowest first, the top one included. */
  liveFrames(now: number = Date.now()): FrameVideos[] {
    for (const [href, frame] of this.frames) {
      if (now - frame.at > PLAYER_REPORT_TTL_MS) this.frames.delete(href)
    }
    const lists: FrameVideos[] = [{ frameHref: location.href, candidates: this.own }]
    for (const frame of this.frames.values()) {
      lists.push({ frameHref: frame.frameHref, candidates: frame.candidates })
    }
    return lists
  }

  /**
   * Elect and write the attribute. A string comparison keeps the write to the
   * instant the winner changes - the interval is the poll, not a change.
   * Returns whether the election moved (and the frames were told).
   */
  elect(now: number = Date.now()): boolean {
    const winner = electFilm(this.liveFrames(now))
    const next = JSON.stringify(winner)
    if (next === this.written) return false
    this.written = next
    this.winner = winner
    document.documentElement.dataset.wpAddonFilm = next
    this.onWinner?.(winner)
    this.broadcast(winner)
    return true
  }

  /** The one message a frame is sent, winner or not. */
  private electedMessage(winner: ElectedFilm | null): ElectedMessage {
    return {
      kind: ELECTED_KIND,
      frameHref: winner === null ? null : winner.frameHref,
      src: winner === null ? null : winner.src,
    }
  }

  /** Tell every frame that has spoken which film won, so one of them reports it. */
  private broadcast(winner: ElectedFilm | null): void {
    const message = this.electedMessage(winner)
    for (const frame of this.frames.values()) {
      this.post(frame.source, message)
    }
  }

  /**
   * Tell one frame the election again (T213). Sent when that frame's document is
   * new: it has just started listening, so a message sent before it existed is
   * not an answer it can have. Only that frame is written to, so a frame that
   * keeps reporting the same film is still told once.
   */
  private announce(source: Window | null): void {
    if (this.winner === null) return
    this.post(source, this.electedMessage(this.winner))
  }

  private post(source: Window | null, message: ElectedMessage): void {
    if (source === null) return
    try {
      source.postMessage(message, '*')
    } catch (error) {
      // A frame the page sandboxed away: it simply never reports.
    }
  }
}

/** Whether this window is the top document. Comparing references is allowed cross-origin. */
export function isTopFrame(win: Window = window): boolean {
  try {
    return win.top === win
  } catch (error) {
    // A frame whose hierarchy the page hides is not the top document.
    return false
  }
}

/**
 * One frame's report to the top window: cross-origin included, so `'*'`.
 * `doc`/`seq` name this document (T213): the top frame re-answers a frame whose
 * document it has not heard from, which is the only way a reloaded one learns it
 * still holds the election.
 */
export function postCandidates(top: Window | null = window.top, href: string = location.href): void {
  if (top === null) return
  reportSeq += 1
  const message: CandidatesMessage = {
    kind: CANDIDATES_KIND,
    frameHref: href,
    doc: DOCUMENT_TOKEN,
    seq: reportSeq,
    candidates: describeFrame(),
  }
  try {
    top.postMessage(message, '*')
  } catch (error) {
    // A frame the page has sandboxed without scripts may still throw here; the
    // film simply has no report this tick.
  }
}

/** Shape check for what arrives on the top frame's `message` event. */
export function isCandidatesMessage(data: unknown): data is CandidatesMessage {
  if (typeof data !== 'object' || data === null) return false
  const message = data as { kind?: unknown; frameHref?: unknown; doc?: unknown; seq?: unknown; candidates?: unknown }
  return message.kind === CANDIDATES_KIND
    && typeof message.frameHref === 'string'
    && typeof message.doc === 'string'
    && typeof message.seq === 'number'
    && Array.isArray(message.candidates)
}

/**
 * The panel's host element. A custom element name so it is greppable in a
 * page's own DOM and cannot collide with a site's `div`.
 */
export const PANEL_HOST_TAG = 'watch-party-panel'

/** How many messages the list keeps before the oldest leaves: a log, not an archive. */
export const PANEL_LIST_MAX = 50

/**
 * The press and gesture types the panel keeps for itself (T211, R19's other
 * half). A real press, a double press, a wheel turn and a touch inside the panel
 * are the panel's: reading the chat must not pause the film, and scrolling the
 * list must not seek it. `pointermove`/`pointerup` are left alone - the drag
 * that follows its own `pointerdown` needs them, and a move alone acts on
 * nothing in a player.
 */
export const SWALLOWED_INPUT_EVENTS: readonly string[] = [
  'pointerdown',
  'mousedown',
  'click',
  'dblclick',
  'wheel',
  'touchstart',
  'touchmove',
  'touchend',
]

/**
 * The tags that paint no child even when they are the fullscreen element: each
 * is a replaced element, so a panel appended to it is in the DOM and invisible
 * (the same reason `<video>` ignores the fallback content it is given).
 */
export const UNPAINTED_TAGS: ReadonlySet<string> = new Set([
  'AUDIO',
  'CANVAS',
  'EMBED',
  'IFRAME',
  'IMG',
  'OBJECT',
  'VIDEO',
])

/**
 * Where a page's fullscreen state lets the panel be seen: only the fullscreen
 * element and its descendants are rendered, so the panel has to be inside it.
 * `null` when the fullscreen element is a replaced element - then the panel has
 * nowhere visible to go and stays where it is, in the document, unseen.
 */
export function overlayParent(fullscreen: Element | null): Element | null {
  if (fullscreen === null) return null
  return UNPAINTED_TAGS.has(fullscreen.tagName) ? null : fullscreen
}

/**
 * Whether this document owns a fullscreen element that **paints children**
 * (T223, ADR-059). That is the whole of "this frame's document is where the film
 * is fullscreen": the top document's own element, or - when a site fullscreens
 * the player's iframe - the iframe's document element, which is this document in
 * the player's frame. A document whose fullscreen element is a replaced element
 * (the top document holding an `<iframe>`, a video fullscreened in place) owns
 * no home: a panel appended to it is in the DOM and invisible.
 */
export function ownsFullscreen(root: Document = document): boolean {
  return overlayParent(root.fullscreenElement) !== null
}

/**
 * What a frame tells the top document about its own panel (T223). A
 * cross-origin frame cannot be read from the top document - `cdp.mjs eval` sees
 * one document per page - so the frame says what it holds and the top document
 * carries the record in `dataset.wpAddonFramePanel`. It is a read, not a
 * mechanism: the panel is built and painted in the frame either way.
 */
export const PANEL_HERE_KIND = 'wpAddonFilm:panelHere'

/** One frame's word on how many panel hosts its own document holds (T223). */
export interface PanelHereMessage {
  kind: typeof PANEL_HERE_KIND
  frameHref: string
  doc: string
  /** The count of `PANEL_HOST_TAG` elements in **that** frame's document. */
  hosts: number
}

export function isPanelHereMessage(data: unknown): data is PanelHereMessage {
  if (typeof data !== 'object' || data === null) return false
  const message = data as { kind?: unknown; frameHref?: unknown; doc?: unknown; hosts?: unknown }
  return message.kind === PANEL_HERE_KIND
    && typeof message.frameHref === 'string'
    && typeof message.doc === 'string'
    && typeof message.hosts === 'number'
}

/**
 * The panel's whole look. One constructed stylesheet and nothing else: a
 * `<style>` element is inline style to a page's CSP, which blocks it silently,
 * and this string is adopted through `shadow.adoptedStyleSheets` instead.
 */
const PANEL_CSS = `
:host {
  all: initial;
  position: fixed;
  top: 0;
  left: 0;
  z-index: 2147483647;
  font: 13px/1.4 "Segoe UI", system-ui, -apple-system, sans-serif;
  color: #f2f3f5;
  contain: layout style;
}
/* T223: a panel another document draws paints nothing here. The all: initial
   above defeats the browser's own [hidden] rule, so this one is not optional. */
:host([hidden]) { display: none !important; }
/* T224: the panel is translucent so the film reads through it, and the blur
   behind it keeps 13px text legible over both a bright and a dark frame. The
   text carries its own shadow for the bright case, where a blur alone is not
   enough contrast for white on a white sky. */
.wp-panel {
  box-sizing: border-box;
  width: 300px;
  height: 380px;
  display: flex;
  flex-direction: column;
  background: rgba(18, 20, 24, 0.72);
  -webkit-backdrop-filter: blur(6px);
  backdrop-filter: blur(6px);
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 10px;
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.9);
  overflow: hidden;
  transition: width 160ms ease, max-height 160ms ease, opacity 160ms ease;
}
.wp-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  background: rgba(34, 37, 44, 0.78);
  border-bottom: 1px solid rgba(255, 255, 255, 0.14);
  cursor: grab;
  user-select: none;
  touch-action: none;
}
.wp-name {
  font-weight: 600;
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wp-members {
  margin-left: auto;
  color: #9aa1ad;
  font-size: 12px;
  white-space: nowrap;
}
.wp-collapse {
  appearance: none;
  border: 0;
  background: transparent;
  color: #9aa1ad;
  font: inherit;
  font-size: 15px;
  line-height: 1;
  padding: 2px 4px;
  cursor: pointer;
  border-radius: 4px;
}
.wp-collapse:hover { background: #333843; color: #f2f3f5; }
/* T224: the pin, the panel's fourth control. Off by default, so the panel steps
   back; on, it stays whole for the session. */
.wp-pin {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: #9aa1ad;
  font: inherit;
  font-size: 11px;
  line-height: 1;
  padding: 3px 5px;
  cursor: pointer;
  border-radius: 4px;
}
.wp-pin:hover { background: #333843; color: #f2f3f5; }
:host([pinned]) .wp-pin {
  background: rgba(90, 141, 238, 0.35);
  border-color: #5a8dee;
  color: #ffffff;
}
.wp-body {
  display: flex;
  flex: 1;
  min-height: 0;
  flex-direction: column;
}
.wp-log {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  list-style: none;
  margin: 0;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.wp-msg { display: flex; gap: 6px; align-items: baseline; }
.wp-who { color: #7fd1a0; font-weight: 600; flex: none; }
.wp-what { word-break: break-word; }
.wp-send {
  display: flex;
  gap: 6px;
  padding: 8px;
  border-top: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(30, 33, 39, 0.78);
}
.wp-input {
  flex: 1;
  min-width: 0;
  box-sizing: border-box;
  background: rgba(12, 14, 18, 0.86);
  border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: 6px;
  color: #f2f3f5;
  font: inherit;
  padding: 6px 8px;
  outline: none;
}
.wp-input:focus { border-color: #5a8dee; }
.wp-sendbutton {
  appearance: none;
  border: 1px solid #5a8dee;
  background: #3b6fd4;
  color: #ffffff;
  font: inherit;
  padding: 6px 12px;
  border-radius: 6px;
  cursor: pointer;
}
.wp-sendbutton:hover { background: #4a7eea; }
/* T258 / D4: where the join box was. One line and no controls, because a join
   cannot start in the page at all - permissions.request is not a content
   script's to call, so the toolbar card is the only door. */
.wp-hint {
  display: block;
  margin: 0;
  padding: 8px 10px;
  border-top: 1px solid #3b3f48;
  background: #22252c;
  color: #b9bec8;
  font-size: 12px;
  line-height: 1.35;
}
/* The hidden attribute alone is not enough: the rule above sets display, which
   beats the user agent's own [hidden] rule. These two put it back. */
.wp-hint[hidden], .wp-send[hidden] { display: none; }
.wp-error {
  display: block;
  margin: 0;
  padding: 8px 10px 0;
  color: #ff9d9d;
  font-size: 12px;
  word-break: break-word;
}
.wp-error:empty { display: none; }
.wp-bubble {
  display: none;
  appearance: none;
  width: 46px;
  height: 46px;
  border-radius: 23px;
  border: 1px solid #5a8dee;
  background: #3b6fd4;
  color: #ffffff;
  font: inherit;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
}
:host([collapsed]) .wp-panel { display: none; }
:host([collapsed]) .wp-bubble { display: block; }
/* T224: the minimal overlay. Stepped back, the panel keeps its place and its
   newest messages and loses everything that makes it a layout: no header (so no
   name, no roster, no collapse), no entry field, no line about joining. */
:host([stepped]) .wp-panel {
  width: auto;
  max-width: 260px;
  height: auto;
  max-height: 96px;
  background: rgba(18, 20, 24, 0.55);
  opacity: 0.94;
}
:host([stepped]) .wp-head,
:host([stepped]) .wp-send,
:host([stepped]) .wp-hint,
:host([stepped]) .wp-error { display: none; }
:host([stepped]) .wp-log { padding: 7px 9px; gap: 4px; font-size: 12px; }
/* Nothing new to show: a small pill where the panel is, so there is something
   to point at. No words, because a word here would be a header again. */
.wp-ghost { display: none; width: 64px; height: 10px; border-radius: 5px; background: rgba(255, 255, 255, 0.18); margin: 0; }
:host([stepped]) .wp-ghost:not([hidden]) { display: block; }
`

/** The storage the panel's position lives in. Two calls, so a test can stand in. */
export interface PositionStore {
  read(origin: string): Promise<unknown>
  write(origin: string, position: PanelPosition): Promise<void>
}

/** The bits of `chrome.storage.local` this file uses. */
type ChromeStorageLocal = {
  get(key: string): Promise<Record<string, unknown>>
  set(items: Record<string, unknown>): Promise<void>
}

/**
 * The add-on's own storage, or null outside an extension. `chrome.storage.local`
 * works from a content script with the manifest's `storage` permission, and it
 * is not the page's: nothing a site clears can move the panel.
 */
export function chromePositionStore(): PositionStore | null {
  const api = (globalThis as { chrome?: { storage?: { local?: Partial<ChromeStorageLocal> } } }).chrome
  const local = api?.storage?.local
  if (local === undefined || typeof local.get !== 'function' || typeof local.set !== 'function') return null
  const get = local.get.bind(local)
  const set = local.set.bind(local)
  return {
    read: async (origin: string): Promise<unknown> => {
      const key = storageKey(origin)
      const found = await get(key)
      return found?.[key]
    },
    write: async (origin: string, position: PanelPosition): Promise<void> => {
      await set({ [storageKey(origin)]: storedPosition(origin, position) })
    },
  }
}

/** One message in the list. */
export interface PanelMessage {
  who: string
  text: string
}

/** What a caller can do to the panel. Everything else is its own. */
export interface PanelOptions {
  /** The room's name; 208 fills it from the room. */
  roomName?: string
  /** How many people are in the room, the host and the add-on included. */
  members?: number
  /** The origin the position is remembered for. Defaults to `location.origin`. */
  origin?: string
  /** The window's size. Defaults to the live viewport, read on every drag. */
  viewport?: () => Viewport
  /** Where the position is kept; null means this session only. */
  store?: PositionStore | null
  /**
   * How long without interaction before the panel steps back (T224). The live
   * check passes a shorter one: the rule is the same arithmetic, and two seconds
   * of nothing is two seconds the check spends waiting (the ticket's instrument).
   */
  idleMs?: number
}

/** The two things a panel's joined state decides the look of. */
export interface JoinedFace {
  /** The DOM's own type: a legacy `hidden` may also be a string. */
  hint: { hidden: boolean | string }
  form: { hidden: boolean | string }
}

/**
 * T258 / D4, T268: the panel's face for the room it has, or has not.
 *
 * The line naming the toolbar icon stays in **both** states. A content script
 * cannot ask the browser for a site, so the card behind that icon is the one
 * door - joining from it, and, once joined, Leave in it. T258 hid the line in
 * exactly the state the panel exists in, so the one place a person sees the
 * panel never told them where Leave was (T268). The entry field is the joined
 * state's alone. Stated over the two elements, not the panel, so a unit case can
 * read the painted state without a DOM (D2).
 */
export function paintJoined(face: JoinedFace, joined: boolean): void {
  face.hint.hidden = false
  face.form.hidden = !joined
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const made = document.createElement(tag)
  made.className = className
  if (text !== undefined) made.textContent = text
  return made
}

/**
 * What one key means to the panel (T211b, T213): read before the guard stops it.
 *
 * T258 took the `join` answer away with the join box (D4): a press in the page
 * cannot ask the browser for a site, so the panel has one text field and Enter
 * in it always sends.
 */
export type PanelKeyAction = 'send' | 'collapse' | 'activate' | 'none'

/**
 * The panel's own keys as a decision, so the routing can be checked without a
 * browser. Only `keydown` is the panel's; `activate` means a focused button's
 * Enter, which the browser handles as it always would.
 *
 * The target is read through `innerTarget`, because this runs at `window` in the
 * capture phase: a key event out of the shadow root has been retargeted to the
 * host there (T213), and the composed path's first entry is the field the person
 * was typing in.
 */
export function panelKeyAction(event: Event): PanelKeyAction {
  if (event.type !== 'keydown') return 'none'
  const key = (event as KeyboardEvent).key
  const target = innerTarget(event)
  // A focused button is the button's: Enter activates it as it always would.
  // `Element` exists in the page, not under `node --test` (this module stays
  // importable there), so a target that is not an element is not a button.
  if (typeof Element !== 'undefined' && target instanceof Element && target.closest('button') !== null) return 'activate'
  if (key === 'Enter') return 'send'
  if (key === 'Escape' || key === 'Esc') return 'collapse'
  return 'none'
}

/**
 * The panel on the page: one host element in the top document, one open shadow
 * root, one adopted constructed stylesheet. Nothing here writes outside the
 * shadow root except the position record (the ticket's safety line).
 *
 * The room arrives through the bridge's callbacks - `onSend` for a message and
 * `onPin` for the session's pin - and leaves as a `RoomView` (`setJoined`,
 * `setRoom`, `setMessages`, `setSentence`). With no bridge (a test, or a browser
 * without `chrome.runtime`) Send appends locally, so the panel can still be
 * judged on its own.
 *
 * T258 / D4: the panel has no join box. A content script cannot ask the browser
 * for a site (`chrome.permissions.request` is an extension page's alone), so the
 * card in the toolbar is the one door and the panel says so in one line.
 */
export class Panel {
  /** The one element in the page's own DOM. */
  readonly host: HTMLElement

  /** What Send does with the typed message. Set by the bridge. */
  onSend: ((text: string) => void) | null = null
  /**
   * What the pin press does beyond this panel (T224c). One pressed pin is the
   * session's, and the other document cannot hear this one (D3), so the bridge
   * carries it to the background and the answer comes back to every document.
   * Absent (a bare `Panel` in a test) the pin is still this panel's own.
   */
  onPin: ((pinned: boolean) => void) | null = null

  private readonly shadow: ShadowRoot
  private readonly log: HTMLOListElement
  private readonly name: HTMLElement
  private readonly members: HTMLElement
  private readonly input: HTMLInputElement
  private readonly form: HTMLFormElement
  private readonly hint: HTMLElement
  private readonly error: HTMLParagraphElement
  private readonly head: HTMLElement
  private readonly pin: HTMLButtonElement
  private readonly ghost: HTMLElement
  private readonly origin: string
  private readonly viewportOf: () => Viewport
  private readonly store: PositionStore | null
  private position: PanelPosition
  private size: PanelSize = FALLBACK_SIZE
  private unread = 0
  /** The list as last painted: the baseline the unread count is read against (T223). */
  private painted: PanelMessage[] = []
  /** True while another document draws the panel and this one's host is out of the page (T223). */
  private suppressed = false
  /** Whole, or stepped back to the minimal overlay (T224). */
  private mode: PanelMode = 'full'
  /** The pin: on means the panel stays whole for this session (T224). */
  private pinned = false
  /** The messages that arrived while stepped back, as the minimal overlay shows them (T224). */
  private fresh: PanelMessage[] = []
  /** How long the panel stays whole without interaction (T224). */
  private readonly idleMs: number
  /** Whether the pointer is over the panel: the panel does not step back under it (T224). */
  private pointer = false
  private stepTimer: ReturnType<typeof setTimeout> | null = null
  private freshTimer: ReturnType<typeof setTimeout> | null = null
  private joined = false
  private memberCount = 1
  private drag: { pointerId: number; dx: number; dy: number } | null = null
  /** Where the panel goes back to when the page leaves fullscreen (T211). */
  private home: ParentNode = document.documentElement
  private readonly onFullscreenChange = (): void => {
    this.syncFullscreen()
  }
  /** The interval that keeps the host in the document (T219); null while hidden. */
  private hostCheck: ReturnType<typeof setInterval> | null = null
  /** The list's scroll position as last seen while it had a box (T219). */
  private logTop = 0
  private readonly onLogScroll = (): void => {
    // A detached list has no scroll offset, and the reset that follows a swap is
    // not somebody scrolling: remembering it would overwrite the place to return
    // to. Only a scroll that happens while the panel is in the document counts.
    if (!this.host.isConnected) return
    this.logTop = this.log.scrollTop
  }
  private readonly onVisibilityChange = (): void => {
    // Shown again: the check runs now, not up to half a second later, because a
    // page that swapped its document element while hidden is repaired before it
    // is looked at.
    this.startHostCheck()
    if (document.visibilityState === 'visible') this.repairHost()
  }

  constructor(options: PanelOptions = {}) {
    this.origin = options.origin ?? location.origin
    this.viewportOf = options.viewport ?? ((): Viewport => ({ width: window.innerWidth, height: window.innerHeight }))
    this.store = options.store === undefined ? chromePositionStore() : options.store
    this.idleMs = options.idleMs ?? STEP_BACK_MS
    this.position = defaultPosition(this.viewportOf(), FALLBACK_SIZE)

    this.host = document.createElement(PANEL_HOST_TAG)
    this.shadow = this.host.attachShadow({ mode: 'open' })

    // The ticket's rule: a constructed stylesheet, adopted, never a <style>.
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(PANEL_CSS)
    this.shadow.adoptedStyleSheets = [sheet]

    // The header: the room's name, how many are in it, the pin (T224) and the
    // collapse control. The pin is the fourth control ADR-059 adds: it keeps the
    // panel whole for the session, so a person who wants chat over the film is
    // not fighting the fade. Off until pressed, and never stored - a reload may
    // put it back to "steps back", which is what "for the session" means.
    this.head = element('div', 'wp-head')
    this.name = element('span', 'wp-name', options.roomName ?? 'Watch Party')
    this.members = element('span', 'wp-members', this.memberText(options.members ?? 1))
    this.pin = element('button', 'wp-pin', 'Pin')
    this.pin.type = 'button'
    this.pin.title = 'Keep the chat on screen'
    this.pin.addEventListener('click', () => {
      this.setPinned(!this.pinned)
      // T224c: the press is the session's, not this document's - the bridge
      // sends it to the background, which answers every document (ADR-059).
      this.onPin?.(this.pinned)
    })
    const collapse = element('button', 'wp-collapse', '-')
    collapse.type = 'button'
    collapse.setAttribute('aria-label', 'Hide the chat')
    collapse.addEventListener('click', () => this.collapse())
    this.head.append(this.name, this.members, this.pin, collapse)

    // The list: one item per message, oldest first.
    this.log = document.createElement('ol')
    this.log.className = 'wp-log'

    // A refusal, in the app's own sentence, above the box it came from.
    this.error = element('p', 'wp-error')

    // T258 / D4: the join box's place, and one short line instead of it. The
    // words are `panel.ts`'s (`JOIN_FROM_ICON`), because they are a value a unit
    // case can read without a browser - and because a press in the page could
    // never have asked the browser for a site in the first place.
    this.hint = element('p', 'wp-hint', JOIN_FROM_ICON)

    // The input and Send.
    this.form = document.createElement('form')
    this.form.className = 'wp-send'
    this.input = element('input', 'wp-input')
    this.input.type = 'text'
    this.input.autocomplete = 'off'
    this.input.placeholder = 'Message'
    this.input.setAttribute('aria-label', 'Message')
    const send = element('button', 'wp-sendbutton', 'Send')
    send.type = 'submit'
    this.form.append(this.input, send)
    this.form.addEventListener('submit', (event: Event) => {
      event.preventDefault()
      this.send()
    })

    const body = element('div', 'wp-body')
    body.append(this.error, this.log, this.hint, this.form)

    // The unread bubble the collapse control leaves behind: the panel's place,
    // shrunk to a circle, with how many messages arrived while it was hidden.
    const bubble = element('button', 'wp-bubble', '0')
    bubble.type = 'button'
    bubble.setAttribute('aria-label', 'Show the chat')
    bubble.addEventListener('click', () => this.expand())

    const panel = element('div', 'wp-panel')
    // The stepped-back panel's only content when nothing new arrived: a pill
    // small enough to be pointed at and too small to cover the film (T224).
    this.ghost = element('div', 'wp-ghost')
    this.ghost.setAttribute('aria-hidden', 'true')
    this.ghost.hidden = true
    panel.append(this.head, body, this.ghost)
    this.shadow.append(panel, bubble)

    this.swallowPointer()
    this.makeDraggable()
    this.watchActivity()

    // Nothing is joined until the background says so: the join box is the face
    // of a panel that has no room (D5: the panel is the way in).
    this.setJoined(false)

    // `documentElement`, not `body`: a site may replace its body (213 hardens
    // this), and the panel is the top document's, not the page's.
    document.documentElement.append(this.host)
    this.home = document.documentElement
    // T224b: a panel built while this document already holds the fullscreen
    // element - the player's own `MEDIA-CONTAINER`, fullscreened before the panel
    // existed - is born inside it, not beside it. `syncFullscreen` is that one
    // rule, so the frame's panel and the top document's are placed the same way.
    this.syncFullscreen()
    // T211: a page that goes fullscreen renders only that element and its
    // descendants, so the panel follows the fullscreen element in and comes
    // back out; `dataset.wpAddonFullscreen` is the read (a page's own element
    // is not touched - only the host is moved).
    document.addEventListener('fullscreenchange', this.onFullscreenChange)

    // T219: a page that swaps what the document element holds takes the host
    // with it. `documentElement` is the home because the host is its child, so
    // this heals a document-element swap and has nothing to do with `body`.
    this.log.addEventListener('scroll', this.onLogScroll, { passive: true })
    document.addEventListener('visibilitychange', this.onVisibilityChange)
    this.startHostCheck()

    this.size = this.measure()
    this.place(defaultPosition(this.viewportOf(), this.size))
    void this.restore()
    // T224: the first idle period starts now, so a panel that just appeared
    // steps back like one that was left alone.
    this.scheduleStepBack()
    this.writeState()
  }

  /** The panel's box as the browser laid it out; the fallback until it is visible. */
  measure(): PanelSize {
    const box = this.host.getBoundingClientRect()
    const width = Math.round(box.width)
    const height = Math.round(box.height)
    if (width > 0 && height > 0) return { width, height }
    return this.size
  }

  /** Apply a position, clamping it to this viewport first. */
  place(position: PanelPosition): void {
    this.size = this.measure()
    const inside = clampPosition(position, this.viewportOf(), this.size)
    this.position = inside
    // CSSOM, not an inline `style` attribute: a page's CSP blocks the attribute.
    this.host.style.transform = `translate(${inside.x}px, ${inside.y}px)`
  }

  /** The position the panel is at now, in CSS pixels. */
  get positionNow(): PanelPosition {
    return this.position
  }

  /** Put a message in the list. `who` is the name the room shows. */
  append(message: PanelMessage): void {
    this.addMessage(message)
    if (this.host.hasAttribute('collapsed')) this.setUnread(this.unread + 1)
  }

  /** Repaint the list from the room's view: one value in, one list out. */
  setMessages(messages: PanelMessage[]): void {
    const next = messages.slice(-PANEL_LIST_MAX)
    // T223: while the panel is out of the page - another document holds the
    // fullscreen element, or the person collapsed it - what arrives is counted
    // rather than lost, so the bubble carries the number back (ADR-059).
    if (this.suppressed || this.host.hasAttribute('collapsed')) {
      const fresh = newMessagesSince(this.painted, next)
      if (fresh > 0) this.setUnread(this.unread + fresh)
    }
    // T224: stepped back, what arrived is shown in the minimal overlay for one
    // idle period rather than counted - a step back keeps the conversation
    // readable, and the panel never grows a layout to do it.
    if (this.mode === 'minimal') {
      const fresh = minimalMessages(this.painted, next)
      if (fresh.length > 0) this.showFresh(fresh)
    }
    this.painted = next
    this.paint()
  }

  /** Show a refusal in the app's own sentence, or clear the line with null. */
  setSentence(sentence: string | null): void {
    this.error.textContent = sentence ?? ''
  }

  /** The messages in the list, oldest first: what the panel shows, as data. */
  messages(): PanelMessage[] {
    return Array.from(this.log.children).map((item) => ({
      who: item.querySelector('.wp-who')?.textContent ?? '',
      text: item.querySelector('.wp-what')?.textContent ?? '',
    }))
  }

  /**
   * Send what is typed. With a bridge it becomes a `chat` frame and the room
   * echoes it back (§5 sends chat to its sender too), so the list is filled by
   * one path rather than two; without one it is appended locally.
   */
  send(): void {
    const text = this.input.value.trim()
    if (text === '') return
    this.input.value = ''
    if (this.onSend !== null) this.onSend(text)
    else this.append({ who: 'You', text })
    this.input.focus()
  }

  /**
   * The background went away (T215): the panel keeps the room it was showing -
   * the name, the count and the log - and says where the way back is, because
   * the toolbar card is the one press that can bring the room back and a silent
   * freeze is the fault this repairs (D11).
   */
  setReconnect(sentence: string): void {
    this.joined = false
    this.hint.hidden = false
    this.form.hidden = true
    this.members.textContent = this.memberText(this.memberCount)
    this.setSentence(sentence)
  }

  /** Hide the panel, leaving the bubble. The input is left, so the page gets its keys back. */
  collapse(): void {
    this.input.blur()
    this.host.setAttribute('collapsed', '')
    // Collapsed is smaller than stepped back and has its own bubble: no idle
    // clock runs while the bubble is what a person sees (T224).
    this.setMode('full')
    this.stopStepBack()
    this.setUnread(this.unread)
  }

  /** Show the panel again and clear the bubble's count. */
  expand(): void {
    this.host.removeAttribute('collapsed')
    this.setUnread(0)
    this.wake()
  }

  /**
   * The pin (T224): on means the panel stays whole for the rest of the session,
   * off means it steps back again after the idle period it was pinned through.
   * Nothing is written to storage, so a reload is a fresh session (ADR-059: "for
   * the session").
   */
  setPinned(pinned: boolean): void {
    this.pinned = pinned
    if (pinned) this.host.setAttribute('pinned', '')
    else this.host.removeAttribute('pinned')
    this.pin.textContent = pinned ? 'Pinned' : 'Pin'
    this.pin.title = pinned ? 'Let the chat step back' : 'Keep the chat on screen'
    this.pin.setAttribute('aria-pressed', pinned ? 'true' : 'false')
    if (pinned) this.wake()
    else this.scheduleStepBack()
    this.writeState()
  }

  /** Whether the pin is on, as the panel holds it (T224). */
  get isPinned(): boolean {
    return this.pinned
  }

  /** Whether the panel is whole or stepped back (T224). */
  get modeNow(): PanelMode {
    return this.mode
  }

  /**
   * Anything the person does is interaction (T224): the idle clock starts again,
   * and a stepped-back panel comes whole first. A pointer over the panel keeps it
   * whole - that is what "pointing at it brings the entry field back" means - and
   * the pointer leaving starts the clock again.
   */
  private watchActivity(): void {
    const engage = (): void => {
      this.pointer = true
      this.wake()
    }
    const release = (): void => {
      this.pointer = false
      this.scheduleStepBack()
    }
    // Pointer events, not mouse ones: a pen or a finger over the panel is the
    // same act. `pointermove` as well as `pointerenter`, because a pointer that
    // never left the panel is still pointing at it.
    for (const type of ['pointerenter', 'pointermove', 'pointerdown'] as const) {
      this.host.addEventListener(type, engage, { passive: true })
    }
    // `pointerleave` only: `pointerout` bubbles, so moving from one control of
    // the panel to another would read as the pointer leaving the panel.
    this.host.addEventListener('pointerleave', release, { passive: true })
    // Typing, in the entry field or in the join box: both are the person's hands.
    for (const type of ['focusin', 'input'] as const) {
      this.host.addEventListener(type, (): void => this.wake())
    }
  }

  /** Note interaction: reset the idle clock, and come back whole if stepped back (T224). */
  private wake(): void {
    if (this.mode === 'minimal') this.setMode('full')
    this.scheduleStepBack()
  }

  /** Start (or restart) the idle clock. A pinned or hidden panel has none. */
  private scheduleStepBack(): void {
    this.stopStepBack()
    if (this.pinned || this.suppressed || this.host.hasAttribute('collapsed')) return
    this.stepTimer = setTimeout(() => this.stepBackNow(), this.idleMs)
  }

  private stopStepBack(): void {
    if (this.stepTimer !== null) clearTimeout(this.stepTimer)
    this.stepTimer = null
  }

  /**
   * The idle period ran out (T224). Whether that is a step back is
   * `shouldStepBack`'s answer - the pin, a pointer over the panel, the entry
   * field's focus and text in a field all keep the panel whole, and the field's
   * own value is read here rather than at the last keystroke, because text stays
   * in a field after it loses focus.
   */
  private stepBackNow(): void {
    this.stepTimer = null
    // The fact is the **entry field's** focus, not "anything focused here"
    // (T224c): Chrome leaves a pressed button focused, and asking the wider
    // question let one Pin or Send hold the panel whole for the session.
    const focused = entryFocused(this.shadow.activeElement, this.input)
    // The ticket's rule is the entry field: focus blocks a step back, and so does
    // text in it (a person who typed half a message has not finished). Typing in
    // the join box counts too, but as interaction (`watchActivity` restarts the
    // clock on `focusin`/`input`), not as the focus fact: a prefilled address or
    // one left behind by a join is text nobody is typing and must not hold the
    // panel open for the session (found live, ticket 224).
    const typed = this.input.value.trim() !== ''
    if (!shouldStepBack({ pinned: this.pinned, pointer: this.pointer, focused, typed, idleMs: this.idleMs }, this.idleMs)) {
      // Still busy: ask again in one idle period rather than on every event.
      this.scheduleStepBack()
      return
    }
    this.setMode('minimal')
  }

  /**
   * Whole or stepped back (T224). Stepping back paints the minimal overlay: the
   * header, the roster, the join box and the entry field are gone by CSS, the
   * list shows only what arrived since (nothing at first), and the pill is what
   * a person points at to bring the whole panel back. The panel keeps its place,
   * its typed text and its list, so coming back is one attribute removed.
   */
  private setMode(mode: PanelMode): void {
    if (this.mode === mode) return
    this.mode = mode
    if (mode === 'minimal') {
      this.host.setAttribute('stepped', '')
      this.stopStepBack()
      this.clearFresh()
    } else {
      this.host.removeAttribute('stepped')
      this.clearFresh()
    }
    this.paint()
    this.writeState()
  }

  /**
   * Show messages that arrived while stepped back (T224): the minimal overlay
   * shows them with their sender, and after the idle period it returns to the
   * pill on its own - no press, no hover, nothing to dismiss. They stay in the
   * panel's list either way, so bringing the panel back whole shows the same
   * messages among the rest.
   */
  private showFresh(fresh: PanelMessage[]): void {
    this.fresh = fresh.slice(-MINIMAL_MAX)
    this.paint()
    this.writeState()
    if (this.freshTimer !== null) clearTimeout(this.freshTimer)
    this.freshTimer = setTimeout(() => {
      this.freshTimer = null
      this.clearFresh()
      this.paint()
      this.writeState()
    }, this.idleMs)
  }

  private clearFresh(): void {
    if (this.freshTimer !== null) clearTimeout(this.freshTimer)
    this.freshTimer = null
    this.fresh = []
  }

  /**
   * The panel's state as the page can read it (T224, D4's rule: a check has to
   * be able to say what it is looking at). Written on the document the panel is
   * in - the top document unless the fullscreen frame holds it, where the frame
   * carries the same three, in its own document.
   */
  private writeState(): void {
    const root = document.documentElement
    root.dataset.wpAddonPanelMode = this.mode
    root.dataset.wpAddonPanelPinned = this.pinned ? 'yes' : 'no'
    root.dataset.wpAddonPanelFresh = String(this.fresh.length)
  }

  /** Paint the list from whichever of the two lists the mode shows. */
  private paint(): void {
    this.log.replaceChildren()
    const shown = this.mode === 'minimal' ? this.fresh : this.painted
    for (const message of shown) this.addMessage(message)
    this.log.scrollTop = this.log.scrollHeight
    // The pill is the minimal panel with nothing new to say (T224).
    this.ghost.hidden = !(this.mode === 'minimal' && this.fresh.length === 0)
  }

  /** Whether the host is out of the page because another document holds the panel (T223). */
  get isHidden(): boolean {
    return this.suppressed
  }

  /**
   * Stop drawing this panel while another document owns the fullscreen element
   * (T223, ADR-059: **exactly one panel renders at any moment**).
   *
   * The host stays where it is and the panel stops painting: `hidden` on the host
   * with `:host([hidden])` in the constructed stylesheet. It is deliberately not
   * detached - T219's `ensureHostHome` puts a detached host straight back on its
   * 500 ms tick, and a panel taken out of the page would also lose the read that
   * says this document still holds exactly one host. Nothing else changes: the
   * list, the position (the host's own `transform`), the typed text, the scroll
   * and the unread count all stay, and the page gets its keys back (the input is
   * blurred, as `collapse` does).
   */
  hide(): void {
    if (this.suppressed) return
    this.suppressed = true
    this.input.blur()
    this.host.setAttribute('hidden', '')
    this.stopStepBack()
  }

  /** Draw the panel again, exactly as it was, and read the fullscreen state afresh (T223). */
  show(): void {
    if (!this.suppressed) return
    this.suppressed = false
    this.host.removeAttribute('hidden')
    this.syncFullscreen()
    // Coming back from the frame is a moment of arrival, not an idle one: the
    // panel is whole, with its position and its unread count, and its clock
    // starts from here (T224).
    this.setMode('full')
    this.wake()
  }

  /** Room name and member count come from the room; one call paints both. */
  setRoom(roomName: string, members: number): void {
    this.name.textContent = roomName
    this.memberCount = Math.max(0, members)
    this.members.textContent = this.joined ? this.memberText(this.memberCount) : ''
  }

  /**
   * Whether the panel shows a room. T258 / D4: the hint where the join box was
   * is shown in both states - T268: while joined it is the line that says where
   * Leave is - and the entry field is the joined state's alone.
   */
  setJoined(joined: boolean): void {
    this.joined = joined
    paintJoined({ hint: this.hint, form: this.form }, joined)
    this.members.textContent = joined ? this.memberText(this.memberCount) : ''
  }

  /** Take the panel out of the page; the page keeps everything else. */
  destroy(): void {
    document.removeEventListener('fullscreenchange', this.onFullscreenChange)
    document.removeEventListener('visibilitychange', this.onVisibilityChange)
    this.log.removeEventListener('scroll', this.onLogScroll)
    this.stopHostCheck()
    this.stopStepBack()
    this.clearFresh()
    if (guardPanel === this) guardPanel = null
    this.host.remove()
  }

  private addMessage(message: PanelMessage): void {
    const item = document.createElement('li')
    item.className = 'wp-msg'
    item.append(element('span', 'wp-who', message.who), element('span', 'wp-what', message.text))
    this.log.append(item)
    while (this.log.childElementCount > PANEL_LIST_MAX) this.log.firstElementChild?.remove()
    this.log.scrollTop = this.log.scrollHeight
  }

  private memberText(members: number): string {
    return `${members} here`
  }

  private setUnread(count: number): void {
    this.unread = Math.max(0, count)
    const bubble = this.shadow.querySelector('.wp-bubble')
    if (bubble !== null) bubble.textContent = String(this.unread)
  }

  /**
   * The keys the panel acts on, before the guard stops the event (T211b). `true`
   * means the panel took the key and the default action is cancelled; `false`
   * leaves the browser to do what a text field or a button does with it.
   *
   * A stop at `window` runs before any handler below it - the input's own
   * `keydown`, or the form's Enter - so Enter-to-send and Escape-to-collapse are
   * answered here instead. The guard in `keys.ts` calls this only for the
   * panel's own events, in the capture phase at `window`, before it stops them.
   *
   * Which key is which is `panelKeyAction`, which reads the field the person was
   * typing in rather than the retargeted host (T213).
   */
  handleKey(event: Event): boolean {
    const action = panelKeyAction(event)
    if (action === 'send') this.send()
    else if (action === 'collapse') this.collapse()
    else return false
    return true
  }

  /**
   * The panel's presses are the panel's (R19's other half, T211). `pointerdown`,
   * `mousedown`, `click`, `dblclick`, `wheel` and touch are stopped on the host
   * **as they leave it**, so a page that pauses on a click or seeks on a wheel
   * never hears the chat being read.
   *
   * Why the bubble phase and not the capture phase: the panel's own controls -
   * the collapse button, Send, Join, the header's drag - are inside the shadow
   * root, which is a *descendant* of the host. A capture listener on the host
   * runs before them and would swallow the panel's own presses, leaving a panel
   * nothing can operate. The stop here runs after every one of them and before
   * `html`/`document`, which is where a site binds. A capture listener the page
   * put on `window` or `document` itself runs first - the key guard (T211b)
   * escapes that by sitting on `window`, which a press cannot do because the
   * panel's own controls are below it.
   */
  private swallowPointer(): void {
    const swallow = (event: Event): void => {
      event.stopPropagation()
    }
    for (const type of SWALLOWED_INPUT_EVENTS) this.host.addEventListener(type, swallow, false)
  }

  /**
   * Follow the page's fullscreen state (T211). On `fullscreenchange` the panel's
   * host moves into `document.fullscreenElement` and, when the page leaves
   * fullscreen, back to the parent it came from. The event fires after the
   * change, so a frame in which the panel is hidden and then shown is possible
   * and accepted (the ticket allows it).
   *
   * Only the add-on's own element moves: nothing in the page is wrapped,
   * restyled or removed (the ticket's safety line). A replaced fullscreen
   * element (a `<video>`, an `<img>`) paints no children, so the panel stays
   * home and `dataset.wpAddonFullscreen` says `unpainted` rather than pretending.
   */
  private syncFullscreen(): void {
    const fullscreen = document.fullscreenElement
    if (fullscreen !== null) {
      const target = overlayParent(fullscreen)
      if (target !== null && this.host.parentNode !== target) {
        if (this.host.parentNode !== null) this.home = this.host.parentNode
        target.append(this.host)
      }
    } else if (this.host.parentNode !== this.home) {
      this.home.append(this.host)
    }
    document.documentElement.dataset.wpAddonFullscreen = fullscreen === null
      ? 'off'
      : (this.host.parentNode === fullscreen ? 'in' : 'unpainted')
  }

  /**
   * The whole of T219's glue: start the check, and start it only while there is
   * something to look at. While the document is hidden a visited page's own
   * timers are throttled by the browser anyway, and a panel nobody can see being
   * missing costs nothing - so the interval is cleared on `hidden` and the
   * `visible` event runs one check at once, before the interval starts again.
   */
  private startHostCheck(): void {
    this.stopHostCheck()
    if (document.visibilityState !== 'visible') return
    this.hostCheck = setInterval(() => this.repairHost(), HOST_CHECK_INTERVAL_MS)
  }

  private stopHostCheck(): void {
    if (this.hostCheck !== null) clearInterval(this.hostCheck)
    this.hostCheck = null
  }

  /**
   * Put the host back when the page took it away, and do nothing the rest of the
   * time - `ensureHostHome` is the decision and the move in one call, so the
   * check is one `Node.contains` per tick.
   *
   * What survives a detach and what does not: the element is **moved**, not
   * rebuilt, so its shadow root, its listeners, the text typed into the box and
   * the remembered per-origin position (the host's own `transform`) all stay;
   * a second panel cannot appear because no element is created here. A detached
   * element has no layout box, so the list's scroll offset is the one thing the
   * page's swap has already destroyed - it is put back from the last value seen
   * while attached, on the next frame, when the list has a box again. The input
   * is not focused: focus is the person's, not the repair's.
   */
  private repairHost(): void {
    // T224b: the host's home is the fullscreen element while this document has
    // one that paints children, and `documentElement` otherwise - the same answer
    // `syncFullscreen` gives, taken fresh on every tick, so a panel put inside
    // the fullscreen element is not carried back out half a second later.
    const home = hostHomeOf(overlayParent(document.fullscreenElement), document.documentElement)
    if (ensureHostHome(this.host, home) !== 'reattached') return
    // A page that swapped its document element *and* is fullscreen gets the
    // panel inside the fullscreen element, exactly where T211 would put it.
    this.syncFullscreen()
    const top = this.logTop
    if (top === 0) return
    requestAnimationFrame(() => {
      this.log.scrollTop = top
    })
  }

  /** Drag the panel by its header; the place it is dropped is remembered. */
  private makeDraggable(): void {
    this.head.addEventListener('pointerdown', (event: PointerEvent) => {
      if (event.button !== 0) return
      if (event.target instanceof Element && event.target.closest('button') !== null) return
      const box = this.host.getBoundingClientRect()
      this.drag = { pointerId: event.pointerId, dx: event.clientX - box.left, dy: event.clientY - box.top }
      try {
        // A pointer already released is not a reason to lose the drag.
        this.head.setPointerCapture(event.pointerId)
      } catch (error) {
        // The move events still arrive while the pointer is over the header.
      }
      event.preventDefault()
    })
    this.head.addEventListener('pointermove', (event: PointerEvent) => {
      if (this.drag === null || event.pointerId !== this.drag.pointerId) return
      this.place({ x: event.clientX - this.drag.dx, y: event.clientY - this.drag.dy })
    })
    const drop = (event: PointerEvent): void => {
      if (this.drag === null || event.pointerId !== this.drag.pointerId) return
      this.drag = null
      try {
        if (this.head.hasPointerCapture(event.pointerId)) this.head.releasePointerCapture(event.pointerId)
      } catch (error) {
        // Nothing captured: the browser already released it.
      }
      void this.remember()
    }
    this.head.addEventListener('pointerup', drop)
    this.head.addEventListener('pointercancel', drop)
  }

  /** Read this origin's position back and go there. */
  private async restore(): Promise<void> {
    if (this.store === null) return
    try {
      const stored = await this.store.read(this.origin)
      this.place(resolvePosition(stored, this.origin, this.viewportOf(), this.measure()))
    } catch (error) {
      // Storage refusing is not a reason to lose the panel; it stays where it is.
    }
  }

  /** Write the position for this origin. One record, nothing else. */
  private async remember(): Promise<void> {
    if (this.store === null) return
    try {
      await this.store.write(this.origin, storedPosition(this.origin, this.position))
    } catch (error) {
      // Same: a session without the record is still a usable panel.
    }
  }
}

/** Whether this document already carries a panel: it appears once. */export function existingPanel(root: Document = document): HTMLElement | null {
  return root.querySelector(PANEL_HOST_TAG)
}

/** This frame's own panel, built only while it owns the fullscreen element (T223). */
let framePanel: Panel | null = null

/**
 * The session's pin as this document last heard it (T224c, ADR-059).
 *
 * The top document and the fullscreen frame cannot reach each other (D3), so the
 * one value lives in the background and arrives here on the port. It is kept
 * even while no panel is drawn, because a frame's panel is built when the frame
 * is named the home - which can be after the press - and it must come up
 * obeying the session rather than guessing "not pinned" (the fault 224c fixes).
 */
let sessionPin = false

/**
 * Take the background's word on the session's pin (T224c): whichever panel this
 * document draws obeys it. A message, not a press, so nothing is sent back out
 * (`Panel.onPin` is what a press does).
 */
export function applyPin(pinned: boolean): void {
  sessionPin = pinned
  currentPanel?.setPinned(pinned)
  framePanel?.setPinned(pinned)
}

/**
 * This frame's way out to the background, while its port is open (T223). Set by
 * `connectRoom`, cleared when the worker goes away - a claim that could not be
 * sent is simply sent again on the next tick (`reportPanelHome`).
 */
let sendToBackground: ((message: unknown) => boolean) | null = null

/** The claim this document last told the background, so a tick sends nothing twice. */
let told: string | null = null

/**
 * The address of the frame the top document's fullscreen element is, or null
 * (T223).
 *
 * Measured 2026-11-28 on this rig: a frame that the page around it fullscreens
 * sees **no** fullscreen element of its own - `document.fullscreenElement` is
 * `null` inside it, and no `fullscreenchange` puts one there - because the
 * element that was fullscreened is the top document's `<iframe>`. The frame's
 * document is therefore unreachable from both ends: the top cannot read it (D4),
 * and it cannot see the state itself. What the top *can* read is the address of
 * the frame element, which is what the frame's own content script knows as
 * `location.href`; that pair is how the background names the panel's home.
 */
export function fullscreenFrameAddress(root: Document = document): string | null {
  const element = root.fullscreenElement
  if (element === null || element.tagName !== 'IFRAME' && element.tagName !== 'FRAME') return null
  const source = (element as HTMLIFrameElement).src
  return typeof source === 'string' && source !== '' ? source : null
}

/**
 * Tell the background what this document's fullscreen state is (T223).
 *
 * One report per change, and one forced report whenever a port opens (a woken
 * worker has forgotten everything, so the claim has to come again). The top
 * document adds the one fact only it can know - the address of the frame that is
 * fullscreen - and reports it even though it owns nothing itself.
 */
export function reportPanelHome(force = false): void {
  const owns = ownsFullscreen()
  const frame = isTopFrame() ? fullscreenFrameAddress() : null
  const mark = `${owns}|${frame ?? ''}`
  if (!force && mark === told) return
  if (sendToBackground === null) return
  const claim: FullscreenClaim = { token: DOCUMENT_TOKEN, owns, frame }
  if (!sendToBackground({ type: 'fullscreen', token: claim.token, href: location.href, top: isTopFrame(), owns, frame })) return
  told = mark
}

/**
 * Follow the background's answer: **this** document draws the panel, or another
 * one does (T223, ADR-059).
 *
 * The top document's panel is hidden and shown - never rebuilt - so it comes
 * back with its position and its unread count. A frame's panel is built when the
 * frame is named and taken down when it is not, so a page that leaves fullscreen
 * leaves no second panel behind in the player's document.
 */
export function applyPanelHome(home: string | null): void {
  const top = isTopFrame()
  const mine = drawsPanel(home, DOCUMENT_TOKEN, top)
  if (top) {
    document.documentElement.dataset.wpAddonPanel = mine ? 'top' : 'frame'
    if (currentPanel === null) return
    if (mine) currentPanel.show()
    else currentPanel.hide()
    return
  }
  if (mine) showFramePanel()
  else hideFramePanel()
}

/**
 * Build this frame's panel (T223): the same `Panel`, its own host, its own shadow
 * root, in this document - which is the one the fullscreen picture is drawn in.
 *
 * `store: null` on purpose: the panel here is the fullscreen picture's, not a
 * place on the site's page, so it must not move the position this origin
 * remembers for the tab. Its chat arrives over the port this frame already holds
 * (D3), painted by `connectRoom`; nothing is borrowed from the top document,
 * which a cross-origin frame cannot reach.
 */
function showFramePanel(): void {
  if (framePanel !== null) return
  framePanel = new Panel({ store: null })
  // T224c: the panel built in the fullscreen frame obeys the session's pin, not
  // a fresh `false` - a pin pressed in the top document is the same session.
  framePanel.setPinned(sessionPin)
  // The guard installed at `document_start` answers for this panel from now on
  // (T211b, reused - not a second guard: `keys.ts` owns the one listener).
  guardPanel = framePanel
  document.documentElement.dataset.wpAddonPanel = 'frame'
  tellTopHosts()
}

/** Take the frame's panel down when this frame stops owning the fullscreen element (T223). */
function hideFramePanel(): void {
  if (framePanel === null) return
  framePanel.destroy()
  framePanel = null
  delete document.documentElement.dataset.wpAddonPanel
  tellTopHosts()
}

/**
 * Say what this frame's document holds, for the top document's record (T223).
 *
 * A cross-origin frame cannot be read by `cdp.mjs eval` (one document per page),
 * so the frame tells the top document itself - the same cross-origin
 * `postMessage` channel the film election already uses (D4). The record is
 * `dataset.wpAddonFramePanel` on the top document: the frame's address and how
 * many panel hosts its own document holds. It is a read, not a mechanism.
 */
function tellTopHosts(): void {
  if (isTopFrame()) return
  const message: PanelHereMessage = {
    kind: PANEL_HERE_KIND,
    frameHref: location.href,
    doc: DOCUMENT_TOKEN,
    hosts: document.querySelectorAll(PANEL_HOST_TAG).length,
  }
  try {
    window.top?.postMessage(message, '*')
  } catch (error) {
    // A frame the page sandboxed away: no record, and its panel is still its own.
  }
}

/**
 * The one question a page asks about itself, and what its answer means
 * (T258 / D3).
 *
 * The boundary this phase draws is the **joined tab**, and the browser's grant
 * is per origin, so the page has to be told which tab it is in. `isJoinedTab`
 * is that verb (`bridge.ts`): the background reads the joined tab out of
 * `chrome.storage.session` on every ask, so a worker that woke with nothing in
 * memory answers exactly as one that never slept.
 *
 * The message names no tab, and cannot: a content script has no `chrome.tabs`,
 * so the only side that can say which tab asked is the background, from the
 * message's own sender. An answer that is not a plain yes - `{ok: false}`, a
 * throw, or no answer at all - is read as "not the room's tab": a page draws
 * nothing rather than guessing (D3's "a frame that is not the joined tab does
 * nothing at all").
 */
export const JOINED_TAB_ASK = { type: 'isJoinedTab' } as const

/** Whether the background's answer to {@link JOINED_TAB_ASK} is a yes (T258). */
export function joinedAnswer(reply: unknown): boolean {
  if (typeof reply !== 'object' || reply === null) return false
  const answer = reply as { ok?: unknown; joined?: unknown }
  return answer.ok === true && answer.joined === true
}

/**
 * Ask the background once whether this document's tab is the room's own (T258).
 *
 * No `sendMessage` at all (a stand-in, a browser without the add-on), a message
 * that never answers and a throw all read as no. `sendMessage` is called on the
 * runtime rather than copied out of it, because the browser's own API throws
 * "Illegal invocation" when it is called detached.
 */
export async function askJoinedTab(runtime: { sendMessage?: (message: unknown) => Promise<unknown> } | null): Promise<boolean> {
  if (runtime === null || typeof runtime.sendMessage !== 'function') return false
  try {
    return joinedAnswer(await runtime.sendMessage(JOINED_TAB_ASK))
  } catch {
    return false
  }
}

/** Every attribute the page half writes on a document, so Leave can take them all away (T258). */
export const PANEL_MARKS: readonly string[] = [
  'wpAddon',
  'wpAddonFilm',
  'wpAddonSent',
  'wpAddonRoom',
  'wpAddonPanel',
  'wpAddonFramePanel',
  'wpAddonFullscreen',
]

/**
 * Take this document's half away (T258, R62's Leave): the panel goes, and every
 * attribute the page half wrote on this document goes with it, so the tab is the
 * person's plain page again.
 *
 * `panel` is anything that can remove itself - the real one is `Panel.destroy`,
 * and a unit case stands a one-method object in (D2). The marks are written on
 * `documentElement` and nowhere else, which is what a check reads.
 */
export function leaveDocument(panel: { destroy(): void } | null, root: Document = document): void {
  panel?.destroy()
  const element = root.documentElement
  if (element === null) return
  const dataset = element.dataset as unknown as Record<string, string | undefined>
  for (const mark of PANEL_MARKS) delete dataset[mark]
}

/**
 * What one boot of the page half finds in the document it lands in (T264).
 *
 * The marks are T258's: they live in `documentElement.dataset`, so they last
 * exactly as long as this document and go with it on a reload. `root` stands in
 * for the document so a unit case can count boots with a fake one (D2).
 */
export interface BootSite {
  /** The document this boot lands in: its element carries T258's marks. */
  root: { documentElement: { dataset: Record<string, string | undefined> } | null }
  /** Whether the document still holds a panel host. */
  hasPanel: boolean
  /** Whether this document is the top one: only the top document draws the tab's panel. */
  top: boolean
}

/** What one boot does, given what is already in the document (T264). */
export type BootStep = 'fresh' | 'panel' | 'rejoin'

/**
 * Whether this document already holds a live boot of this script (T264).
 *
 * `wpAddon` is the mark `boot` writes and `leaveDocument` takes away, so its
 * presence is exactly "a boot is live in this document": a reload loses the
 * whole `dataset` with the element, and Leave deletes every mark. With that mark
 * present, a top document whose panel host a page has taken away is a boot that
 * has lost its face - it draws one and adds nothing else - while every other
 * document already has everything a second boot would add (the key guard, the
 * key listeners, the port, the poll, the film's election), so it does nothing.
 */
export function bootStep(site: BootSite): BootStep {
  const marks = site.root.documentElement?.dataset
  if (marks === undefined || marks.wpAddon === undefined) return 'fresh'
  if (site.top && !site.hasPanel) return 'panel'
  return 'rejoin'
}

/** What this page's own document says (T264). Outside a page there are no marks. */
export function pageBootSite(): BootSite {
  if (typeof document === 'undefined') return { root: { documentElement: null }, hasPanel: false, top: false }
  return {
    root: document,
    hasPanel: existingPanel() !== null,
    top: typeof window === 'undefined' ? false : isTopFrame(),
  }
}

/** The bits of a `chrome.runtime.Port` this file uses. */
type ChromePort = {
  postMessage(message: unknown): void
  onMessage: { addListener(listener: (message: unknown) => void): void }
  onDisconnect: { addListener(listener: () => void): void }
  /** T258: a page the add-on has left closes its port rather than letting it die. */
  disconnect?(): void
}

/** The bits of `chrome.runtime` this file uses. */
export type ChromeRuntime = {
  connect(info: { name: string }): ChromePort
  /** T215: the Join path that starts a stopped worker and is answered. */
  sendMessage?: (message: unknown) => Promise<unknown>
}

/** The add-on's `chrome.runtime`, or null outside an extension (a test, a plain page). */
export function chromeRuntime(): ChromeRuntime | null {
  const runtime = (globalThis as { chrome?: { runtime?: Partial<ChromeRuntime> } }).chrome?.runtime
  return runtime !== undefined && typeof runtime.connect === 'function' ? (runtime as ChromeRuntime) : null
}

/**
 * What the panel says when the background went away (T215): the room stays
 * painted, and Join is the press that brings it back. It is the panel's own
 * sentence, not the room's - the room never said anything, the worker died
 * (§10.2).
 */
export const REJOIN_SENTENCE = 'The room went quiet: join again from the watch-party toolbar icon.'

/**
 * Paint the panel from the room's one view: whether there is a room, its name
 * and size, its messages, and the last refusal. Idempotent - the background
 * sends the whole thing on every change, so the same call serves a page that
 * has just loaded into a room and one that has been in it for an hour.
 *
 * T215: the same call writes `dataset.wpAddonRoom`, the top document's read of
 * the room's code while a seat is held and empty when it is not - `wpAddon`
 * beside it is the version, which reads the same whether the room was reached or
 * not, so a check built on that could not fail.
 */
export function applyView(panel: Panel, view: RoomView, root: Document = document): void {
  panel.setJoined(view.joined)
  panel.setRoom(view.code === null ? 'Watch Party' : `Room ${view.code}`, view.memberCount)
  panel.setMessages(view.messages)
  panel.setSentence(view.sentence)
  if (isTopFrame() && root.documentElement !== null) {
    root.documentElement.dataset.wpAddonRoom = view.joined && view.code !== null ? view.code : ''
  }
}

/**
 * The bridge to the background (D3): one `Port` at a time, three verbs out
 * (join, say something, and T209's `report`), the room's view and its report
 * count in. The address is read by the app's own parser here - the panel hands
 * over the text a person pasted, and a link the parser refuses never reaches
 * the background at all.
 *
 * T215: the port is the thing that dies with the worker (§10.2), so nothing that
 * matters may depend on it being open. A disconnected port is dropped, the
 * panel keeps the room and says so, and the next Join press reopens one - the
 * connect itself is what starts a stopped worker - while the Join travels as a
 * message the worker must answer (D11). A page that has just loaded opens its
 * own port, and the background rebuilds the room from the stored seat.
 *
 * T221b3: a page left open must also come back **without** a press, because
 * "reconnect on wake" is §10.2's rule and a page that looks joined while it
 * hears nothing is the failure it exists to prevent. The trigger is a reason,
 * never a timer - a tab nobody is looking at costs nothing:
 *
 *   - the film's own report (§5's 3 s cadence, which only beats while the film
 *     plays), a person's press in the panel (join, chat, pin), the page's own
 *     fullscreen, and someone coming back to the tab (`wake` below);
 *   - each reason opens a port only when there is none, so this is one re-open
 *     per wake, not a reconnect loop: a paused page with nothing to say stays
 *     quiet, and a new port is told the whole room again (the background
 *     repaints the view, the pin, the panel's home and the room's playback to
 *     every port that connects, T223/T224c/T220).
 *
 * A frame without a panel (every frame that is not the top document) still
 * connects, because the elected film may be in it and its report needs a way out.
 */
export interface RoomBridgeHost {
  /**
   * The panel this document draws, or null while it has none. A function rather
   * than a value because a frame builds its own when the background names it the
   * panel's home (T223), long after its port was opened - and the channel it is
   * painted from is this bridge either way.
   */
  panel: () => Panel | null
  sender: ReportSender | null
  /** T210: the elected frame's obeying half, or null in a frame that has none. */
  obey: ObeyPlayer | null
  /**
   * T258 / D3: the room ended on this page - Leave, or the room's last member
   * going. The frame takes its panel and its attributes away here; the bridge has
   * already closed the port by the time this is called.
   */
  onEnded?: () => void
}

/** What a page can ask of its bridge besides sending on it (T221b3). */
export interface RoomBridge {
  /**
   * Bring the background's port back if the worker went away, and do nothing
   * while one is open (T221b3). One call per reason - coming back to the tab,
   * the page's own fullscreen - so this can never be a reconnect loop, and it is
   * never called on a timer: a tab nobody is looking at costs nothing. A new
   * port is told the room again by the background's own connect path.
   */
  wake(): void
  /**
   * T233 / §6.5: offer the open gate's answer again. A `ready` frame asks at
   * once, and a film that reaches the seek's ready state a beat later answers on
   * the next poll - the room's 8 s deadline still bounds it. Nothing is sent
   * while no gate is open or this document holds no player.
   */
  gate(): void
  /**
   * T258 / D3: stop carrying this document's verbs. The one port is closed and
   * never reopened, so a tab the add-on has left holds nothing on the add-on's
   * side; `wake` does nothing afterwards.
   */
  close(): void
}

export function connectRoom(host: RoomBridgeHost, runtime: ChromeRuntime | null = chromeRuntime()): RoomBridge {
  if (runtime === null) return { wake: (): void => {}, gate: (): void => {}, close: (): void => {} }
  const sender = host.sender
  const obey = host.obey

  /** T233: §6.5's gate, answered by the one frame that holds the elected film. */
  const gate = new GateAnswer()

  /**
   * The elected element's own `readyState`, or null where this document cannot
   * read it: the film is another frame's, or the element has gone. Null is the
   * "no player" answer - nothing is claimed to the room, and §6.5's 8 s deadline
   * releases the gate.
   */
  const readiness = (): number | null => {
    const src = sender?.source ?? null
    if (src === null || src === '') return null
    const element = videoFor(src)
    return element === null ? null : element.readyState
  }

  /** Offer the open gate's answer; a silent call while there is none to give. */
  const answerGate = (): void => {
    if (!gate.answer(readiness())) return
    try {
      openPort()?.postMessage({ type: 'gateReady' })
    } catch {
      // A port that went away mid-write: the next gate is a new question.
    }
  }

  /** The room's view as last sent, so a panel built later starts painted (T223). */
  let lastView: RoomView | null = null

  /** The panel whose Join and Send this bridge has already wired. */
  let wired: Panel | null = null

  /**
   * This document's panel, wired the first time it exists. The frame's is built
   * after its port (T223); the top document's exists before it.
   *
   * T258 / D4: there is no Join here any more. A content script cannot ask the
   * browser for a site, so the panel's two verbs are Send and the pin.
   */
  const panelNow = (): Panel | null => {
    const panel = host.panel()
    if (panel !== null && panel !== wired) {
      wired = panel
      panel.onSend = (text: string): void => {
        openPort()?.postMessage({ type: 'chat', text })
      }
      // T224c: a pressed pin is the session's. The panel has already shown it in
      // this document; the background is how the other document hears it, and
      // its answer is what every document - this one included - then obeys.
      panel.onPin = (pinned: boolean): void => {
        openPort()?.postMessage({ type: 'pin', pinned })
      }
    }
    return panel
  }

  /** The port in hand, or null once the background went away. */
  let port: ChromePort | null = null

  /** T258: the room ended here - no port is ever opened again. */
  let closed = false

  /**
   * T258 / D3: the room ended here - Leave (R62), or the room's last member
   * going. This document is no longer the room's tab: the port closes, and the
   * frame takes the panel and every attribute away (`onEnded`).
   */
  const end = (): void => {
    closed = true
    const open = port
    port = null
    if (open !== null) {
      try {
        open.disconnect?.()
      } catch {
        // A port the browser already took away: there is nothing to close.
      }
    }
    host.onEnded?.()
  }

  /**
   * T258: a view that says there is no room is either the room ending here
   * (Leave) or a worker that has just woken and not yet rebuilt its room
   * (§10.2). Asking again tells them apart: after a Leave the joined record is
   * gone, and after a wake it is still there - so only the first takes this
   * document's panel and attributes away.
   */
  const stillJoined = async (): Promise<void> => {
    if (closed) return
    if (await askJoinedTab(runtime)) return
    end()
  }

  /** Wire one port: what comes in on it, and what happens when it dies. */
  const attach = (opened: ChromePort): void => {
    opened.onMessage.addListener((message: unknown) => {
      if (isViewMessage(message)) {
        lastView = message.view
        const panel = panelNow()
        if (panel !== null) applyView(panel, message.view)
        if (!message.view.joined) void stillJoined()
        return
      }
      if (isPanelHomeMessage(message)) {
        // T223 / ADR-059: the background has named the one document that draws
        // the panel. This frame either is it or is not; a panel built here is
        // painted at once from the room this bridge already holds.
        applyPanelHome(message.home)
        const built = panelNow()
        if (built !== null && lastView !== null) applyView(built, lastView)
        return
      }
      if (isPinMessage(message)) {
        // T224c / ADR-059: the session's pin, whichever document pressed it.
        applyPin(message.pinned)
        return
      }
      if (isReportsMessage(message)) {
        // The clock's answer, for the one frame that reports; and the count the
        // top document carries as `dataset.wpAddonSent` (T209).
        sender?.setRtt(message.rtt)
        if (isTopFrame()) document.documentElement.dataset.wpAddonSent = String(message.sent)
        return
      }
      if (isRoomFrameMessage(message)) {
        // T210: the room's decision, and the estimate it is read against. A frame
        // that is not holding the elected film has no element and does nothing.
        obey?.onFrame(message.frame, message.estimate)
        return
      }
      if (isSnapshotMessage(message)) {
        // T220 / D13: where the room is, as the join found it. The frame holding
        // the elected film applies it once; every other frame has no element and
        // does nothing. From that apply on, the ordinary corrector owns it.
        obey?.onWelcome(message.playback, message.estimate)
        return
      }
      if (isGateMessage(message)) {
        // T233 / §6.5: the room is waiting for this member's player. The gate is
        // asked of every frame; the one holding the elected film answers here if
        // it can play the seek, and every other frame has no player to read.
        gate.asked()
        answerGate()
      }
    })
    opened.onDisconnect.addListener(() => {
      // §10.2: the worker was stopped. The panel keeps the room it is showing and
      // offers Join again, in its own words - a press that can do nothing must
      // not look like one that worked, and neither must a room that went quiet
      // (D11). Nothing is invented here: the room's own sentences are the room's.
      if (port === opened) port = null
      if (sender !== null) {
        // T221b3: the cadence is **kept**, not stopped. A film that is playing
        // has a report to make, and making it is the page's own reason to come
        // back - the report opens a port if there is none, which is what wakes
        // the worker (§10.2), and the woken worker repaints the room to it. A
        // paused film sends nothing (ReportSender.tick), so a page with nothing
        // to say stays quiet instead of reconnecting on a timer.
        sender.onSend = (frame): void => {
          openPort()?.postMessage({ type: 'report', frame })
        }
      }
      if (obey !== null) {
        obey.onPersonEvent = null
        obey.stop()
      }
      // T223: a claim that cannot be sent is not lost - the next tick sends it
      // again as soon as there is a port, and a woken worker asks every frame
      // afresh anyway (D11).
      if (sendToBackground !== null) {
        sendToBackground = null
        told = null
      }
      panelNow()?.setReconnect(REJOIN_SENTENCE)
    })
    // T223: the port is this frame's way to say it owns the fullscreen element.
    sendToBackground = (message: unknown): boolean => {
      try {
        opened.postMessage(message)
        return true
      } catch {
        return false
      }
    }
    // A worker that has just woken knows nothing, so the claim goes again.
    reportPanelHome(true)
    if (sender !== null) {
      sender.onSend = (frame): void => {
        opened.postMessage({ type: 'report', frame })
      }
      // The cadence runs in every frame; a frame that was never told the winner
      // is its own has no film to read and sends nothing.
      sender.start()
    }
    if (obey !== null) {
      // §6.6's other half: a press that is not ours is a measurement the room may
      // want now rather than at the next beat. One report, built by the sender, so
      // the add-on still has exactly one verb on this channel (D1a).
      obey.onPersonEvent = (): void => {
        sender?.tick()
      }
      obey.start()
    }
  }

  /** Open a port. A stopped worker is started by the connect itself (§10.2). */
  const openPort = (): ChromePort | null => {
    if (closed) return null
    if (port !== null) return port
    try {
      const opened = runtime.connect({ name: ROOM_PORT })
      attach(opened)
      port = opened
      return opened
    } catch {
      return null
    }
  }

  /**
   * T221b3: come back if the worker went away, and only then. One port at a
   * time, opened by a reason and never by a timer, so a page with nothing to say
   * leaves the worker asleep and a phone's battery alone. The new port is told
   * the room by the background's own connect path (the view, the pin, the
   * panel's home and the room's playback), and `attach` sends this document's
   * fullscreen claim again - a woken worker has forgotten it.
   */
  const wake = (): void => {
    openPort()
  }

  // The panel's own verbs are wired by `panelNow`, the first time a panel
  // exists - which for a frame is after its port (T223).
  panelNow()

  openPort()

  return { wake, gate: answerGate, close: end }
}

/** The panel this page's script made, for the resize clamp and the key guard. */
let currentPanel: Panel | null = null

/**
 * The panel the window's key guard answers for (T211b). Null until the panel is
 * built; the guard itself is installed before the page's own scripts run, so it
 * cannot be second on the path (`installKeyGuard`).
 */
let guardPanel: Panel | null = null

let keyGuardInstalled = false

/**
 * Install the panel's key guard as early as this script runs (T211b). The
 * content script runs at `document_start` (both manifests), which is before any
 * page script, so the window-capture listener is registered before a site's own
 * window-capture shortcut handler - dispatch order within one target is
 * registration order, and this is the only order that closes the hole.
 *
 * It is installed in **every** frame (T223): the panel can be drawn in the
 * player's cross-origin frame, and that frame's site is exactly the one whose
 * `a`/`r`/arrows mean something. The panel does not exist yet; the guard asks for
 * it at event time and does nothing while it is absent - or while the panel is
 * hidden because another document draws it.
 */
function installPanelKeyGuard(): void {
  if (keyGuardInstalled) return
  keyGuardInstalled = true
  installKeyGuard(window, {
    isPanelEvent: (event: Event): boolean =>
      guardPanel !== null && !guardPanel.isHidden && pathHasHost(event, guardPanel.host),
    onPanelKey: (event: Event): boolean => guardPanel !== null && guardPanel.handleKey(event),
  })
}

/**
 * Run `start` once the document element exists. `document_start` is before the
 * parser has made any element, and the panel is appended to `documentElement`
 * (a site may replace `body`; T213 hardens that), so the panel waits for it -
 * the guard, which needs no DOM, does not.
 */
function whenDocumentElement(start: () => void): void {
  if (document.documentElement !== null) {
    start()
    return
  }
  const ready = (): void => {
    if (document.documentElement === null) return
    document.removeEventListener('readystatechange', ready)
    start()
  }
  document.addEventListener('readystatechange', ready)
}

/**
 * Where this script does its work, when it is running in a page.
 *
 * T258 / D3: the order is the ticket's. The key guard goes on **synchronously,
 * first** - it is the one thing that must not arrive late, or a page's own
 * capture listener would hear the person typing (ticket 211b's measured fault).
 * Everything that reads the page waits for one answer from the background: is
 * this tab the room's own? A frame whose tab is not joined builds no panel,
 * writes no attribute, opens no port and sends no report.
 */
export function run(): void {
  // Every frame, not only the top one (T223): the panel can be drawn in a
  // cross-origin player frame, and the guard has to be registered before that
  // frame's own scripts, which run after this one at `document_start`.
  //
  // T264: unless this document already holds a live boot of this script. A
  // second injection of the same bundle then installs no second key guard (the
  // first boot's is on the window, and `keys.ts` answering twice would be two
  // listeners per key), and `beginFrame` adds nothing else. A fresh page, and a
  // live boot whose panel a page took away, still get a guard.
  if (bootStep(pageBootSite()) !== 'rejoin') installPanelKeyGuard()
  whenDocumentElement(() => {
    void beginFrame()
  })
}

/**
 * This document's half, begun only when the background says this tab is the
 * room's own (T258 / D3). Every frame asks, not only the top one, because the
 * bridge runs in the player's frame too - and the ask is the page's one question
 * about itself, so a tab that is not the room's draws nothing at all.
 *
 * `begin` is `start` in the page and a one-call stand-in in a unit case; the
 * answer is whether this document began anything at all.
 *
 * T264: a document that already holds a live boot of this script is answered
 * without a second boot - Join, Leave, Join is one document, one panel, one set
 * of key listeners, one port and one poll. The marks are written before `begin`
 * so a boot that throws still leaves the fact that it started, and `Leave` (T258)
 * clears them so the join after it is a fresh one.
 */
export async function beginFrame(
  runtime: ChromeRuntime | null = chromeRuntime(),
  begin: (step: BootStep) => void = start,
  site: BootSite | null = null,
): Promise<boolean> {
  if (!(await askJoinedTab(runtime))) return false
  const where = site ?? pageBootSite()
  const step = bootStep(where)
  // Nothing is added to a document that has a live boot: no guard, no listener,
  // no port, no poll, no panel - it already holds them.
  if (step === 'rejoin') return false
  const element = where.root.documentElement
  if (element !== null) element.dataset.wpAddon = version
  begin(step)
  return true
}

/** What a repair needs from the document it runs in; stand-ins in a unit case. */
export interface RepairSite {
  /** Draw the one panel this repair stands in for. */
  draw: () => Panel
  /** Where the document keeps its panel - and where Leave puts it back to none. */
  keep: (panel: Panel | null) => void
  /** Open the rebuilt panel's own port (`connectRoom` in a page). */
  connect: (host: RoomBridgeHost) => void
  /** The document `leaveDocument` takes the marks from. */
  root: Document
}

/**
 * T264 / T268: the "live mark, no panel" repair's whole half.
 *
 * A page took the live boot's panel away, so one is drawn again, painted over
 * its own port. It adds nothing else: the live boot still owns the poll, the
 * listeners, the election and the fullscreen claim, and a second of each would
 * be the very doubling T264 removes. The rebuilt panel ends exactly as a booted
 * one does (T268) - Leave's `onEnded` takes it and every mark the page half wrote
 * with it, instead of leaving an orphan on the page.
 */
export function repairPanel(site: RepairSite): void {
  const panel = site.draw()
  site.keep(panel)
  site.connect({
    panel: () => panel,
    sender: null,
    obey: null,
    onEnded: (): void => {
      leaveDocument(panel, site.root)
      site.keep(null)
    },
  })
}

function start(step: BootStep = 'fresh'): void {
  if (step === 'rejoin') return
  boot()
  const top = isTopFrame()
  if (step === 'panel') {
    // T264: the mark says a boot is live here but the panel is gone - a page took
    // the host away. Draw one again, painted over its own port, and add nothing
    // else: the live boot still owns the poll, the listeners, the election and
    // the fullscreen claim, so a second of each would be the very doubling this
    // ticket removes.
    repairPanel({
      draw: () => new Panel(),
      // T211b: the guard this boot installed (a repair is not a `rejoin`, so
      // `run` put one on the window) answers for this panel from now on.
      keep: (panel) => {
        currentPanel = panel
        guardPanel = panel
      },
      connect: connectRoom,
      root: document,
    })
    return
  }
  const reporter = top ? new FilmReporter() : null
  // Every frame has one: the elected film is only ever in one of them, and the
  // top frame is what says which (`ELECTED_KIND`).
  const sender = new ReportSender({ find: videoFor })
  // T210's half, following the same signal: whichever frame holds the elected
  // element is the one that obeys the room.
  const obey = new ObeyPlayer({ find: videoFor })
  const follow = (film: { src: string; frameHref: string } | null): void => {
    const mine = film !== null && film.frameHref === location.href ? { src: film.src } : null
    sender.setFilm(mine)
    obey.setFilm(mine)
  }

  let bridge: RoomBridge | null = null
  let interval: ReturnType<typeof setInterval> | null = null

  /**
   * T258 / R62: the room ended on this page - Leave, or the room's last member
   * going. This document is the person's plain page again: the port closes, the
   * poll stops (so a page the add-on has left sends no report), the panel goes,
   * and every attribute the page half wrote goes with it. Idempotent, because the
   * bridge's own end comes back through `onEnded`.
   */
  let ended = false
  const end = (): void => {
    if (ended) return
    ended = true
    if (interval !== null) clearInterval(interval)
    bridge?.close()
    sender.stop()
    obey.stop()
    leaveDocument(currentPanel ?? framePanel)
    currentPanel = null
    framePanel = null
    guardPanel = null
  }

  if (top) {
    // Nothing has been sent yet; a read before the first report says 0 rather
    // than undefined (T209's live check reads this twice).
    document.documentElement.dataset.wpAddonSent = '0'
    // T223: before any fullscreen, the panel is the top document's (D4's
    // default). `applyPanelHome` is what changes this, and it is the read.
    document.documentElement.dataset.wpAddonPanel = 'top'
  }

  window.addEventListener('message', (event: MessageEvent) => {
    if (reporter !== null && isCandidatesMessage(event.data)) {
      reporter.report(event.data, event.source === null ? null : (event.source as Window))
      return
    }
    if (reporter !== null && isPanelHereMessage(event.data)) {
      // T223: a frame's own word on the panel it holds. The top document cannot
      // read a cross-origin frame, so this record is how a check can.
      document.documentElement.dataset.wpAddonFramePanel = event.data.hosts > 0
        ? JSON.stringify({ frameHref: event.data.frameHref, hosts: event.data.hosts })
        : ''
      return
    }
    if (isElectedMessage(event.data) && event.data.frameHref === location.href) {
      follow(event.data.src === null ? null : { src: event.data.src, frameHref: location.href })
    }
  })

  // T223: a fullscreen change is reported at once rather than at the next tick.
  // The tick stays the belt to this brace: a frame the page around it fullscreens
  // sees no change of its own at all (measured 2026-11-28).
  document.addEventListener('fullscreenchange', () => {
    reportPanelHome()
  })

  if (reporter !== null) {
    // The top document's own winner never takes the postMessage route.
    reporter.onWinner = follow
    if (existingPanel() === null) {
      currentPanel = new Panel()
      // T211b: the guard installed at document_start answers for this panel now.
      guardPanel = currentPanel
      // The panel is the room's own face, so the room's bridge comes with it.
      bridge = connectRoom({ panel: () => currentPanel, sender, obey, onEnded: end })
    }
    // A window that grew or shrank keeps the panel on the screen (the ticket's "clamped").
    window.addEventListener('resize', () => {
      if (currentPanel !== null) currentPanel.place(currentPanel.positionNow)
    })
  } else {
    // A subframe: no panel of its own unless it owns the fullscreen element
    // (T223), but its film may be the one the room hears about.
    bridge = connectRoom({ panel: () => framePanel, sender, obey, onEnded: end })
  }

  // T221b3 / D11: the page's own reasons to bring a dead port back. A fullscreen
  // press is a reason in every frame (the top document's - a frame the page
  // around it fullscreens sees no change of its own, T223), and so is a person
  // coming back to the tab, which is what a page left open all evening looks
  // like. Neither is a timer, so a tab nobody is looking at stays asleep; both
  // are one call, and `wake` does nothing while a port is open.
  if (bridge !== null) {
    const wake = (): void => {
      bridge?.wake()
    }
    document.addEventListener('fullscreenchange', wake)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') wake()
    })
  }

  const tick = (): void => {
    // T258: a page the add-on has left has nothing to say - no claim, no gate
    // answer, no report.
    if (ended) return
    // T223: every frame tells the background whether it owns the fullscreen
    // element. One report per change, so the poll costs a comparison.
    reportPanelHome()
    // T233: a film that reached the gate's ready state after the frame arrived
    // answers here, well inside §6.5's 8 s deadline.
    bridge?.gate()
    if (reporter === null) {
      postCandidates()
      return
    }
    reporter.reportOwn(describeFrame())
  }

  tick()
  interval = setInterval(tick, POLL_INTERVAL_MS)
}

// A content script runs as soon as it is injected; the guard is only so that
// importing this module outside a page (a test) does not throw.
if (typeof document !== 'undefined' && typeof window !== 'undefined') run()

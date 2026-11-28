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
 * The panel and the socket arrive in 207/208; this ticket only measures.
 */
import { electFilm, type FrameVideos, type FrameVideo } from './election.ts'
import { PLAYER_REPORT_TTL_MS } from '../../src/shared/player.ts'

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

/** How often a frame reports: section 10.1's "about 1 s", which is the poll. */
export const REPORT_INTERVAL_MS = 1000

/** What a frame posts. Deliberately only what the election reads. */
export interface CandidatesMessage {
  kind: typeof CANDIDATES_KIND
  frameHref: string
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
 * `PLAYER_REPORT_TTL_MS` - the same expiry the app's own election uses.
 */
type FrameMemory = { frameHref: string; candidates: FrameVideo[]; at: number }

/**
 * The top frame's side: records each frame's list, elects, and writes the one
 * attribute (D4). The top document's own list is kept separately so it is
 * always index 0 - the tie-break's "shallower frame".
 */
export class FilmReporter {
  private readonly frames = new Map<string, FrameMemory>()
  private own: FrameVideo[] = []
  private written: string | null = null

  /** Record the top document's own candidates: depth 0. */
  reportOwn(candidates: FrameVideo[]): void {
    this.own = candidates
    this.elect()
  }

  /** Record a frame's report (`CandidatesMessage`), keyed by its own href. */
  report(message: CandidatesMessage, now: number = Date.now()): void {
    if (typeof message.frameHref !== 'string' || !Array.isArray(message.candidates)) return
    this.frames.set(message.frameHref, {
      frameHref: message.frameHref,
      candidates: message.candidates,
      at: now,
    })
    this.elect(now)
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
   */
  elect(now: number = Date.now()): void {
    const winner = electFilm(this.liveFrames(now))
    const next = JSON.stringify(winner)
    if (next === this.written) return
    this.written = next
    document.documentElement.dataset.wpAddonFilm = next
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

/** One frame's report to the top window: cross-origin included, so `'*'`. */
export function postCandidates(top: Window | null = window.top, href: string = location.href): void {
  if (top === null) return
  const message: CandidatesMessage = { kind: CANDIDATES_KIND, frameHref: href, candidates: describeFrame() }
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
  const message = data as { kind?: unknown; frameHref?: unknown; candidates?: unknown }
  return message.kind === CANDIDATES_KIND
    && typeof message.frameHref === 'string'
    && Array.isArray(message.candidates)
}

/** Where this script does its work, when it is running in a page. */
export function run(): void {
  boot()
  const top = isTopFrame()
  const reporter = top ? new FilmReporter() : null

  if (reporter !== null) {
    window.addEventListener('message', (event: MessageEvent) => {
      if (isCandidatesMessage(event.data)) reporter.report(event.data)
    })
  }

  const tick = (): void => {
    if (reporter === null) {
      postCandidates()
      return
    }
    reporter.reportOwn(describeFrame())
  }

  tick()
  setInterval(tick, REPORT_INTERVAL_MS)
}

// A content script runs as soon as it is injected; the guard is only so that
// importing this module outside a page (a test) does not throw.
if (typeof document !== 'undefined' && typeof window !== 'undefined') run()

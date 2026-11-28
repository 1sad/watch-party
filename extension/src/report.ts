/**
 * The add-on tells the room where its film is (T209).
 *
 * D1a: the add-on is a guest. It **reports**, it never initiates - it sends no
 * `play`/`pause`/`seek` at all, and the sidecar would refuse one
 * (`applyCommand` -> `not_controller`, `src/server/room.ts:494`). So this file
 * has one verb and the room's own frame shape: `src/shared/protocol.ts:313-324`.
 *
 * The frame is §5's `report`: a **measurement**, never a command, so it cannot
 * move `playback` or `revision` (§4.3 invariant 1). The field names are the
 * point - `position`, not `currentTime`; `buffered`, `rate`, and a finite `rtt`
 * from the clock 208 keeps (`extension/src/room.ts`). A report the sidecar cannot
 * read is dropped without a word (`src/server/socket.ts:554-563`), so the shape
 * is checked here rather than argued about later.
 *
 * The cadence is the app's own constant, `REPORT_INTERVAL_MS` (3 s,
 * `src/shared/timing.ts:18`), imported and never re-typed (AGENTS.md's one-copy
 * rule).
 *
 * The sender is what follows a re-election: the site may swap its player, so it
 * lets go of the old element and takes the new one. It reads, it attaches
 * nothing to the page - the DOM belongs to `content.ts`, and this module only
 * touches the three numbers a `<video>` exposes, which is why `node --test`
 * imports it directly (D2).
 */
import type { ReportFrame } from '../../src/shared/protocol.ts'
import { REPORT_INTERVAL_MS } from '../../src/shared/timing.ts'
import { liveTimers, type Timers } from './room.ts'

/**
 * A film, as much of it as a report needs. `HTMLVideoElement` fits it, and so
 * does a plain object in a test - nothing here is a DOM call.
 */
export interface VideoLike {
  currentTime: number
  playbackRate: number
  readyState: number
  paused: boolean
  buffered: { length: number; end(index: number): number } | null
}

/** A finite number, or the fallback. A NaN must never reach the wire. */
function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/**
 * The end of the last buffered range, in media seconds: the app's own reading
 * (`src/ui/Player.svelte`'s `sendReport`). An empty, detached or refusing
 * `TimeRanges` has no end, and 0 is the honest answer (§6.7 reads `< 3` as
 * buffering, so 0 holds a nudge off).
 */
export function bufferedEnd(video: Partial<VideoLike>): number {
  try {
    const ranges = video.buffered
    if (ranges === null || ranges === undefined || ranges.length <= 0) return 0
    return Math.max(0, finiteOr(ranges.end(ranges.length - 1), 0))
  } catch {
    return 0
  }
}

/**
 * §5's `report` from the elected element's own numbers. `rtt` is the clock's
 * last answer (`RoomClient.rtt`, 208); a value that is not a finite number
 * becomes 0 rather than a frame the room silently throws away.
 */
export function buildReport(video: VideoLike, rtt: number): ReportFrame {
  return {
    type: 'report',
    position: finiteOr(video.currentTime, 0),
    readyState: finiteOr(video.readyState, 0),
    buffered: bufferedEnd(video),
    rate: finiteOr(video.playbackRate, 1),
    rtt: Math.max(0, finiteOr(rtt, 0)),
  }
}

/** The five numbers a report carries, named once: the fields are copied, never spread. */
const REPORT_NUMBERS = ['position', 'readyState', 'buffered', 'rate', 'rtt'] as const

/**
 * A frame a page handed over, as data: the five numbers are copied one by one
 * and nothing else comes with them. This is the safety line made mechanical - a
 * doctored port message cannot smuggle `playback`, `revision` or a second
 * frame type into the room through the report path.
 */
export function sanitiseReport(value: unknown): ReportFrame | null {
  if (typeof value !== 'object' || value === null) return null
  const frame = value as Record<string, unknown>
  if (frame.type !== 'report') return null
  for (const key of REPORT_NUMBERS) {
    if (typeof frame[key] !== 'number' || !Number.isFinite(frame[key] as number)) return null
  }
  return {
    type: 'report',
    position: frame.position as number,
    readyState: frame.readyState as number,
    buffered: frame.buffered as number,
    rate: frame.rate as number,
    rtt: frame.rtt as number,
  }
}

export interface ReportSenderOptions {
  /** The element with this source, in **this** document, or null (it may load later). */
  find: (src: string) => VideoLike | null
  /** The app's own cadence, unless a test holds the timers still. */
  tickMs?: number
  timers?: Timers
}

/**
 * One report every `REPORT_INTERVAL_MS` while the film plays, for the one
 * element the election chose. Every frame of the page runs one of these; the
 * top frame tells each of them whether the winner is theirs (`content.ts`), so
 * exactly one sender on the page is ever holding an element.
 */
export class ReportSender {
  /** Where a built frame goes: the background's port. Set by `content.ts`. */
  onSend: ((frame: ReportFrame) => void) | null = null

  private readonly find: (src: string) => VideoLike | null
  private readonly tickMs: number
  private readonly timers: Timers
  private film: string | null = null
  private element: VideoLike | null = null
  private rtt: number | null = null
  private timer: unknown = null
  private stopped = true

  constructor(options: ReportSenderOptions) {
    this.find = options.find
    this.tickMs = options.tickMs ?? REPORT_INTERVAL_MS
    this.timers = options.timers ?? liveTimers
  }

  /** Whether a film element is being held right now. */
  get attached(): boolean {
    return this.element !== null
  }

  /** The source this sender is following, or null. */
  get source(): string | null {
    return this.film
  }

  /**
   * Follow the elected film, or none: null means it is another frame's, or the
   * page has none. A changed source is the site swapping its player, so the old
   * element is let go of **before** the new one is found - nothing keeps
   * reporting from a player the page has thrown away.
   */
  setFilm(film: { src: string } | null): void {
    const src = film !== null && typeof film.src === 'string' && film.src !== '' ? film.src : null
    if (src === this.film) return
    this.element = null
    this.film = src
    this.attach()
  }

  /**
   * The clock's last answer. `null` means no `pong` has arrived yet, and a
   * report is not sent until one has: the room wants a real round trip, not a
   * zero standing in for one.
   */
  setRtt(rtt: number | null): void {
    this.rtt = typeof rtt === 'number' && Number.isFinite(rtt) ? Math.max(0, rtt) : null
  }

  /** Start the cadence. */
  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.timer = this.timers.every(() => {
      this.tick()
    }, this.tickMs)
  }

  /** Stop the cadence and let go of the element. */
  stop(): void {
    this.stopped = true
    this.element = null
    if (this.timer !== null) {
      this.timers.cancel(this.timer)
      this.timer = null
    }
  }

  /**
   * One cadence beat: build the frame and hand it over, or nothing. Silent
   * while the film is paused (§5: "every 3 s **while playing**"), while there is
   * no clock answer yet, and while the elected element is not in this document.
   * Returns the frame it sent, which is what a test reads.
   */
  tick(): ReportFrame | null {
    if (this.film === null || this.rtt === null) return null
    if (this.element === null) this.attach()
    const element = this.element
    if (element === null || element.paused !== false) return null
    const frame = buildReport(element, this.rtt)
    this.onSend?.(frame)
    return frame
  }

  private attach(): void {
    this.element = this.film === null ? null : this.find(this.film)
  }
}

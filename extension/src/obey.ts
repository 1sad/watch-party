/**
 * The add-on obeys the room (T210).
 *
 * D1: the add-on is a fourth client of the same protocol, so its timing maths
 * is imported from `src/shared/`, never re-typed (AGENTS.md's one-copy rule):
 * `decideCorrection`/`nudgeRateAt`/`expected`/`authorityNow` from `timing.ts`
 * and `createEchoSet` from `echo.ts`. What this file holds is the **wiring** -
 * which frame comes in, which call on the `<video>` goes out - and nothing else.
 *
 * D1a: it obeys. The room's `state` moves the elected element, the room's
 * `nudge` is held for its authority bound, and the snapshot a join carries is the
 * one apply a late arrival gets (T220, `onWelcome`); this module never sends a
 * command (§5's `play`/`pause`/`seek` from a guest is `not_controller`), and a
 * person's own press is only passed on as the measurement the page already has a
 * channel for (`onPersonEvent`, which `content.ts` wires to one `report`).
 *
 * The ladder's own numbers stay where they live: the deadband (ADR-039), the
 * 0.125 s nudge stop (T198), the 4 s / 1.75 s seek thresholds, and §6.7's "never
 * nudge a starved client" are all inside `decideCorrection` - so the video's
 * **real** `readyState` is passed in rather than the rule being restated here.
 *
 * §6.6: a programmatic `play()`, `pause()` or `currentTime =` fires the same
 * events as a person clicking, so each write is preceded by its entry in the
 * app's own echo set and the event it causes is consumed rather than reported.
 * That is what keeps the add-on from answering its own correction, which is the
 * ping-pong `dataset.wpAddonSent` (T209) is the readout for.
 *
 * Offsets stay at zero (spec §4.5, D10): `Playback` carries no timeline offset
 * in this session, and the clock estimate the arithmetic needs is the
 * background's own (D3), handed over with each frame rather than estimated a
 * second time in the page.
 */
import type { NudgeFrame, Playback, StateFrame } from '../../src/shared/protocol.ts'
import { createEchoSet, type EchoKind } from '../../src/shared/echo.ts'
import {
  NUDGE_WATCH_MS,
  SEEK_SKIP_SECONDS,
  STRIKES_BEFORE_CORRECTION,
  authorityNow,
  decideCorrection,
  expected,
  nudgeRateAt,
  nudgeSettled,
  type NudgeHold,
  type OffsetEstimate,
} from '../../src/shared/timing.ts'
import { liveTimers, type Timers } from './room.ts'

/**
 * A film, as far as obeying it needs: the four numbers and the two calls. An
 * `HTMLVideoElement` fits it, and so does a plain object in a test - no DOM call
 * is made except the three the ticket names.
 */
export interface ObeyVideo {
  currentTime: number
  playbackRate: number
  readyState: number
  paused: boolean
  play(): unknown
  pause(): void
  /** The three §6.6 events. Absent on a plain test object that never fires one. */
  addEventListener?(type: EchoKind, listener: () => void): void
}

export interface ObeyPlayerOptions {
  /** The element with this source, in **this** document, or null. */
  find: (src: string) => ObeyVideo | null
  /** Wall clock, for §6.1's `authorityNow()`; the echo set has its own monotonic one. */
  now?: () => number
  /** The monotonic clock `performance.now()` gives `echo.ts`. */
  localNow?: () => number
  timers?: Timers
  /** How often a held nudge and a scheduled start are re-examined. */
  watchMs?: number
}

/** One room frame the page was given, as the background relayed it. */
export type RoomFrame = StateFrame | NudgeFrame

/** §6.6's three events, named once here for the listeners below. */
const ECHO_KINDS = ['play', 'pause', 'seeked'] as const satisfies readonly EchoKind[]

/**
 * The elected element's obeying half. One per frame of the page, like the report
 * sender: only the frame the top document named as the winner holds an element,
 * so exactly one of them ever moves a playhead.
 */
export class ObeyPlayer {
  /**
   * A press that was **not** ours: the page turns it into the one measurement it
   * may send (T209's `report`). A press the echo set claims is silent.
   */
  onPersonEvent: (() => void) | null = null

  private readonly find: (src: string) => ObeyVideo | null
  private readonly now: () => number
  private readonly localNow: () => number
  private readonly timers: Timers
  private readonly watchMs: number
  private readonly echoes = createEchoSet()

  private film: string | null = null
  private element: ObeyVideo | null = null
  /** The element this player has its echo listeners on (T221b1). */
  private listening: ObeyVideo | null = null
  private estimate: OffsetEstimate | null = null
  private playback: Playback | null = null
  private hold: NudgeHold | null = null
  /** Whether the join's snapshot has had its one apply (T220, D13). */
  private welcomed = false
  /** The authority instant of our last own correction, for §6.3's 5 s spacing. */
  private lastCorrectionAt: number | null = null
  private timer: unknown = null
  private stopped = true

  constructor(options: ObeyPlayerOptions) {
    this.find = options.find
    this.now = options.now ?? ((): number => Date.now())
    this.localNow = options.localNow ?? ((): number => performance.now())
    this.timers = options.timers ?? liveTimers
    this.watchMs = options.watchMs ?? NUDGE_WATCH_MS
  }

  /** Whether an element is being held right now. */
  get attached(): boolean {
    return this.element !== null
  }

  /** The source being obeyed, or null. */
  get source(): string | null {
    return this.film
  }

  /** The rate currently held for the room's nudge, or 1: what a test reads. */
  get rate(): number {
    return this.element === null ? 1 : this.element.playbackRate
  }

  /**
   * Follow the elected film, or none - the same signal the report sender gets
   * (`content.ts`). A changed source is the site swapping its player, so the old
   * element is let go of before the new one is found.
   *
   * T221b1: the **first** film this player is given keeps the position a
   * snapshot held for it, and is placed at once. A page that loads into a room
   * hears the room before its own election has found the element - the snapshot
   * rides on the port, the election runs on the page's first tick - and
   * `onWelcome` holds the playback for exactly that moment. Dropping it here left
   * the film at zero while the room played and `welcomed` refused every later
   * snapshot, which is the second half of 221b's fault (a reload after a stopped
   * worker never recovered).
   */
  setFilm(film: { src: string } | null): void {
    const src = film !== null && typeof film.src === 'string' && film.src !== '' ? film.src : null
    if (src === this.film) return
    const held = this.film === null ? this.playback : null
    this.release()
    this.film = src
    this.attach()
    if (held !== null) {
      this.playback = held
      this.step()
    }
  }

  /**
   * Start watching: a held nudge expires and a scheduled start is a beat, both by time.
   *
   * T221b1: a stopped worker kills the page's port (§10.2), and a dead port is
   * what `stop()` is for - so what `start()` is handed is a page with nothing to
   * obey with. Two things have to come back with it, and neither does by itself:
   *
   * - the **element**, which `stop()` let go of. The election does not fire again
   *   (the film did not change, so nobody re-tells this frame it is the winner),
   *   and `step()` moves nothing while `element` is null;
   * - the join's **one apply**, which `welcomed` refuses from the first welcome
   *   on - correctly, while the position it placed is still there. Here it is
   *   not: the page has no playhead of its own any more, so the snapshot the
   *   woken worker sends to the new port is a join again.
   *
   * Without both, a rejoined page reads the room's code and its film stands still
   * while the room plays (221b's read 2).
   */
  start(): void {
    if (!this.stopped) return
    this.stopped = false
    if (this.element === null) this.attach()
    this.welcomed = false
    this.timer = this.timers.every(() => {
      this.step()
    }, this.watchMs)
  }

  /** Stop watching and let go of the element. */
  stop(): void {
    this.stopped = true
    this.release()
    if (this.timer !== null) {
      this.timers.cancel(this.timer)
      this.timer = null
    }
  }

  /**
   * The room's playback as the join found it (T220, D13): one apply, at join.
   *
   * The app's own page treats `welcome.room.playback` as the command that puts a
   * late arrival where the room is - `Player.svelte`'s `applyState()` seeks to
   * `expected(playback, now)`, the same `expected` called here, and then sets the
   * room's play state. The add-on discarded that snapshot, so a friend who joined
   * mid-film was walked in by §6.3's ladder, one correction and one deadband at a
   * time. This is that apply, made once: inside ADR-039's 0.25 s band by
   * construction, so the corrector that takes over has nothing to correct.
   *
   * One apply and no second: a later `welcome` - a reconnect, or the background
   * repeating the snapshot to a second page - is not a new command, because from
   * here the ordinary corrector owns the playhead. The seek goes through §6.6's
   * set like every other write in this file, so the room never hears it back as
   * the friend's own press (ADR-030's one writer).
   *
   * A room with no film yet carries no `playback`: nothing is applied, and a
   * later snapshot may still be the join's.
   */
  onWelcome(playback: Playback | null, estimate: OffsetEstimate): void {
    if (playback === null || this.welcomed) return
    this.welcomed = true
    this.estimate = estimate
    this.playback = playback
    // The room spoke: §6.3's 5 s spacing is measured from here, not spent on it.
    this.lastCorrectionAt = null
    const video = this.element
    // The app's own two guards, in the same order: a frame with no elected film,
    // and an element with no metadata yet. `playback` is held from here on, so
    // `step()` places the film as soon as either one is there.
    if (video === null || video.readyState < 1) return
    const now = authorityNow(this.now(), estimate)
    const startAt = playback.startAt
    const scheduled =
      playback.playing && typeof startAt === 'number' && Number.isFinite(startAt) && startAt > now
    // §6.4's beat is `step()`'s own rule, already: a snapshot that is still
    // waiting for one is placed where the beat starts from and paused until it,
    // rather than projected to `startAt` and then put back by the next look.
    this.seekTo(scheduled ? playback.position : expected(playback, now))
    if (!playback.playing || scheduled) this.pauseVideo()
    else this.playVideo()
  }

  /**
   * One frame from the room, and the clock estimate it was read against. A
   * `state` is the room's decision: the ladder takes its step with the room's own
   * instant as `nowMs`. A `nudge` is §6.3's rate and its authority bound, held
   * through `nudgeRateAt` so a lost restore cannot leave the page sped up.
   */
  onFrame(frame: RoomFrame, estimate: OffsetEstimate): void {
    if (typeof frame !== 'object' || frame === null) return
    this.estimate = estimate
    if (frame.type === 'nudge') {
      this.applyHold({ rate: frame.rate, untilAuthorityMs: frame.untilAuthorityMs })
      return
    }
    if (frame.type !== 'state' || typeof frame.playback !== 'object' || frame.playback === null) return
    this.playback = frame.playback
    // The room spoke: its decision is not one of our corrections, so §6.3's
    // spacing is measured from this instant rather than refusing it.
    this.lastCorrectionAt = null
    this.step()
  }

  /**
   * One look at the elected element: the room's play/pause first (that is a fact,
   * not drift), then §6.3's ladder for the residual gap. Returns the action taken,
   * which is what a test reads.
   */
  step(): 'none' | 'play' | 'pause' | 'nudge' | 'seek' | 'snap' | 'wait' {
    const estimate = this.estimate
    if (estimate === null) return 'none'
    const now = authorityNow(this.now(), estimate)

    // §6.3's last rule comes first, and holds whether or not the room said
    // anything new: a rate that has passed its bound goes back to 1 by itself,
    // so a lost restore cannot leave the page sped up.
    if (this.hold !== null && nudgeRateAt(this.hold, now) !== this.hold.rate) this.endHold()

    const video = this.element
    const playback = this.playback
    if (video === null || playback === null) return 'none'
    const target = expected(playback, now)

    // §6.4: a play that settles a beat is not "play now". The element holds at
    // the room's position until `startAt`, then the next look starts it - an
    // element that ran ahead of the beat would only be nudged back.
    const startAt = playback.startAt
    const scheduled =
      playback.playing && typeof startAt === 'number' && Number.isFinite(startAt) && startAt > now
    if (scheduled) {
      if (!video.paused) this.pauseVideo()
      if (Math.abs(video.currentTime - playback.position) > SEEK_SKIP_SECONDS) this.seekTo(playback.position)
      return 'wait'
    }

    const drift = video.currentTime - target

    if (!playback.playing) {
      if (!video.paused) this.pauseVideo()
    } else if (video.paused) {
      this.playVideo()
    }

    // The room has already decided this member's rate (§6.3's one correction, to
    // that member only), so the ladder waits while it is held: deciding again on
    // the same gap would fight the frame that just arrived. T198's settle margin
    // ends it early, and the bound above ends it anyway.
    if (this.hold !== null) {
      if (!nudgeSettled(drift)) return 'nudge'
      this.endHold()
    }

    const correction = decideCorrection({
      drift,
      playing: playback.playing,
      // §6.7's rule is `decideCorrection`'s own: it is handed what the element
      // reports, never a guess and never a restatement of the rule.
      readyState: video.readyState,
      // A `state` is the room's decision, not one bad report: the strike guard
      // exists to stop a measurement moving a window, and this is not one.
      driftStrikes: STRIKES_BEFORE_CORRECTION,
      lastCorrectionAt: this.lastCorrectionAt,
      nowMs: now,
      target,
    })

    switch (correction.action) {
      case 'nudge':
        this.lastCorrectionAt = now
        this.applyHold({
          rate: correction.rate,
          untilAuthorityMs: correction.untilAuthorityMs ?? now + this.watchMs,
        })
        return 'nudge'
      case 'seek':
      case 'snap':
        this.lastCorrectionAt = now
        this.seekTo(typeof correction.target === 'number' ? correction.target : target)
        return correction.action
      default:
        return 'none'
    }
  }

  private attach(): void {
    this.element = this.film === null ? null : this.find(this.film)
    const element = this.element
    if (element === null || typeof element.addEventListener !== 'function') return
    // T221b1: a re-attach (a port that came back) finds the same element the
    // stopped player let go of. Listening twice would hand one echo back as a
    // person's press, so the element that is already heard is not wired again.
    if (element === this.listening) return
    this.listening = element
    for (const kind of ECHO_KINDS) {
      element.addEventListener(kind, () => {
        this.heard(kind)
      })
    }
  }

  private release(): void {
    this.element = null
    this.playback = null
    this.hold = null
    this.lastCorrectionAt = null
  }

  /** §6.6: our own event is consumed and says nothing; a person's is passed on. */
  private heard(kind: EchoKind): void {
    if (this.echoes.consume(kind, this.localNow())) return
    this.onPersonEvent?.()
  }

  private playVideo(): void {
    const video = this.element
    if (video === null || !video.paused) return
    this.echoes.expect('play', this.localNow())
    try {
      const started = video.play()
      // A refused play() (an unmuted autoplay policy, a dead stream) fires no
      // event, so its echo entry would sit there until it expired; nothing is
      // invented about it here.
      if (typeof (started as Promise<void>)?.catch === 'function') {
        ;(started as Promise<void>).catch(() => {})
      }
    } catch {
      // The page refused: its own error, and the next beat tries again.
    }
  }

  private pauseVideo(): void {
    const video = this.element
    if (video === null || video.paused) return
    this.echoes.expect('pause', this.localNow())
    try {
      video.pause()
    } catch {
      // A detached element: nothing to pause.
    }
  }

  private seekTo(target: number): void {
    const video = this.element
    if (video === null || !Number.isFinite(target)) return
    // §5's 0.3 s window: a target the element is already at is not a move, and
    // writing it would fire a `seeked` nobody asked for.
    if (video.readyState >= 1 && Math.abs(video.currentTime - target) <= SEEK_SKIP_SECONDS) return
    this.echoes.expect('seeked', this.localNow())
    try {
      video.currentTime = target
    } catch {
      // A seek the page refused is not a position of ours to report.
    }
  }

  private applyHold(hold: NudgeHold): void {
    this.hold = hold
    const video = this.element
    if (video === null) return
    const estimate = this.estimate
    // The frame's own estimate normally; with none, this instant is read on the
    // local clock, which can only make the bound arrive sooner, never later.
    const rate = nudgeRateAt(hold, estimate === null ? this.now() : authorityNow(this.now(), estimate))
    if (video.playbackRate !== rate) video.playbackRate = rate
  }

  private endHold(): void {
    this.hold = null
    const video = this.element
    if (video !== null && video.playbackRate !== 1) video.playbackRate = 1
  }
}

/**
 * T228 / `spec.md` §14 row 1: "a member's connection drops: rejoin with the same
 * id, resync from snapshot, no room disruption".
 *
 * The server's half of that row has shipped: a socket that returns with the seat
 * id and its proof is re-seated under the same row, and its `welcome` already
 * carries the snapshot and the chat tail (`src/server/socket.ts`,
 * `src/server/room.ts`). What was missing is the page re-dialling at all: until
 * this ticket a close with no `roomOver` left one line on screen and waited for
 * a person (`App.svelte`'s `loseConnection`).
 *
 * So this module is the ladder and nothing else: how long to wait before the
 * next re-dial, and the three endings that mean there is nothing left to
 * rejoin. It never opens a socket - the caller hands it a `dial` and its own
 * timers, so it holds no DOM and a unit test can drive it without waiting.
 *
 * The ladder lives here, not in `App.svelte`, for the reason `ui/room-view.ts`
 * gives: this project has no DOM test, so a rule kept only inside the component
 * is a rule nothing checks.
 */

/**
 * The wait before the first re-dial. Half a second is under the eye's next
 * glance and long enough that a socket the sidecar is still tearing down does
 * not meet its own replacement.
 */
export const FIRST_RETRY_MS = 500

/**
 * Where the doubling stops: a room that is still unreachable after a minute of
 * trying is not helped by waiting longer between tries, and §14's row is about
 * a dropped connection rather than a sidecar that has gone for good.
 */
export const MAX_RETRY_MS = 5000

/**
 * The wait before attempt `attempt`, counting from 0 for the first re-dial:
 * 0.5 s, 1 s, 2 s, 4 s, then the 5 s cap for every attempt after that.
 */
export function retryDelayMs(attempt: number): number {
  // A number this function cannot read is the first rung, never a `NaN` delay
  // (which a timer fires at once) and never an infinite one.
  const step = Number.isFinite(attempt) ? Math.max(0, Math.trunc(attempt)) : 0
  return Math.min(FIRST_RETRY_MS * 2 ** step, MAX_RETRY_MS)
}

/**
 * Why the re-dials stopped. Each one is a fact the page already holds, not a
 * fourth kind of connection state:
 *
 * - `room-over` — the room's own `roomOver` word arrived, so the sidecar is
 *   closing for good (§4.4, "everyone gone"): a re-dial would meet a served
 *   page whose room no longer exists.
 * - `refused-seat` — the room answered this window's `hello` with `bad_room`
 *   (the code is not this room's, the room is closed, or the address is barred),
 *   so every later hello is refused by the same rule (§5's refusal).
 * - `app-gone` — T05 / ADR-061: the dial itself was **refused**, which is the
 *   app that served this page being gone rather than a blink. A browser guest
 *   and the add-on have no node, so neither can follow the room; re-dialling
 *   would only be refused again.
 * - `leave` — this window is being torn down deliberately (its document is
 *   going), so nothing of it stays behind to re-dial for.
 */
export type RetryStop = 'room-over' | 'refused-seat' | 'app-gone' | 'leave'

/**
 * T05 / ADR-061: the one plain sentence a browser guest and the add-on show when
 * the app that held their room is gone. It names the **app**, not a member,
 * because in this case the app is what had the room (ADR-024's "room outlives
 * its owner" does not reach a caller with no node of its own). The add-on
 * imports this same constant, so its panel and the page cannot drift.
 */
export const APP_GONE_SENTENCE =
  'The room ended: the app that held it is no longer running.'

/**
 * T05 / ADR-061: how a dial that never got a connection is read. A **refused**
 * dial is the app being gone: its listener closed, so the dial is answered with a
 * refusal rather than with silence. A **timed-out** dial is a blink - the network
 * dropped the packets and the dial hangs - and M3's ladder must keep re-dialling
 * it (R8, ticket 228), or a seat is lost to a momentary drop.
 *
 * A refusal is **not** instant, and how long it takes depends on the address. T06a2
 * measured it on the `w-t06a` rig in the browser guest that showed the fault
 * (Chrome driven by `scripts/browser-open.ps1`, 2026-11-29): a dial to a closed
 * port on `127.0.0.1` closed after **2 ms**, the same machine's LAN address -
 * which is the address a browser guest dials, because its page was served from
 * there - closed after **2033 ms** and **2046 ms** on two dials, and an address
 * that never answers at all was still hanging at **8001 ms**. The thousand
 * milliseconds this constant held before that measurement read every guest's
 * refusal as a timeout, so the ladder climbed for ever: that was `w-t06a`'s
 * "Reconnecting…" at +26 s and +60 s.
 *
 * Four seconds is the band between them: twice the measured refusal, half the
 * measured hang. The asymmetry still points the way it did - a refusal read as a
 * timeout costs one more rung, while a timeout read as a refusal would end a room
 * that is still there - so the number is kept as low as the refusal allows.
 */
export const REFUSED_DIAL_MS = 4000

/** What one dial that never landed says (`dialFailure()`). */
export type DialFailure = 'refused' | 'timed-out'

/** The facts a dial's own answer gives: how long it took, and whether we had a network. */
export interface DialFacts {
  /** Millis from `new WebSocket` to its close, on the page's own clock. */
  elapsedMs: number
  /** `navigator.onLine`: a browser with no network has not been refused by anyone. */
  online: boolean
}

/**
 * The rule, kept out of the page for the reason the ladder is: no DOM test can
 * hold it. A browser with no network at all reads as a blink whatever the clock
 * says - Wi-Fi dropping fails a dial immediately, and that is exactly the case
 * R8's ladder exists for. An unreadable clock is a timeout for the same reason
 * `retryDelayMs()` reads nonsense as the first rung rather than as `NaN`.
 */
export function dialFailure(facts: DialFacts): DialFailure {
  if (!facts.online) return 'timed-out'
  if (!Number.isFinite(facts.elapsedMs)) return 'timed-out'
  return facts.elapsedMs < REFUSED_DIAL_MS ? 'refused' : 'timed-out'
}

/** Whether this browser or worker thinks it has a network at all (T05). */
export function reportedOnline(): boolean {
  const nav = (globalThis as { navigator?: { onLine?: unknown } }).navigator
  return nav?.onLine !== false
}

/**
 * The two timer calls the ladder needs, as the page's own `setTimeout` and
 * `clearTimeout` are, and no more. A test passes a fake clock; the page passes
 * `window`'s pair.
 */
export interface RetryTimers {
  set(callback: () => void, ms: number): unknown
  clear(handle: unknown): void
}

/**
 * The page's ladder. Every method is safe to call in any order: a close that
 * arrives while a wait is running leaves the one wait running, a `welcome`
 * clears it, and a stop is final until the page deliberately connects again.
 */
export interface Reconnect {
  /**
   * A close with nothing that ends the room (§14): arm the next re-dial. A
   * second call while a wait is already armed does nothing - one close, one
   * attempt - which is what keeps a doubled close from dialling twice.
   */
  afterClose(): void
  /**
   * A live connection: a `welcome` landed, or the page deliberately connected
   * again. The ladder goes back to its first rung, no wait stays armed, and an
   * earlier stop no longer applies (a refused code does not poison the next
   * room the person enters).
   */
  reset(): void
  /** Nothing to rejoin: clear the wait and refuse every later `afterClose`. */
  stop(reason: RetryStop): void
  /**
   * A dial that never got a connection. A **refused** one stops the ladder here
   * (`app-gone`, no timer); a **timed-out** one arms the next rung, exactly as a
   * dropped connection does. Answers which it was, so the page can show the
   * matching line.
   */
  failedDial(facts: DialFacts): DialFailure
  /** The reason the re-dials stopped, or `null` while they may still run. */
  stoppedBy(): RetryStop | null
  /** The re-dials this ladder has made since the last `reset`. */
  attempts(): number
}

/**
 * One window's ladder. `dial` is called once per wait; it opens the socket and
 * sends `hello` (`App.svelte`), and it is called with no attempt armed, so a
 * dial that fails at once - `new WebSocket` throwing, or the new socket closing
 * without a `welcome` - arms the next wait from inside itself rather than
 * stacking a second timer on top of the one that just fired.
 */
export function createReconnect(dial: () => void, timers: RetryTimers): Reconnect {
  let wait: unknown = null
  let attempt = 0
  let stopped: RetryStop | null = null

  const clearWait = (): void => {
    if (wait === null) return
    timers.clear(wait)
    wait = null
  }

  /** The one ending: the reason stands and nothing stays armed. */
  const endLadder = (reason: RetryStop): void => {
    stopped = reason
    clearWait()
  }

  /** Arm the next rung, unless something already ended the ladder (`afterClose()`). */
  const armNext = (): void => {
    if (stopped !== null || wait !== null) return
    const delay = retryDelayMs(attempt)
    attempt += 1
    wait = timers.set(() => {
      // Cleared before the dial, so a dial that closes at once arms the next
      // wait instead of finding this one still in the way.
      wait = null
      dial()
    }, delay)
  }

  return {
    afterClose(): void {
      armNext()
    },
    reset(): void {
      clearWait()
      attempt = 0
      stopped = null
    },
    stop(reason: RetryStop): void {
      endLadder(reason)
    },
    failedDial(facts: DialFacts): DialFailure {
      const verdict = dialFailure(facts)
      // T05: a refusal is the app being gone, not a blink - the one ending that
      // must leave no timer behind, because re-dialling would be refused again.
      if (verdict === 'refused') endLadder('app-gone')
      else armNext()
      return verdict
    },
    stoppedBy(): RetryStop | null {
      return stopped
    },
    attempts(): number {
      return attempt
    },
  }
}

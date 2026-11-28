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
 * - `leave` — this window is being torn down deliberately (its document is
 *   going), so nothing of it stays behind to re-dial for.
 */
export type RetryStop = 'room-over' | 'refused-seat' | 'leave'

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

  return {
    afterClose(): void {
      if (stopped !== null || wait !== null) return
      const delay = retryDelayMs(attempt)
      attempt += 1
      wait = timers.set(() => {
        // Cleared before the dial, so a dial that closes at once arms the next
        // wait instead of finding this one still in the way.
        wait = null
        dial()
      }, delay)
    },
    reset(): void {
      clearWait()
      attempt = 0
      stopped = null
    },
    stop(reason: RetryStop): void {
      stopped = reason
      clearWait()
    },
    stoppedBy(): RetryStop | null {
      return stopped
    },
    attempts(): number {
      return attempt
    },
  }
}

/**
 * T228 / `spec.md` §14 row 1: the page re-dials when its socket closes.
 *
 * Two rules are proved here and nothing else: the backoff schedule (§14's "a
 * member's connection drops" happens again and again, so the second wait is
 * longer than the first and the ladder stops growing at its cap), and the three
 * endings that leave nothing to rejoin. The dialler that opens the socket and
 * sends `hello` lives in `src/ui/App.svelte`, which has no DOM test; the ladder
 * was put in a module so that this file can hold it.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  APP_GONE_SENTENCE,
  FIRST_RETRY_MS,
  MAX_RETRY_MS,
  REFUSED_DIAL_MS,
  createReconnect,
  dialFailure,
  retryDelayMs,
} from '../../src/ui/reconnect.ts'
import type { RetryTimers } from '../../src/ui/reconnect.ts'

/**
 * The page's two timer calls, held rather than fired: `waits` is every delay the
 * ladder asked for, in order, and `pending` is what is still armed. A real clock
 * would make this file take fifteen seconds and prove no more.
 */
interface FakeClock extends RetryTimers {
  /** Every delay asked for, in the order it was asked for. */
  waits: number[]
  /** How many waits are armed right now. */
  pending(): number
  /** Fire the one armed wait, as a timer would. */
  run(): void
}

function fakeClock(): FakeClock {
  let next = 0
  const armed = new Map<number, () => void>()
  const waits: number[] = []
  return {
    waits,
    set(callback: () => void, ms: number): unknown {
      next += 1
      armed.set(next, callback)
      waits.push(ms)
      return next
    },
    clear(handle: unknown): void {
      armed.delete(handle as number)
    },
    pending(): number {
      return armed.size
    },
    run(): void {
      const first = [...armed.entries()][0]
      assert.ok(first !== undefined, 'no wait is armed to run')
      const [handle, callback] = first
      armed.delete(handle)
      callback()
    },
  }
}

test('the ladder waits 0.5 s, then doubles, and stops growing at 5 s', () => {
  // §14's row happens again and again: a socket that comes back and drops again
  // must not be dialled every half second for ever.
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 10].map((attempt) => retryDelayMs(attempt)),
    [500, 1000, 2000, 4000, 5000, 5000, 5000, 5000],
  )
  assert.equal(retryDelayMs(0), FIRST_RETRY_MS)
  // A clock that jumped, or a caller counting nonsense, is read as the first
  // rung rather than as a NaN delay that would fire at once.
  assert.equal(retryDelayMs(-3), FIRST_RETRY_MS)
  assert.equal(retryDelayMs(Number.NaN), FIRST_RETRY_MS)
  assert.equal(retryDelayMs(1.7), 1000)
  assert.equal(retryDelayMs(900), MAX_RETRY_MS)
})

test('one close arms the first wait, and only the wait firing dials', () => {
  const clock = fakeClock()
  let dialled = 0
  const reconnect = createReconnect(() => {
    dialled += 1
  }, clock)

  reconnect.afterClose()
  assert.deepEqual(clock.waits, [FIRST_RETRY_MS])
  // Nothing is dialled before the wait is up: that is the backoff, not a spin.
  assert.equal(dialled, 0)
  assert.equal(clock.pending(), 1)

  clock.run()
  assert.equal(dialled, 1)
  assert.equal(clock.pending(), 0)
})

test('a second close while a wait is armed never doubles it up', () => {
  const clock = fakeClock()
  let dialled = 0
  const reconnect = createReconnect(() => {
    dialled += 1
  }, clock)

  // Two closes for one drop - an `onclose` and the `error` that preceded it, a
  // stalled socket, a repeated teardown - are still one attempt.
  reconnect.afterClose()
  reconnect.afterClose()
  reconnect.afterClose()
  assert.deepEqual(clock.waits, [FIRST_RETRY_MS])
  assert.equal(clock.pending(), 1)

  clock.run()
  assert.equal(dialled, 1)
  assert.equal(clock.pending(), 0)
})

test('each re-dial that fails again is the next rung of the ladder', () => {
  const clock = fakeClock()
  const reconnect = createReconnect(() => {
    // The dial that fails at once: `new WebSocket` threw, or the socket closed
    // before a `welcome` arrived. The next wait is armed from inside this one.
    reconnect.afterClose()
  }, clock)

  reconnect.afterClose()
  clock.run()
  clock.run()
  clock.run()
  clock.run()
  clock.run()
  assert.deepEqual(clock.waits, [500, 1000, 2000, 4000, 5000, 5000])
  assert.equal(clock.pending(), 1)
})

test('a welcome puts the ladder back on its first rung and leaves no wait behind', () => {
  const clock = fakeClock()
  let dialled = 0
  const reconnect = createReconnect(() => {
    dialled += 1
  }, clock)

  reconnect.afterClose()
  clock.run()
  reconnect.afterClose()
  assert.equal(reconnect.attempts(), 2)

  reconnect.reset()
  assert.equal(clock.pending(), 0)
  assert.equal(reconnect.attempts(), 0)
  assert.equal(reconnect.stoppedBy(), null)

  // The next drop starts from 0.5 s again: the ladder counts a run of failures,
  // not the room's whole life.
  reconnect.afterClose()
  assert.deepEqual(clock.waits, [500, 1000, 500])
  assert.equal(dialled, 1)
})

test('a room that is over stops the re-dials and leaves no timer running', () => {
  const clock = fakeClock()
  let dialled = 0
  const reconnect = createReconnect(() => {
    dialled += 1
  }, clock)

  reconnect.afterClose()
  // §14 / §4.4: the room's own `roomOver` word is the end, not a dropped
  // connection, so the page goes back to its first screen and nothing dials.
  reconnect.stop('room-over')
  assert.equal(clock.pending(), 0)
  assert.equal(reconnect.stoppedBy(), 'room-over')

  reconnect.afterClose()
  assert.equal(clock.pending(), 0)
  assert.equal(dialled, 0)
})

test('a refused seat stops the re-dials and leaves no timer running', () => {
  const clock = fakeClock()
  let dialled = 0
  const reconnect = createReconnect(() => {
    dialled += 1
  }, clock)

  reconnect.afterClose()
  // §5: the room answered `bad_room` to this window's `hello`. Every later hello
  // meets the same refusal, so retrying is only a louder way to be refused.
  reconnect.stop('refused-seat')
  assert.equal(clock.pending(), 0)
  assert.equal(reconnect.stoppedBy(), 'refused-seat')

  reconnect.afterClose()
  assert.equal(clock.pending(), 0)
  assert.equal(dialled, 0)
})

test('a deliberate leave stops the re-dials and leaves no timer running', () => {
  const clock = fakeClock()
  let dialled = 0
  const reconnect = createReconnect(() => {
    dialled += 1
  }, clock)

  reconnect.afterClose()
  reconnect.stop('leave')
  assert.equal(clock.pending(), 0)
  assert.equal(reconnect.stoppedBy(), 'leave')

  reconnect.afterClose()
  assert.equal(clock.pending(), 0)
  assert.equal(dialled, 0)
})

test('a stop is undone by the next deliberate connection, not by a stray close', () => {
  const clock = fakeClock()
  let dialled = 0
  const reconnect = createReconnect(() => {
    dialled += 1
  }, clock)

  reconnect.afterClose()
  reconnect.stop('refused-seat')
  // The person enters a room again: a new connection is a new ladder, so the
  // next drop in that room re-dials as the first rung.
  reconnect.reset()
  assert.equal(reconnect.stoppedBy(), null)
  reconnect.afterClose()
  assert.deepEqual(clock.waits, [500, 500])
  clock.run()
  assert.equal(dialled, 1)
})

/**
 * T05 / ADR-061, `spec.md` §14: a browser guest and the add-on have no node, so
 * neither can follow the room. The dial's own answer is the distinction - a
 * **refused** dial is the app being gone, a **timed-out** dial is a blink.
 */
test('a refused dial is the app being gone, and a dial that hung is a blink', () => {
  // One round trip, so the connection was refused: the listener is not there.
  assert.equal(dialFailure({ elapsedMs: 0, online: true }), 'refused')
  assert.equal(dialFailure({ elapsedMs: 250, online: true }), 'refused')
  assert.equal(dialFailure({ elapsedMs: REFUSED_DIAL_MS - 1, online: true }), 'refused')
  // A dial that took seconds was being ignored, not refused: the ladder's case.
  assert.equal(dialFailure({ elapsedMs: REFUSED_DIAL_MS, online: true }), 'timed-out')
  assert.equal(dialFailure({ elapsedMs: 21_000, online: true }), 'timed-out')
  // A browser with no network was not refused by anyone, whatever its clock
  // says: Wi-Fi dropping fails a dial at once and R8's ladder must still run.
  assert.equal(dialFailure({ elapsedMs: 3, online: false }), 'timed-out')
  // An unreadable clock is read as a timeout, never as "the room is over".
  assert.equal(dialFailure({ elapsedMs: Number.NaN, online: true }), 'timed-out')
})

test('a refused dial ends the retries with one line and leaves no timer', () => {
  const clock = fakeClock()
  let dialled = 0
  const reconnect = createReconnect(() => {
    dialled += 1
  }, clock)

  // The room dropped, and the re-dial met a refused connection: the app that
  // served this page is gone, so there is nothing to follow and nothing to wait
  // for. One sentence, one stop reason, and not one timer left behind.
  reconnect.afterClose()
  clock.run()
  const verdict = reconnect.failedDial({ elapsedMs: 4, online: true })
  assert.equal(verdict, 'refused')
  assert.equal(reconnect.stoppedBy(), 'app-gone')
  assert.equal(clock.pending(), 0)
  assert.equal(dialled, 1)

  // Every later close is refused too: this ladder does not dial again until the
  // page deliberately connects.
  reconnect.afterClose()
  assert.equal(clock.pending(), 0)
  assert.equal(dialled, 1)
  // And the sentence the page shows names the app, not a member.
  assert.match(APP_GONE_SENTENCE, /app/)
})

test('a browser guest whose app was killed stops, and a dropped network still climbs', () => {
  // T06a2: the case `w-t06a` measured, at the ladder's own level. A browser guest
  // is served from the address it dials, so its refusal comes over that address
  // and not over loopback: Chrome closed a refused dial to the machine's LAN
  // address after 2033 ms and 2046 ms (measured on the w-t06a rig), while an
  // address that never answers was still hanging at 8001 ms.
  for (const elapsedMs of [2033, 2046]) {
    assert.equal(dialFailure({ elapsedMs, online: true }), 'refused')
  }

  const clock = fakeClock()
  let dialled = 0
  const reconnect = createReconnect(() => {
    dialled += 1
  }, clock)

  // The live socket closed - kill the hosting app's sidecar and this is the page's
  // only event - so the first re-dial is armed.
  reconnect.afterClose()
  clock.run()
  assert.equal(dialled, 1)
  // The dial never landed and closed at the measured refusal latency: the app is
  // gone, so one sentence and no timer - exactly what the guest's screen did not
  // do at +26 s and +60 s.
  assert.equal(reconnect.failedDial({ elapsedMs: 2046, online: true }), 'refused')
  assert.equal(reconnect.stoppedBy(), 'app-gone')
  assert.equal(clock.pending(), 0)
  assert.deepEqual(clock.waits, [FIRST_RETRY_MS])
  // Later closes find the ladder ended: no climb, no dial.
  reconnect.afterClose()
  assert.equal(clock.pending(), 0)
  assert.equal(dialled, 1)
  assert.match(APP_GONE_SENTENCE, /app/)

  // M3's ladder must not regress: a dial that hung - measured at 8001 ms and still
  // open, so a dropped link rather than a refusal - keeps climbing.
  const blink = fakeClock()
  let blinkDials = 0
  const reconnecting = createReconnect(() => {
    blinkDials += 1
  }, blink)
  reconnecting.afterClose()
  blink.run()
  assert.equal(reconnecting.failedDial({ elapsedMs: 8001, online: true }), 'timed-out')
  assert.equal(reconnecting.stoppedBy(), null)
  assert.equal(blink.pending(), 1)
  assert.deepEqual(blink.waits, [500, 1000])
})

test('a timed-out dial keeps the ladder going, so a blink costs no seat', () => {
  const clock = fakeClock()
  let dialled = 0
  let verdicts: string[] = []
  const reconnect = createReconnect(() => {
    dialled += 1
  }, clock)

  reconnect.afterClose()
  clock.run()
  // The link dropped and the re-dial hung: §14 row 1's connection drop, so the
  // next rung is armed rather than the retries ended.
  verdicts = [
    reconnect.failedDial({ elapsedMs: 20_000, online: true }),
    reconnect.failedDial({ elapsedMs: 2, online: false }),
  ]
  assert.deepEqual(verdicts, ['timed-out', 'timed-out'])
  assert.equal(reconnect.stoppedBy(), null)
  assert.equal(clock.pending(), 1)
  assert.deepEqual(clock.waits, [500, 1000])

  // The ladder's own attempts still climb: a second failed dial is the next rung.
  clock.run()
  assert.equal(dialled, 2)
  assert.equal(clock.pending(), 0)
  reconnect.failedDial({ elapsedMs: 30_000, online: true })
  assert.deepEqual(clock.waits, [500, 1000, 2000])
  assert.equal(clock.pending(), 1)
})

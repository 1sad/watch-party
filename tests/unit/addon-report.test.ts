/**
 * Ticket 209: the add-on tells the room where it is.
 *
 * `extension/src/report.ts` is the page half, and it touches no DOM: the three
 * numbers a `<video>` exposes go in as a plain object and a frame comes out, so
 * `node --test` imports it directly (D2).
 *
 * The ticket's case is "a unit case covers `buildReport`: exactly `position`,
 * `buffered`, `rate`, `rtt`; `rtt` always a finite number; no `currentTime`
 * key". Beside it: the two fields the protocol itself requires (`type` tags the
 * frame, `readyState` is what §6.7 reads - a report without it is dropped by the
 * sidecar without a word, `src/server/socket.ts:554-563`), the safety line as a
 * field list, and the sender following a re-election.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  bufferedEnd,
  buildReport,
  ReportSender,
  sanitiseReport,
  type VideoLike,
} from '../../extension/src/report.ts'
import type { ReportFrame } from '../../src/shared/protocol.ts'
import { REPORT_INTERVAL_MS } from '../../src/shared/timing.ts'
import type { Timers } from '../../extension/src/room.ts'

/** A film as a report sees it: the four numbers and the paused flag. */
function film(overrides: Partial<VideoLike> = {}): VideoLike {
  return {
    currentTime: 12.5,
    playbackRate: 1,
    readyState: 4,
    paused: false,
    buffered: { length: 1, end: (): number => 30 },
    ...overrides,
  }
}

test('buildReport carries the protocol\'s numbers, and nothing called currentTime', () => {
  const frame = buildReport(film(), 42)

  assert.deepEqual(frame, {
    type: 'report',
    position: 12.5,
    readyState: 4,
    buffered: 30,
    rate: 1,
    rtt: 42,
  })
  // The exact field list: the ticket's four, plus the frame's `type` and the
  // `readyState` §6.7 reads. No `currentTime`, and no way for `playback` or
  // `revision` to ride along - a report is a measurement, never a command.
  assert.deepEqual(Object.keys(frame).sort(), ['buffered', 'position', 'rate', 'readyState', 'rtt', 'type'])
  assert.equal('currentTime' in frame, false)
})

test('rtt is always a finite number, whatever the clock hands over', () => {
  for (const rtt of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -3, 0, 0.5, 1234]) {
    const frame = buildReport(film(), rtt)
    assert.equal(Number.isFinite(frame.rtt), true, `${String(rtt)} must not reach the wire`)
    assert.ok(frame.rtt >= 0, 'a negative round trip is clamped, not sent')
  }
})

test('buffered is the end of the last range, and 0 when there is no range to read', () => {
  assert.equal(bufferedEnd(film({ buffered: { length: 2, end: (index: number): number => (index === 1 ? 55 : 10) } })), 55)
  assert.equal(bufferedEnd(film({ buffered: { length: 0, end: (): number => 9 } })), 0)
  assert.equal(bufferedEnd(film({ buffered: null })), 0)
  assert.equal(
    bufferedEnd(film({ buffered: { length: 1, end: (): number => { throw new Error('detached TimeRanges') } } })),
    0,
    'a detached or refusing TimeRanges has no end',
  )
})

test('a report a page hands over is copied number by number, so it cannot move the room', () => {
  const frame = sanitiseReport({
    type: 'report',
    position: 4,
    readyState: 4,
    buffered: 8,
    rate: 1.05,
    rtt: 30,
    playback: { playing: true, revision: 99 },
    revision: 99,
  })

  assert.deepEqual(frame, { type: 'report', position: 4, readyState: 4, buffered: 8, rate: 1.05, rtt: 30 })
  assert.equal(sanitiseReport({ ...frame, type: 'play' }), null, 'only a report is a report')
  assert.equal(sanitiseReport({ type: 'report', position: 1, readyState: 4, buffered: 2, rate: 1 }), null, 'rtt is required')
  assert.equal(sanitiseReport({ type: 'report', position: Number.NaN, readyState: 4, buffered: 2, rate: 1, rtt: 3 }), null)
  assert.equal(sanitiseReport(null), null)
})

test('the sender follows a re-election, is silent while paused, and waits for a real rtt', () => {
  const first = film({ currentTime: 10 })
  const second = film({ currentTime: 20 })
  const beats: Array<{ run: () => void; ms: number }> = []
  const timers: Timers = {
    every: (run: () => void, ms: number): unknown => {
      beats.push({ run, ms })
      return beats.length
    },
    after: (): unknown => 0,
    cancel: (): void => {},
  }
  const sent: ReportFrame[] = []
  const sender = new ReportSender({
    find: (src: string): VideoLike | null => (src === 'first' ? first : src === 'second' ? second : null),
    timers,
  })
  sender.onSend = (frame): void => {
    sent.push(frame)
  }
  sender.start()

  // The app's own cadence, imported rather than re-typed.
  assert.equal(beats.length, 1)
  assert.equal(beats[0].ms, REPORT_INTERVAL_MS)
  assert.equal(REPORT_INTERVAL_MS, 3000)

  // No clock answer yet: nothing goes out, even with a film elected.
  sender.setFilm({ src: 'first' })
  assert.equal(sender.attached, true)
  assert.equal(sender.tick(), null)
  sender.setRtt(40)
  assert.equal(sender.tick()?.position, 10)

  // The site swaps its player: the old element is let go of before the new one.
  sender.setFilm({ src: 'second' })
  assert.equal(sender.source, 'second')
  assert.equal(sender.attached, true)
  assert.equal(sender.tick()?.position, 20)
  assert.equal(sent.length, 2)

  // Paused: not a word (§5 says "every 3 s while playing").
  second.paused = true
  assert.equal(sender.tick(), null)
  assert.equal(sent.length, 2)

  // A film in another frame, or none: nothing to report.
  sender.setFilm(null)
  assert.equal(sender.attached, false)
  assert.equal(sender.tick(), null)
})

/**
 * Ticket 210: the add-on obeys, and does not echo.
 *
 * The rules are already tested where they live - `tests/unit/ladder.test.ts`
 * drives `decideCorrection`/`nudgeRateAt`, `tests/unit/echo.test.ts` drives
 * `createEchoSet` - so what is proved here is the **wiring only**: which room
 * frame in produces which call on the elected `<video>` out, and that a
 * programmatic move is not reported back as a person's press.
 *
 * `extension/src/obey.ts` touches no DOM: the four numbers and the three calls a
 * `<video>` exposes go in as a plain object, so `node --test` imports it
 * directly (D2).
 *
 * T220 adds the join's one apply: the playback a `welcome` carries puts a late
 * arrival where the room is (`onWelcome`), inside ADR-039's deadband, once - and
 * the seek it makes is never reported back as the friend's own command.
 *
 * T221b1 adds the reconnect: a stopped worker takes the page's port with it, so
 * `stop()` lets go of the element and the position, and `start()` on the new port
 * holds the film again - the election never fires again - and lets the woken
 * worker's snapshot be the join's one apply once more.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { ObeyPlayer, type ObeyVideo } from '../../extension/src/obey.ts'
import { isRoomFrameMessage, isSnapshotMessage, roomFrameMessage, snapshotMessage } from '../../extension/src/bridge.ts'
import { RoomClient, memoryStore, type SocketLike } from '../../extension/src/room.ts'
import { readJoinLink, type JoinTarget } from '../../src/ui/join.ts'
import { CORRECTION_DEADBAND_SECONDS, decideCorrection, expected } from '../../src/shared/timing.ts'
import type { NudgeFrame, Playback, StateFrame } from '../../src/shared/protocol.ts'

const LINK = 'http://127.0.0.1:8123/join?c=ABC234'

/** The room this test joins: the app's own parser builds the target, never a copy. */
function target(): JoinTarget {
  const reading = readJoinLink(LINK)
  assert.equal(reading.kind, 'target')
  return (reading as { target: JoinTarget }).target
}

/**
 * A film as obeying it sees it. Its `currentTime` fires `seeked` and its two
 * calls fire `play`/`pause` synchronously, as the bridge's fake element does -
 * §6.6's window is a second, so the ordering of the entry against the event is
 * the whole question, not the latency.
 */
class FakeFilm implements ObeyVideo {
  playbackRate = 1
  readyState = 4
  paused = false
  /** Every call made on it, in order: what "the expected video call out" is. */
  readonly calls: string[] = []
  private readonly listeners = new Map<string, Array<() => void>>()
  private time = 100

  constructor(readsReadyState: number = 4) {
    this.readyState = readsReadyState
  }

  get currentTime(): number {
    return this.time
  }

  /** A `currentTime =` write fires `seeked`, as §6.6's whole question assumes. */
  set currentTime(value: number) {
    this.time = value
    this.calls.push(`seek:${value}`)
    this.fire('seeked')
  }

  /** Put the film somewhere without counting it as a call of ours. */
  place(value: number): void {
    this.time = value
  }

  play(): void {
    this.calls.push('play')
    this.paused = false
    this.fire('play')
  }

  pause(): void {
    this.calls.push('pause')
    this.paused = true
    this.fire('pause')
  }

  addEventListener(kind: string, listener: () => void): void {
    const list = this.listeners.get(kind) ?? []
    list.push(listener)
    this.listeners.set(kind, list)
  }

  fire(kind: string): void {
    for (const listener of this.listeners.get(kind) ?? []) listener()
  }
}

/** The two clocks: `performance.now()` for the echo set, `Date.now()` for the room's. */
function clocks(start = { local: 0, wall: 1_000_000 }): { local: number; wall: number } {
  return { ...start }
}

function state(playback: Partial<Playback> = {}, reason: StateFrame['reason'] = 'play'): StateFrame {
  return {
    type: 'state',
    revision: 1,
    by: 'm1',
    reason,
    playback: { playing: true, position: 100, updatedAt: 1_000_000, rate: 1, ...playback },
  }
}

/** Zero offset: §4.5's offsets stay at zero in this ticket (D10). */
const ESTIMATE = { offset: 0, rtt: 20, samples: 1, weight: 1 }

function player(film: FakeFilm, clock = clocks()): { obey: ObeyPlayer; sent: () => number } {
  const obey = new ObeyPlayer({
    find: (src: string): ObeyVideo | null => (src === 'first' ? film : null),
    now: (): number => clock.wall,
    localNow: (): number => clock.local,
    timers: { every: (): unknown => 0, after: (): unknown => 0, cancel: (): void => {} },
  })
  let frames = 0
  obey.onPersonEvent = (): void => {
    frames += 1
  }
  obey.setFilm({ src: 'first' })
  return { obey, sent: (): number => frames }
}

test('a paused room pauses the elected film, and its own pause is not a press', () => {
  const film = new FakeFilm()
  const { obey, sent } = player(film)

  obey.onFrame(state({ playing: false, position: 100 }, 'pause'), ESTIMATE)

  assert.deepEqual(film.calls, ['pause'])
  assert.equal(film.paused, true)
  // §6.6: the event the programmatic call caused is claimed, so it is not
  // handed back as a person's press (which is what would send a frame).
  assert.equal(sent(), 0)
})

test('a playing room starts the film and puts it on the room\'s position', () => {
  const film = new FakeFilm()
  film.paused = true
  film.place(0)
  const { obey } = player(film)

  // `updatedAt` is the wall clock, so the room's own position at this instant is
  // `expected(playback, authorityNow)` - 500 s, far outside the seek band.
  obey.onFrame(state({ playing: true, position: 500 }, 'seek'), ESTIMATE)

  assert.deepEqual(film.calls, ['play', 'seek:500'])
  assert.equal(obey.attached, true)
  assert.equal(film.playbackRate, 1)
})

test('a programmatic seek is silent; a person\'s seek is the one frame that goes out', () => {
  const film = new FakeFilm()
  const { obey, sent } = player(film)

  obey.onFrame(state({ playing: true, position: 500 }, 'seek'), ESTIMATE)
  assert.equal(sent(), 0, 'our own seeked was consumed, so nothing is reported')

  // The site's own controls, or a person pressing the player: no entry in the
  // set, so the event is real and the page reports where the film now is.
  film.fire('seeked')
  assert.equal(sent(), 1)
  assert.equal(obey.attached, true)
})

test('a page whose port died obeys again on the reconnect: the film is held and the snapshot applies once', () => {
  const film = new FakeFilm()
  // The join the page had while the worker was alive: at the room's 300 s.
  film.place(300)
  film.paused = true
  const clock = clocks()
  const { obey, sent } = player(film, clock)
  obey.onWelcome(playbackAt(300, false), ESTIMATE)
  assert.deepEqual(film.calls, [])

  // §10.2: the worker was stopped, and the page's port died with it - what
  // `content.ts` does with that is `stop()`.
  obey.stop()
  assert.equal(obey.attached, false, 'a dead port lets go of the element')
  // Nothing is obeyed while there is no port to hear the room on.
  obey.onFrame(state({ playing: false, position: 300 }, 'pause'), ESTIMATE)
  assert.deepEqual(film.calls, [])

  // The Join press opens a new port and `content.ts` starts the player again. The
  // election does not fire again (the film never changed), so this is the only
  // thing that can hand the film back.
  obey.start()
  assert.equal(obey.attached, true, 'the film is held again, or nothing can move it')

  // The woken worker sends the room's snapshot to the new port: where the room is
  // now, not where it was at the old join. That is a join again - one apply.
  obey.onWelcome(playbackAt(500, true), ESTIMATE)
  assert.deepEqual(film.calls, ['seek:500', 'play'], 'the rejoined page is put where the room is')
  assert.equal(film.paused, false)
  assert.ok(
    Math.abs(film.currentTime - expected(playbackAt(500, true), clock.wall)) <= CORRECTION_DEADBAND_SECONDS,
    `${film.currentTime} s is inside ${CORRECTION_DEADBAND_SECONDS} s of the room`,
  )
  assert.equal(sent(), 0, 'and the apply is not handed back as the friend\'s own press')
})

/**
 * The room's playback as a `welcome` carries it (§4.1): the same four numbers a
 * `state` has, and no frame around them. `updatedAt` is the test's wall clock, so
 * a playing room's `expected` at this instant is its position.
 */
function playbackAt(position: number, playing: boolean): Playback {
  return { playing, position, updatedAt: 1_000_000, rate: 1 }
}

test('a snapshot that arrives before the film is found is applied when the film arrives', () => {
  const film = new FakeFilm()
  film.place(0)
  film.paused = true
  const clock = clocks()
  // The page loads into a room: the snapshot rides on its port, so it is here
  // before the election has found an element - which is what a reload after a
  // stopped worker looks like (T221b1).
  let found: FakeFilm | null = null
  const obey = new ObeyPlayer({
    find: (): ObeyVideo | null => found,
    now: (): number => clock.wall,
    localNow: (): number => clock.local,
    timers: { every: (): unknown => 0, after: (): unknown => 0, cancel: (): void => {} },
  })
  let frames = 0
  obey.onPersonEvent = (): void => {
    frames += 1
  }
  obey.start()

  const playback = playbackAt(300, true)
  obey.onWelcome(playback, ESTIMATE)
  assert.deepEqual(film.calls, [], 'no element yet, so nothing is written')

  // The election finds the film on the page's next tick.
  found = film
  obey.setFilm({ src: 'first' })

  assert.deepEqual(
    film.calls,
    ['play', 'seek:300'],
    'the held snapshot is applied to the film that arrived - step()\'s order: the room is playing, so play, then the seek that closes the gap',
  )
  assert.ok(
    Math.abs(film.currentTime - expected(playback, clock.wall)) <= CORRECTION_DEADBAND_SECONDS,
    `${film.currentTime} s is inside the room's deadband`,
  )
  assert.equal(frames, 0, 'and none of it is the friend\'s own press')
})

test('a welcome at 300 s is one seek into the deadband, with the room\'s own pause', () => {
  const film = new FakeFilm()
  // A friend who has just landed on the page: the film is at the start and paused.
  film.place(0)
  film.paused = true
  const clock = clocks()
  const { obey, sent } = player(film, clock)
  const playback = playbackAt(300, false)

  obey.onWelcome(playback, ESTIMATE)

  assert.deepEqual(film.calls, ['seek:300'], 'one write, and no play() the room did not ask for')
  // ADR-039: the applied position is the room's own, so the corrector that takes
  // over has nothing inside the deadband to correct - it is not walked in.
  const roomNow = expected(playback, clock.wall)
  assert.ok(
    Math.abs(film.currentTime - roomNow) <= CORRECTION_DEADBAND_SECONDS,
    `${film.currentTime} s is inside ${CORRECTION_DEADBAND_SECONDS} s of the room at ${roomNow} s`,
  )
  assert.equal(film.paused, true, 'the room is paused, so the film is')
  // §6.6 / ADR-030: the seeked that write caused is in the echo set, so the room
  // never hears the friend's own command.
  assert.equal(sent(), 0)
})

test('a welcome for a playing room places the film at the room\'s position and starts it', () => {
  const film = new FakeFilm()
  film.place(0)
  film.paused = true
  const clock = clocks()
  const { obey } = player(film, clock)
  const playback = playbackAt(300, true)

  obey.onWelcome(playback, ESTIMATE)

  assert.deepEqual(film.calls, ['seek:300', 'play'])
  assert.equal(film.paused, false)
  assert.ok(Math.abs(film.currentTime - expected(playback, clock.wall)) <= CORRECTION_DEADBAND_SECONDS)
})

test('a second welcome applies nothing, and the applied seek was never reported back', () => {
  const film = new FakeFilm()
  film.place(0)
  film.paused = true
  const { obey, sent } = player(film)
  const playback = playbackAt(300, false)

  obey.onWelcome(playback, ESTIMATE)
  assert.deepEqual(film.calls, ['seek:300'])

  // The same snapshot again - a reconnect, or the background repeating it to a
  // second page. D13: one apply, at join; the corrector owns the playhead after.
  obey.onWelcome(playback, ESTIMATE)
  assert.deepEqual(film.calls, ['seek:300'], 'no second seek, no second play or pause')

  // The apply's seek was claimed by §6.6's set, so nothing went out... and a move
  // that really is the friend's still does, so the counter is not simply broken.
  assert.equal(sent(), 0)
  film.fire('seeked')
  assert.equal(sent(), 1)
})

test('a welcome with no playback applies nothing', () => {
  const film = new FakeFilm()
  const { obey, sent } = player(film)

  obey.onWelcome(null, ESTIMATE)

  assert.deepEqual(film.calls, [], 'a room with no film yet has nothing to place')
  assert.equal(film.currentTime, 100, 'the film is left exactly where it was')
  assert.equal(sent(), 0)
})

test('the buffering rule is decideCorrection\'s, and the film\'s real readyState is what it gets', () => {
  const input = {
    drift: -1,
    playing: true,
    readyState: 2,
    driftStrikes: 2,
    lastCorrectionAt: null,
    nowMs: 1_000_000,
    target: 101,
  }
  assert.deepEqual(decideCorrection(input), { action: 'none', rate: 1 }, 'readyState 2 is starved: no rate change')
  assert.deepEqual(
    decideCorrection({ ...input, readyState: 4 }),
    { action: 'nudge', rate: 1.05, target: 101, untilAuthorityMs: 1_020_000 },
    'the same drift at readyState 4 is a nudge',
  )

  // The wiring passes the element's own number through: one second behind at
  // readyState 4 is a rate change, and at readyState 2 nothing at all.
  for (const [readyState, expectedRate] of [[4, 1.05], [2, 1]] as const) {
    const film = new FakeFilm(readyState)
    film.currentTime = 100
    const { obey } = player(film)
    agree(obey, film)
    assert.equal(film.playbackRate, expectedRate, `readyState ${readyState}`)
  }
})

/** One frame at the room's own instant, with the film a second behind it. */
function agree(obey: ObeyPlayer, film: FakeFilm): void {
  obey.onFrame(state({ playing: true, position: 101 }, 'seek'), ESTIMATE)
  assert.equal(film.currentTime, 100)
}

test('a nudge holds its rate to the room\'s authority bound, then restores to 1', () => {
  const film = new FakeFilm()
  const clock = clocks()
  const { obey } = player(film, clock)
  // The room's own state first: a nudge is a rate, never a position of its own.
  obey.onFrame(state({ playing: true, position: 100 }, 'play'), ESTIMATE)

  const nudge: NudgeFrame = {
    type: 'nudge',
    target: 100,
    rate: 0.95,
    // Authority time: our wall clock with a zero offset (D10).
    untilAuthorityMs: clock.wall + 2_000,
  }
  obey.onFrame(nudge, ESTIMATE)
  assert.equal(film.playbackRate, 0.95)

  // Inside the bound the rate is still held; past it `nudgeRateAt` says 1 and the
  // watch loop restores it without anything else arriving from the room.
  clock.wall += 1_000
  obey.step()
  assert.equal(film.playbackRate, 0.95)

  clock.wall += 2_000
  obey.step()
  assert.equal(film.playbackRate, 1, '§6.3: always restore playbackRate = 1 afterwards')
})

test('the bridge\'s room-frame message carries one frame and the clock, and refuses a stranger', () => {
  const frame = state({ playing: false }, 'pause')
  const message = roomFrameMessage(frame, ESTIMATE)
  assert.equal(isRoomFrameMessage(message), true)
  assert.deepEqual(message.frame, frame)
  assert.deepEqual(message.estimate, ESTIMATE)

  assert.equal(isRoomFrameMessage({ ...message, kind: 'wpAddonRoom:view' }), false)
  assert.equal(isRoomFrameMessage({ ...message, frame: { type: 'play' } }), false, 'a guest is told no command')
  assert.equal(
    isRoomFrameMessage({ ...message, estimate: { offset: Number.NaN, rtt: 20 } }),
    false,
    'a position cannot be read against a clock that is not a number',
  )
})

test('the bridge\'s snapshot message carries the room\'s playback and the clock, and refuses a stranger', () => {
  const playback = playbackAt(300, false)
  const message = snapshotMessage(playback, ESTIMATE)
  assert.equal(isSnapshotMessage(message), true)
  assert.deepEqual(message.playback, playback)
  assert.equal(isSnapshotMessage({ ...message, playback: null }), true, 'a room with no film yet is a snapshot too')

  assert.equal(isSnapshotMessage({ ...message, kind: 'wpAddonRoom:frame' }), false)
  assert.equal(isSnapshotMessage({ ...message, playback: { playing: 'yes' } }), false, 'a playback is four numbers and a flag')
  assert.equal(isSnapshotMessage({ ...message, playback: { ...playback, position: Number.NaN } }), false)
  assert.equal(
    isSnapshotMessage({ ...message, estimate: { offset: Number.NaN, rtt: 20 } }),
    false,
    'a position cannot be read against a clock that is not a number',
  )
})

test('the room client hands a state and a nudge to its owner, untouched', async () => {
  const socket = new FakeSocket()
  const events: string[] = []
  const client = new RoomClient({
    target: target(),
    store: memoryStore(),
    open: (): SocketLike => socket,
    timers: { every: (): unknown => 0, after: (): unknown => 0, cancel: (): void => {} },
    onEvent: (event): void => {
      if (event.type === 'state' || event.type === 'nudge') events.push(event.frame.type)
    },
  })
  await client.start()

  const pause = state({ playing: false }, 'pause')
  const nudge: NudgeFrame = { type: 'nudge', target: 100, rate: 0.95, untilAuthorityMs: 1_000_000 }
  socket.deliver(pause)
  socket.deliver(nudge)

  assert.deepEqual(events, ['state', 'nudge'])
  // The clock the page reads a `state` against is the background's one (D1/D3).
  assert.deepEqual(client.clock, { offset: 0, rtt: 0, samples: 0, weight: 0 })
  client.stop()
})

/** A socket the test drives: everything sent is kept, frames are delivered by hand. */
class FakeSocket implements SocketLike {
  readonly sent: string[] = []
  onopen: SocketLike['onopen'] = null
  onmessage: SocketLike['onmessage'] = null
  onclose: SocketLike['onclose'] = null
  onerror: SocketLike['onerror'] = null

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {}

  deliver(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
}

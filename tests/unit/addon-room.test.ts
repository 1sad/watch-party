/**
 * Ticket 208: the add-on's seat, and the clock beside it.
 *
 * `extension/src/room.ts` is the socket client the **background** owns (D3), so
 * it is the half a test can cover without a browser: the socket is injected,
 * the timers are held still, and the storage is a map (D2: tests import
 * `extension/src/*.ts` directly through `node --test`).
 *
 * The three cases the ticket names are "a welcome fills it", "a second connect
 * presents the same id and proof" and "a refused hello leaves nothing stored".
 * Beside them: the address is the app's parser's own, the offset a `pong`
 * produces is kept, and the bridge's view shape is one shape on both sides.
 *
 * T218 adds §10.3's two frames - the page a `welcome` snapshot carries and the
 * `pageCommitted` that announces a change - and the cases at the end of the file.
 * T220 adds the other half of that snapshot: `welcome.room.playback`, handed on
 * with the seat so a friend who joins mid-film is aligned once, not walked in.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CLOCK_KEY,
  parseSeat,
  RECONNECT_DELAY_MS,
  RoomClient,
  SEAT_KEY,
  seatTarget,
  storedSeat,
  type AddonStore,
  type RoomEvent,
  type SocketLike,
  type Timers,
} from '../../extension/src/room.ts'
import { storedRoom } from '../../extension/src/background.ts'
import { emptyView, isJoinTarget, isViewMessage, viewMessage } from '../../extension/src/bridge.ts'
import { ERROR_SENTENCES } from '../../src/shared/protocol.ts'
import { APP_GONE_SENTENCE, REFUSED_DIAL_MS } from '../../src/ui/reconnect.ts'
import { readJoinLink, type JoinTarget } from '../../src/ui/join.ts'

/** A room address in the app's plain form; the parser turns it into a socket. */
const LINK = 'http://10.0.0.9:8123/join?c=ABC234'
const CODE = 'ABC234'

function targetFor(link: string = LINK): JoinTarget {
  const reading = readJoinLink(link)
  assert.equal(reading.kind, 'target', `${link} must parse as a room address`)
  return reading.kind === 'target' ? reading.target : ({} as JoinTarget)
}

/** The browser's `WebSocket`, as the client uses it, with the wire kept as data. */
class FakeSocket implements SocketLike {
  readonly url: string
  readonly sent: Array<Record<string, unknown>> = []
  closed = false
  onopen: SocketLike['onopen'] = null
  onmessage: SocketLike['onmessage'] = null
  onclose: SocketLike['onclose'] = null
  onerror: SocketLike['onerror'] = null

  constructor(url: string) {
    this.url = url
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
  }

  close(): void {
    this.closed = true
  }

  open(): void {
    this.onopen?.({})
  }

  deliver(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }

  drop(): void {
    this.onclose?.({})
  }

  frames(type: string): Array<Record<string, unknown>> {
    return this.sent.filter((frame) => frame.type === type)
  }
}

/** One client with its socket, storage, timers and events all visible to a test. */
class Harness {
  readonly data = new Map<string, unknown>()
  readonly sockets: FakeSocket[] = []
  readonly events: RoomEvent[] = []
  readonly beats: Array<() => void> = []
  readonly later: Array<{ run: () => void; ms: number }> = []
  readonly store: AddonStore
  now = 5000
  client: RoomClient

  constructor(name: string | null = 'Ana') {
    this.store = {
      get: async (key: string): Promise<unknown> => this.data.get(key),
      set: async (key: string, value: unknown): Promise<void> => {
        this.data.set(key, value)
      },
      remove: async (key: string): Promise<void> => {
        this.data.delete(key)
      },
    }
    const timers: Timers = {
      every: (run: () => void): unknown => {
        this.beats.push(run)
        return this.beats.length
      },
      after: (run: () => void, ms: number): unknown => {
        this.later.push({ run, ms })
        return this.later.length
      },
      cancel: (): void => {},
    }
    this.client = new RoomClient({
      target: targetFor(),
      name,
      store: this.store,
      onEvent: (event: RoomEvent): void => {
        this.events.push(event)
      },
      now: (): number => this.now,
      open: (url: string): SocketLike => {
        const socket = new FakeSocket(url)
        this.sockets.push(socket)
        return socket
      },
      timers,
    })
  }

  /** Read the seat back and dial, then settle the storage microtasks. */
  async start(): Promise<void> {
    await this.client.start()
    await settle()
  }

  /** The socket the client dialled, opened, as the browser would. */
  open(): FakeSocket {
    const socket = this.sockets.at(-1)
    assert.ok(socket, 'the client must have dialled a socket')
    socket.open()
    return socket
  }

  /** What the client last heard. */
  last(): RoomEvent | undefined {
    return this.events.at(-1)
  }
}

/** Let the storage writes the client fires without awaiting run. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** A `welcome` for this room: one member, so the view has a count to show. */
function welcome(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'welcome',
    selfId: 'm1',
    room: { code: CODE },
    members: [{ id: 'm1' }, { id: 'owner' }],
    chatTail: [],
    epoch: 1,
    proof: 'p1',
    ...overrides,
  }
}

test('the socket it dials is the app parser\'s: one listener, no query string', () => {
  const target = targetFor()

  assert.equal(target.host, '10.0.0.9')
  assert.equal(target.port, 8123)
  assert.equal(target.code, CODE)
  assert.equal(target.socketUrl, 'ws://10.0.0.9:8123/')
  assert.equal(isJoinTarget(target), true)

  // The safety line, as a check: anything but `ws://<host>:<port>/` is refused,
  // so a doctored request cannot point the add-on at another host or path.
  assert.equal(isJoinTarget({ ...target, socketUrl: 'ws://evil.example:8123/' }), false)
  assert.equal(isJoinTarget({ ...target, socketUrl: 'ws://10.0.0.9:8123/?c=ABC234' }), false)
  assert.equal(isJoinTarget({ ...target, port: 0 }), false)
  assert.equal(isJoinTarget('ws://10.0.0.9:8123/'), false)
})

test('a welcome fills the seat', async () => {
  const harness = new Harness()
  await harness.start()
  const socket = harness.open()

  // §5's join: the code, the name, and no id yet - there is no seat to present.
  const hello = socket.frames('hello')
  assert.equal(hello.length, 1, 'one hello per connection')
  assert.deepEqual(hello[0], { type: 'hello', code: CODE, name: 'Ana' })

  socket.deliver(welcome())
  await settle()

  assert.deepEqual(harness.data.get(SEAT_KEY), {
    id: 'm1',
    proof: 'p1',
    code: CODE,
    name: 'Ana',
    address: 'http://10.0.0.9:8123/join?c=ABC234',
  })
  assert.equal(harness.client.seated, true)
  assert.equal(harness.last()?.type, 'seated')
})

test('a seat written with the room\'s address round-trips through the storage shim', async () => {
  const harness = new Harness()
  await harness.start()
  harness.open().deliver(welcome())
  await settle()

  // T215: the address rides in the same value as the rest of the seat, so the
  // welcome's one storage write keeps the way back to the room with the seat.
  const stored = harness.data.get(SEAT_KEY)
  const address = 'http://10.0.0.9:8123/join?c=ABC234'
  assert.equal((stored as { address?: unknown }).address, address)

  // Read back the way a worker that woke with nothing but storage reads it, and
  // through the app's own parser - the add-on never builds a target itself.
  const seat = storedSeat(stored)
  assert.equal(seat?.id, 'm1')
  assert.equal(seat?.address, address)
  assert.deepEqual(seat === null ? null : seatTarget(seat), {
    host: '10.0.0.9',
    port: 8123,
    code: CODE,
    socketUrl: 'ws://10.0.0.9:8123/',
  })
  // The same value, for the room it is for; no seat for any other room.
  assert.deepEqual(parseSeat(stored, CODE), seat)
  assert.equal(parseSeat(stored, 'ZZZ999'), null)
})

test('a worker holding only storage builds its dial instruction from the stored seat', async () => {
  // No page, no port, no client: exactly what a stopped worker leaves behind - a
  // map with the seat in it, and nothing else (T215, D11).
  const data = new Map<string, unknown>()
  const store: AddonStore = {
    get: async (key: string): Promise<unknown> => data.get(key),
    set: async (key: string, value: unknown): Promise<void> => {
      data.set(key, value)
    },
    remove: async (key: string): Promise<void> => {
      data.delete(key)
    },
  }

  assert.equal(await storedRoom(store), null, 'no seat, nowhere to dial')

  data.set(SEAT_KEY, { id: 'm1', proof: 'p1', code: CODE, name: 'Ana' })
  assert.equal(await storedRoom(store), null, 'a seat from a build with no address cannot dial')

  data.set(SEAT_KEY, { id: 'm1', proof: 'p1', code: CODE, name: 'Ana', address: 'http://10.0.0.9:8123/join?c=ABC234' })
  assert.deepEqual(await storedRoom(store), {
    target: { host: '10.0.0.9', port: 8123, code: CODE, socketUrl: 'ws://10.0.0.9:8123/' },
    name: 'Ana',
    code: CODE,
  })

  // An address naming another room is not this seat's way home.
  data.set(SEAT_KEY, { id: 'm1', proof: 'p1', code: CODE, name: 'Ana', address: 'http://10.0.0.9:8123/join?c=ZZZ999' })
  assert.equal(await storedRoom(store), null)
})

test('a second connect presents the same id and proof', async () => {
  const first = new Harness()
  await first.start()
  first.open().deliver(welcome())
  await settle()

  // A new client over the same storage: a reload, or a worker that woke up.
  const second = new Harness()
  second.data.set(SEAT_KEY, first.data.get(SEAT_KEY))
  await second.start()
  const hello = second.open().frames('hello')

  assert.equal(hello.length, 1)
  assert.equal(hello[0].id, 'm1', 'the second hello must present the stored id')
  assert.equal(hello[0].proof, 'p1', 'the second hello must present the stored proof')
  assert.equal(hello[0].code, CODE)
})

test('a refused hello leaves nothing stored', async () => {
  const harness = new Harness()
  await harness.start()
  const socket = harness.open()

  socket.deliver({ type: 'error', code: 'bad_room', message: ERROR_SENTENCES.bad_room })
  await settle()

  assert.equal(harness.data.has(SEAT_KEY), false, 'a refused hello must store no seat')
  assert.equal(harness.data.has(CLOCK_KEY), false, 'and no clock either')
  assert.equal(harness.client.seated, false)

  // The sentence is the app's own, not one written in the add-on.
  const refused = harness.last()
  assert.equal(refused?.type, 'refused')
  assert.equal(refused?.type === 'refused' ? refused.sentence : null, ERROR_SENTENCES.bad_room)
  // And it stops rather than knocking again on a room that said no.
  assert.equal(socket.closed, true)
  assert.equal(harness.sockets.length, 1)
})

test('a stored seat the room refuses is dropped', async () => {
  const harness = new Harness()
  harness.data.set(SEAT_KEY, { id: 'm1', proof: 'p0', code: CODE, name: 'Ana' })
  harness.data.set(CLOCK_KEY, { code: CODE, offset: 12, rtt: 4 })
  await harness.start()

  assert.equal(harness.open().frames('hello')[0].id, 'm1')
  harness.sockets[0].deliver({ type: 'error', code: 'bad_room', message: ERROR_SENTENCES.bad_room })
  await settle()

  assert.equal(harness.data.has(SEAT_KEY), false, 'a seat the room refused is not kept')
  assert.equal(harness.data.has(CLOCK_KEY), false)
})

test('the clock: a ping every beat, and a pong\'s offset kept beside the seat', async () => {
  const harness = new Harness()
  await harness.start()
  const socket = harness.open()
  socket.deliver(welcome())
  await settle()

  // §6.1: the same frame is the presence beat and the sample.
  assert.equal(harness.beats.length, 1, 'one beat per connection')
  harness.beats[0]()
  const pings = socket.frames('ping')
  assert.equal(pings.length, 1)
  assert.equal(pings[0].t0, 5000)

  // t0 ours (5000), t1/t2 the room's, t3 this instant - the app's own arithmetic.
  harness.now = 6000
  socket.deliver({ type: 'pong', t0: 5000, t1: 5100, t2: 5101 })
  await settle()

  const rtt = 6000 - 5000 - (5101 - 5100)
  const offset = ((5100 - 5000) + (5101 - 6000)) / 2
  assert.deepEqual(harness.data.get(CLOCK_KEY), { code: CODE, offset, rtt })
  assert.equal(harness.client.offset, offset)
  assert.equal(harness.client.authorityNow, 6000 + offset)
})

test('a dropped socket reconnects once, presenting the same seat', async () => {
  const harness = new Harness()
  await harness.start()
  const first = harness.open()
  first.deliver(welcome())
  await settle()

  first.drop()
  assert.equal(harness.later.length, 1, 'one reconnect is scheduled, not a loop')
  assert.equal(harness.later[0].ms, RECONNECT_DELAY_MS)

  harness.later[0].run()
  assert.equal(harness.sockets.length, 2, 'the reconnect dialled a second socket')
  assert.equal(harness.open().frames('hello')[0].id, 'm1', 'and it presents the stored seat')

  // A second drop with no welcome in between is the end of this client: the
  // card says the room is unreachable rather than dialling forever.
  harness.sockets[1].drop()
  await settle()
  assert.equal(harness.sockets.length, 2)
  assert.equal(harness.last()?.type, 'lost')
})

/**
 * T05 / ADR-061: a **refused** dial is the app being gone, and the add-on has no
 * node to follow the room with - one sentence from the app's own table, no
 * timer, no second dial. A **timed-out** dial is a blink, which keeps the
 * ladder (R8, ticket 228) so a dropped link still rejoins.
 */
test('a refused dial stops the add-on with one sentence and no timer', async () => {
  const harness = new Harness()
  await harness.start()
  // The dial never got a connection and closed at once: the listener is not
  // there, which is the app that served this tab being gone.
  harness.sockets[0].drop()
  await settle()
  assert.equal(harness.later.length, 0, 'no reconnect is scheduled')
  const last = harness.last()
  assert.equal(last?.type, 'lost')
  assert.equal(last?.type === 'lost' ? last.sentence : '', APP_GONE_SENTENCE)
  assert.equal(harness.sockets.length, 1, 'nothing dialled again')
})

test('a dial that hung keeps the ladder going', async () => {
  const harness = new Harness()
  await harness.start()
  // The same close, but the dial was ignored for longer than a round trip: a
  // dropped link, so the one reconnect is still scheduled.
  harness.now += REFUSED_DIAL_MS * 5
  harness.sockets[0].drop()
  await settle()
  assert.equal(harness.later.length, 1)
  assert.equal(harness.later[0].ms, RECONNECT_DELAY_MS)
  assert.equal(harness.last()?.type === 'lost', false, 'nothing is over yet')
})

test('a welcome carries the room\'s page, and pageCommitted is the change after it', async () => {
  const harness = new Harness()
  await harness.start()
  const socket = harness.open()

  // §10.3's first moment: the page the room is already on rides in the snapshot a
  // join carries - `welcome.room.page` is where the sidecar puts it
  // (`src/server/room.ts`, `snapshot()`), so a member that has just arrived can
  // reach it without waiting for a change.
  const page = 'https://example.com/film?ep=2#t=30'
  socket.deliver(welcome({ room: { code: CODE, page } }))
  await settle()

  const pages = harness.events.filter((event) => event.type === 'page')
  assert.equal(pages.length, 1, 'one page event for one welcome')
  assert.deepEqual(pages[0], { type: 'page', page, from: 'welcome' })
  // The seat, then the page: the page is where a seated member is told to go.
  assert.equal(harness.events[0]?.type, 'seated')

  // §10.3's second moment, ADR-032: `pageCommitted` is the frame the sidecar sends
  // to every socket when the staged page becomes the room's.
  const moved = 'https://example.com/film?ep=3'
  socket.deliver({ type: 'pageCommitted', page: moved, by: 'owner', at: 9000 })
  await settle()

  const after = harness.events.filter((event) => event.type === 'page')
  assert.equal(after.length, 2)
  assert.deepEqual(after[1], { type: 'page', page: moved, from: 'pageCommitted' })
})

test('a room with no page announces no page', async () => {
  const harness = new Harness()
  await harness.start()
  const socket = harness.open()

  // A file room, or a website room nobody has moved: `room.page` is null, and an
  // add-on is told nothing rather than told "nothing".
  socket.deliver(welcome({ room: { code: CODE, page: null } }))
  await settle()
  assert.equal(harness.events.filter((event) => event.type === 'page').length, 0)
  assert.equal(harness.last()?.type, 'seated')

  // An empty address is no page either, and a pageCommitted for one moves nobody.
  socket.deliver({ type: 'pageCommitted', page: '', by: 'owner', at: 9000 })
  await settle()
  assert.equal(harness.events.filter((event) => event.type === 'page').length, 0)
})

test('a welcome hands the room\'s playback on, and a room with no film says null', async () => {
  const harness = new Harness()
  await harness.start()
  const socket = harness.open()

  // D13 / 220: `welcome.room.playback` is the snapshot the app's own page applies
  // as its first command (`Player.svelte`'s `applyState`), so it crosses with the
  // seat. The add-on used to drop it, which is why a late arrival had to be walked
  // in by the ladder.
  const playback = { playing: true, position: 300, updatedAt: 1_000, rate: 1 }
  socket.deliver(welcome({ room: { code: CODE, playback } }))
  await settle()

  const seated = harness.events.filter((event) => event.type === 'seated')
  assert.equal(seated.length, 1)
  const first = seated[0]
  assert.ok(first !== undefined && first.type === 'seated')
  assert.deepEqual(first.playback, playback, 'the room\'s own numbers, untouched')

  // §4.2: a room that has no film yet carries no playback at all - the add-on has
  // nothing to place and stays where it is.
  socket.deliver(welcome())
  await settle()

  const again = harness.events.filter((event) => event.type === 'seated')
  assert.equal(again.length, 2, 'the second welcome re-seats the same member')
  const second = again[1]
  assert.ok(second !== undefined && second.type === 'seated')
  assert.equal(second.playback, null)
})

test('the view the background sends is the one shape the page accepts', () => {
  const message = viewMessage(emptyView())

  assert.equal(isViewMessage(message), true)
  assert.equal(isViewMessage({ type: 'chat', text: 'hi' }), false)
  assert.equal(isViewMessage({ kind: message.kind, view: { joined: true } }), false)
  assert.equal(isViewMessage(null), false)
})

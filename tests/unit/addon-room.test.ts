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
  JOINED_TAB_KEY,
  joinedTabOf,
  parseSeat,
  PENDING_JOIN_KEY,
  pendingJoinOf,
  RECONNECT_DELAY_MS,
  RoomClient,
  SEAT_KEY,
  seatTarget,
  storedSeat,
  UNFOLLOWABLE_PAGE,
  type AddonStore,
  type RoomEvent,
  type SocketLike,
  type Timers,
} from '../../extension/src/room.ts'
import {
  applyRoomEvent,
  completeJoin,
  CONTENT_SCRIPT_ID,
  endRoom,
  fillPageTitle,
  followRoomPage,
  grantArrived,
  GRANTS_KEY,
  grantedOf,
  handleTabRequest,
  LEAVE_GRANT_UNNAMED,
  leaveHeldSentence,
  NO_TAB_SENTENCE,
  NOT_ROOMS_TAB,
  PENDING_FILM_KEY,
  PENDING_GRANTS_KEY,
  pendingFilmOf,
  repairPanel,
  ROOM_PAGE_READ_MS,
  roomView,
  SCRIPT_NOT_INJECTED,
  SCRIPT_NOT_REGISTERED,
  storedRoom,
  TAB_GONE,
  tabIsJoined,
  type DynamicScript,
  type Injection,
  type RoomControl,
  type ScriptingLike,
  type TabDeps,
  type TabsLike,
} from '../../extension/src/background.ts'
import type { PermissionsLike } from '../../extension/src/permission.ts'
import {
  emptyView,
  isJoinTarget,
  isTabRequest,
  isViewMessage,
  pageSite,
  viewMessage,
} from '../../extension/src/bridge.ts'
import { cardFromView, initialCard } from '../../extension/src/popup.ts'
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

/* -------------------------------------------------------------------------- *
 * T257 / D2-D3: the room belongs to one tab, and the background knows which.
 *
 * `handleTabRequest` is the one handler the join, the "is this tab the room's"
 * and the leave arrive at (`background.ts`), and it takes its two storage areas
 * and its two browser APIs as parameters - so everything below is asked with no
 * browser, and a "woken worker" is simply the same question put to stores built
 * from what is on disk.
 * -------------------------------------------------------------------------- */

/** The site the room's own address grants, in Chrome's grammar (D2 keeps the port). */
const SITE = 'http://10.0.0.9:8123/*'
/** The room's own invitation, the string the pending join carries. */
const INVITATION = LINK

/** One storage area, with the three calls the add-on makes, readable by the test. */
class Area {
  readonly data = new Map<string, unknown>()
  readonly store: AddonStore = {
    get: async (key: string): Promise<unknown> => this.data.get(key),
    set: async (key: string, value: unknown): Promise<void> => {
      this.data.set(key, value)
    },
    remove: async (key: string): Promise<void> => {
      this.data.delete(key)
    },
  }

  /**
   * What a worker that went to sleep and woke up holds: the same entries, in a
   * store object it has never seen, with nothing of the last worker's memory.
   */
  woken(): Area {
    const copy = new Area()
    for (const [key, value] of this.data) copy.data.set(key, structuredClone(value))
    return copy
  }
}

/** `chrome.scripting`, as the background uses it: one id, replaced rather than doubled. */
class FakeScripting implements ScriptingLike {
  readonly registered: DynamicScript[] = []
  readonly unregistered: string[] = []
  /** T261: every `executeScript`, in order - the one a Join makes into the tab. */
  readonly injected: Injection[] = []
  /** What Chrome does when the site will not take a content script. */
  refuse = false
  /** T261: what Chrome does when a tab's document will not take the injection. */
  refuseInjection = false

  registerContentScripts(scripts: DynamicScript[]): void {
    if (this.refuse) throw new Error('Cannot access contents of the page')
    for (const script of scripts) {
      const at = this.registered.findIndex((one) => one.id === script.id)
      if (at === -1) this.registered.push(script)
      else this.registered[at] = script
    }
  }

  unregisterContentScripts(filter?: { ids?: string[] }): void {
    for (const id of filter?.ids ?? []) {
      this.unregistered.push(id)
      const at = this.registered.findIndex((one) => one.id === id)
      if (at === -1) throw new Error(`Nonexistent script ID '${id}'`)
      this.registered.splice(at, 1)
    }
  }

  executeScript(injection: Injection): void {
    if (this.refuseInjection) throw new Error('Cannot access contents of the page')
    this.injected.push(injection)
  }
}

/** `chrome.permissions`, as T256 wrapped it: a set of granted origins. */
class FakeSites implements PermissionsLike {
  readonly granted = new Set<string>()
  readonly removed: string[] = []
  /** T266: the sites this browser will not let go of - `remove` answers `false`. */
  readonly hold = new Set<string>()

  request(options: { origins: string[] }): boolean {
    for (const origin of options.origins) this.granted.add(origin)
    return true
  }

  remove(options: { origins: string[] }): boolean {
    this.removed.push(...options.origins)
    if (options.origins.some((origin) => this.hold.has(origin))) return false
    const had = options.origins.some((origin) => this.granted.has(origin))
    for (const origin of options.origins) this.granted.delete(origin)
    return had
  }

  contains(options: { origins: string[] }): boolean {
    return options.origins.some((origin) => this.granted.has(origin))
  }
}

/** The room, with its socket held still: what the verb asked for, and nothing dialled. */
class FakeRoom implements RoomControl {
  readonly joins: Array<{ target: JoinTarget; name: string }> = []
  leaves = 0

  join(target: JoinTarget, name: string): void {
    this.joins.push({ target, name })
  }

  leave(local: AddonStore): void {
    this.leaves += 1
    // The real one, so "the room is cleared" is the seat going with it.
    endRoom(local)
  }
}

/** `chrome.tabs`, as the background uses it: an address per tab, and every move recorded (T261). */
class RecordingTabs implements TabsLike {
  readonly here: Record<number, string>
  readonly updated: Array<{ tabId: number; url: string }> = []
  /** T265: what this browser will tell the add-on about a tab's title. */
  readonly titles: Record<number, string>
  /** T274: what the browser says about a tab's load - `'loading'` is one still navigating. */
  readonly statuses: Record<number, string>

  constructor(
    here: Record<number, string>,
    titles: Record<number, string> = {},
    statuses: Record<number, string> = {},
  ) {
    this.here = here
    this.titles = titles
    this.statuses = statuses
  }

  async get(tabId: number): Promise<{ url?: string; title?: string; status?: string } | undefined> {
    const url = this.here[tabId]
    if (url === undefined) return undefined
    const title = this.titles[tabId]
    const status = this.statuses[tabId]
    return status === undefined
      ? title === undefined
        ? { url }
        : { url, title }
      : title === undefined
        ? { url, status }
        : { url, title, status }
  }

  async update(tabId: number, properties: { url: string }): Promise<unknown> {
    this.updated.push({ tabId, url: properties.url })
    this.here[tabId] = properties.url
    return undefined
  }
}

/** A browser with no such tab: the tab closed while the card was open (T265). */
class GoneTabs implements TabsLike {
  async get(): Promise<{ url?: string; title?: string } | undefined> {
    throw new Error('No tab with id: 7')
  }

  async update(): Promise<unknown> {
    throw new Error('No tab with id: 7')
  }
}

/** One background's worth of deps, over stores and APIs the test can look inside. */
function tabRig(): {
  local: Area
  session: Area
  sites: FakeSites
  scripting: FakeScripting
  room: FakeRoom
  deps: TabDeps
} {
  const local = new Area()
  const session = new Area()
  const sites = new FakeSites()
  const scripting = new FakeScripting()
  const room = new FakeRoom()
  return {
    local,
    session,
    sites,
    scripting,
    room,
    deps: { local: local.store, session: session.store, scripting, permissions: sites, family: 'chrome' },
  }
}

test('the joined tab is the room\'s, read from storage before and after a wake (T257)', async () => {
  const rig = tabRig()
  const target = targetFor()

  // Nothing joined: no tab is the room's, and that answer is read, not remembered.
  assert.deepEqual(await handleTabRequest({ type: 'isJoinedTab', tabId: 7 }, rig.deps, rig.room), {
    ok: true,
    joined: false,
  })

  // The card's Join: the room is joined, and the tab is not yet the room's - the
  // site has not been granted, so nothing is injected into any page.
  assert.deepEqual(await handleTabRequest({ type: 'join', target, name: 'Ana', tabId: 7 }, rig.deps, rig.room), {
    ok: true,
  })
  assert.equal(rig.room.joins.length, 1, 'the room is joined by the verb, once')
  assert.deepEqual(rig.room.joins[0]?.target, target)
  assert.deepEqual(pendingJoinOf(rig.session.data.get(PENDING_JOIN_KEY)), { invitation: INVITATION, tabId: 7 })
  assert.equal(rig.session.data.has(JOINED_TAB_KEY), false, 'a join waiting for its grant has no joined tab yet')
  assert.equal(rig.scripting.registered.length, 0, 'and nothing is loaded onto any page')

  // The browser answers its own prompt: that is the one event `onAdded` carries.
  const done = await completeJoin(rig.deps, [SITE])
  assert.equal(done.ok, true)
  assert.deepEqual(joinedTabOf(rig.session.data.get(JOINED_TAB_KEY)), { tabId: 7, sitePattern: SITE })
  assert.equal(rig.session.data.has(PENDING_JOIN_KEY), false, 'the pending join is cleared, not left behind')
  // T261: the tab that is already on the room's page is handed the panel now,
  // once, with the same file the registration names.
  assert.deepEqual(rig.scripting.injected, [
    { target: { tabId: 7, allFrames: true }, files: ['content.js'] },
  ])

  assert.deepEqual(await handleTabRequest({ type: 'isJoinedTab', tabId: 7 }, rig.deps, rig.room), {
    ok: true,
    joined: true,
  })
  assert.deepEqual(await handleTabRequest({ type: 'isJoinedTab', tabId: 8 }, rig.deps, rig.room), {
    ok: true,
    joined: false,
  })

  // A worker that went to sleep and woke up: the same two areas, in stores it has
  // never seen, and no memory of the join at all (§10.2, D3).
  const woken: TabDeps = {
    local: rig.local.woken().store,
    session: rig.session.woken().store,
    scripting: rig.scripting,
    permissions: rig.sites,
    family: 'chrome',
  }
  assert.deepEqual(await handleTabRequest({ type: 'isJoinedTab', tabId: 7 }, woken, new FakeRoom()), {
    ok: true,
    joined: true,
  })
  assert.deepEqual(await handleTabRequest({ type: 'isJoinedTab', tabId: 8 }, woken, new FakeRoom()), {
    ok: true,
    joined: false,
  })

  // And a woken worker with nothing in session storage says no, whatever the
  // worker before it knew: the joined tab is never a memory.
  const blank: TabDeps = { ...woken, session: new Area().store }
  assert.deepEqual(await handleTabRequest({ type: 'isJoinedTab', tabId: 7 }, blank, new FakeRoom()), {
    ok: true,
    joined: false,
  })
})

test('a join whose card dies at the prompt still completes, from one onAdded (T257)', async () => {
  const rig = tabRig()
  const target = targetFor()

  await handleTabRequest({ type: 'join', target, name: 'Ana', tabId: 12 }, rig.deps, rig.room)
  // Chrome closes the card the moment the person answers its prompt: nothing in
  // the card can run after this line, and the pending record is all that is left.
  assert.deepEqual(pendingJoinOf(rig.session.data.get(PENDING_JOIN_KEY)), { invitation: INVITATION, tabId: 12 })

  // Another site's grant is not this join's (D2: the room's own origin, not any).
  const elsewhere = await completeJoin(rig.deps, ['http://example.com/*'])
  assert.equal(elsewhere.ok, false)
  assert.equal(rig.scripting.registered.length, 0, 'a grant for another site switches nothing on')
  assert.equal(rig.session.data.has(PENDING_JOIN_KEY), true, 'and the join is still waiting for its own')

  // The room's own site arrives: joined tab, one registration, no pending record.
  const done = await completeJoin(rig.deps, [SITE])
  assert.equal(done.ok, true)
  assert.deepEqual(joinedTabOf(rig.session.data.get(JOINED_TAB_KEY)), { tabId: 12, sitePattern: SITE })
  assert.equal(rig.session.data.has(PENDING_JOIN_KEY), false)
  assert.deepEqual(rig.scripting.registered, [
    {
      id: CONTENT_SCRIPT_ID,
      matches: [SITE],
      js: ['content.js'],
      runAt: 'document_start',
      allFrames: true,
      persistAcrossSessions: true,
    },
  ])

  // One id: a second join for the same site replaces its registration rather
  // than colliding with it.
  await handleTabRequest({ type: 'join', target, name: 'Ana', tabId: 12 }, rig.deps, rig.room)
  await completeJoin(rig.deps, [SITE])
  assert.deepEqual(rig.scripting.registered.map((one) => one.matches), [[SITE]], 'one registration, one site')
})

test('a registration the browser refuses is said in words, never swallowed (T257)', async () => {
  const rig = tabRig()
  rig.scripting.refuse = true

  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 3 }, rig.deps, rig.room)
  const done = await completeJoin(rig.deps, [SITE])

  assert.equal(done.ok, false)
  assert.equal(done.sentence, SCRIPT_NOT_REGISTERED)
  assert.equal(rig.session.data.has(JOINED_TAB_KEY), false, 'a tab is not the room\'s on a failed registration')
  assert.equal(rig.session.data.has(PENDING_JOIN_KEY), false, 'and the pending join is spent, not replayed')

  // The person presses Join again, and this time the browser takes it.
  rig.scripting.refuse = false
  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 3 }, rig.deps, rig.room)
  assert.equal((await completeJoin(rig.deps, [SITE])).ok, true)
  assert.deepEqual(joinedTabOf(rig.session.data.get(JOINED_TAB_KEY)), { tabId: 3, sitePattern: SITE })
})

test('leave clears the room, the joined tab, the registration and the grant (T257)', async () => {
  const rig = tabRig()
  const target = targetFor()
  // The room's own address lives in the seat, in local storage, and nowhere else.
  rig.local.data.set(SEAT_KEY, {
    id: 'm1',
    proof: 'p1',
    code: CODE,
    name: 'Ana',
    address: INVITATION,
  })
  rig.local.data.set(CLOCK_KEY, { code: CODE, offset: 12, rtt: 4 })

  await handleTabRequest({ type: 'join', target, name: 'Ana', tabId: 7 }, rig.deps, rig.room)
  await completeJoin(rig.deps, [SITE])
  // The grant the browser holds after a real Join.
  rig.sites.request({ origins: [SITE] })
  assert.equal(rig.scripting.registered.length, 1)

  // A Leave naming another tab is not the room's Leave: nothing happens at all.
  assert.deepEqual(await handleTabRequest({ type: 'leave', tabId: 9 }, rig.deps, rig.room), {
    ok: false,
    joined: false,
  })
  assert.equal(rig.session.data.has(JOINED_TAB_KEY), true, 'another tab cannot end the room')
  assert.equal(rig.scripting.registered.length, 1)
  assert.deepEqual(rig.sites.removed, [])

  assert.deepEqual(await handleTabRequest({ type: 'leave', tabId: 7 }, rig.deps, rig.room), {
    ok: true,
    joined: false,
  })
  assert.equal(rig.session.data.has(JOINED_TAB_KEY), false, 'the joined tab is gone')
  assert.equal(rig.session.data.has(PENDING_JOIN_KEY), false)
  assert.equal(rig.scripting.registered.length, 0, 'the site\'s content script is taken away')
  assert.deepEqual(rig.scripting.unregistered.at(-1), CONTENT_SCRIPT_ID)
  assert.deepEqual(rig.sites.removed, [SITE], 'and the grant goes through T256\'s dropSite')
  assert.equal(rig.sites.granted.has(SITE), false)
  assert.equal(rig.room.leaves, 1)
  // The room is cleared where a woken worker would look for it: the seat in local.
  assert.equal(await storedRoom(rig.local.store), null, 'a woken worker has no address to dial')
  assert.deepEqual(await handleTabRequest({ type: 'isJoinedTab', tabId: 7 }, rig.deps, rig.room), {
    ok: true,
    joined: false,
  })

  // A join after a leave works again: a fresh pending record, its own grant, and
  // the tab is the room's once more.
  assert.deepEqual(await handleTabRequest({ type: 'join', target, name: 'Ana', tabId: 7 }, rig.deps, rig.room), {
    ok: true,
  })
  assert.deepEqual(pendingJoinOf(rig.session.data.get(PENDING_JOIN_KEY)), { invitation: INVITATION, tabId: 7 })
  rig.sites.request({ origins: [SITE] })
  assert.equal((await completeJoin(rig.deps, [SITE])).ok, true)
  assert.equal(await tabIsJoined(rig.session.store, 7), true)
  assert.equal(rig.scripting.registered.length, 1)
})

test('a join into a site the browser already holds completes at once (T257)', async () => {
  const rig = tabRig()
  // A browser that holds the site asks the person nothing, so no `onAdded` will
  // ever arrive: the join has to finish on the verb itself (D2's answer, the
  // other way round).
  rig.sites.request({ origins: [SITE] })

  assert.deepEqual(
    await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 4 }, rig.deps, rig.room),
    { ok: true },
  )
  assert.deepEqual(joinedTabOf(rig.session.data.get(JOINED_TAB_KEY)), { tabId: 4, sitePattern: SITE })
  assert.equal(rig.session.data.has(PENDING_JOIN_KEY), false)
  assert.deepEqual(rig.scripting.registered.map((one) => one.matches), [[SITE]])
})

test('a join never depends on a live port: the request alone carries the tab (T257)', async () => {
  // The card sends one message and no port is opened: what `handleRequest`'s
  // port half used to need is exactly what this ticket takes away (D2, T215).
  assert.equal(isTabRequest({ type: 'isJoinedTab', tabId: 1 }), true)
  assert.equal(isTabRequest({ type: 'join', target: targetFor(), name: '', tabId: 1 }), true)
  assert.equal(isTabRequest({ type: 'leave', tabId: 1 }), true)
  assert.equal(isTabRequest({ type: 'chat', text: 'hi' }), false)
  assert.equal(isTabRequest({ type: 'pin', pinned: true }), false)
  assert.equal(isTabRequest(null), false)

  // A verb that names no tab is refused in words rather than guessed at.
  const rig = tabRig()
  assert.deepEqual(await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana' }, rig.deps, rig.room), {
    ok: false,
    sentence: 'The add-on could not tell which tab this card belongs to.',
  })
  assert.equal(rig.room.joins.length, 0, 'and no room is joined on a verb that cannot say whose it is')
  assert.equal(rig.session.data.has(PENDING_JOIN_KEY), false)
})

/* -------------------------------------------------------------------------- *
 * T261 / D3: the boundary is the stored tab, everywhere.
 *
 * Two faults the phase review found, both a tab that was never joined treated as
 * though it were: a Join into a tab already sitting on the room's page left no
 * panel (a dynamic registration only reaches documents loaded after it), and the
 * room's `page` event followed every tab holding a port when the worker did not
 * know the joined tab - which a woken worker never does.
 * -------------------------------------------------------------------------- */

/** A page the room can move a tab to, and one it is nowhere near. */
const ROOM_PAGE = 'https://fixture.test/watch?v=1'
const ELSEWHERE = 'https://fixture.test/elsewhere'

test('a join into a tab already on the room\'s page injects once, there, every frame (T261)', async () => {
  const rig = tabRig()
  // The browser already holds the site, so no prompt and no `onAdded`: the join
  // finishes on the verb itself.
  rig.sites.request({ origins: [SITE] })
  const tabs = new RecordingTabs({ 4: ROOM_PAGE, 8: ELSEWHERE })

  assert.deepEqual(
    await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 4 }, rig.deps, rig.room),
    { ok: true },
  )
  // One injection: the joined tab, every frame, and the very file the
  // registration names - never a second copy of the content script.
  assert.deepEqual(rig.scripting.injected, [
    { target: { tabId: 4, allFrames: true }, files: ['content.js'] },
  ])
  assert.deepEqual(rig.scripting.registered.map((one) => one.js), [['content.js']])

  // A later page event - a document loading into that tab - is the
  // registration's, never another injection.
  await followRoomPage(ROOM_PAGE, rig.deps, tabs, new Map())
  assert.equal(rig.scripting.injected.length, 1, 'a second load is served by the registration')
  assert.deepEqual(tabs.updated, [], 'the joined tab is already on the room\'s page')
})

test('an injection the tab refuses is one sentence, not a silent no-op (T261)', async () => {
  const rig = tabRig()
  rig.scripting.refuseInjection = true

  // The join waiting on the browser's own prompt, finished by the grant the
  // prompt answers. The room, the site and the joined tab all stand: what failed
  // is the one injection into the document that was already there.
  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 5 }, rig.deps, rig.room)
  const done = await completeJoin(rig.deps, [SITE])
  assert.equal(done.ok, true)
  assert.equal(done.sentence, SCRIPT_NOT_INJECTED)
  assert.deepEqual(joinedTabOf(rig.session.data.get(JOINED_TAB_KEY)), { tabId: 5, sitePattern: SITE })

  // A site the browser now holds finishes on the verb, and the card is told the
  // same sentence there rather than a join that silently shows nothing.
  rig.sites.request({ origins: [SITE] })
  assert.deepEqual(
    await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 6 }, rig.deps, rig.room),
    { ok: true, sentence: SCRIPT_NOT_INJECTED },
  )
  assert.equal(SCRIPT_NOT_INJECTED.includes('\n'), false, 'one sentence, and it is the one the view carries')
  assert.equal(rig.scripting.injected.length, 0, 'nothing was injected, and nothing pretends it was')

  // And a record that already names the tab is not injected a second time: one
  // injection per tab, not one per press of Join.
  assert.deepEqual(
    await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 6 }, rig.deps, rig.room),
    { ok: true },
  )
  assert.equal(rig.scripting.injected.length, 0, 'a tab the record already names is not injected again')
})

test('after leave, a page event navigates neither the old joined tab nor a tab holding a port (T261)', async () => {
  const rig = tabRig()
  rig.sites.request({ origins: [SITE] })
  const tabs = new RecordingTabs({ 7: ELSEWHERE, 8: ELSEWHERE })

  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, rig.deps, rig.room)
  // The room's page arrives: the joined tab goes there, and only the joined tab -
  // tab 8 is the tab this worker has a port in, and it stays where it is.
  await followRoomPage(ROOM_PAGE, rig.deps, tabs, new Map())
  assert.deepEqual(tabs.updated.map((one) => one.tabId), [7])

  // Leave: the room, the record and the registration are gone.
  assert.deepEqual(await handleTabRequest({ type: 'leave', tabId: 7 }, rig.deps, rig.room), {
    ok: true,
    joined: false,
  })
  assert.equal(rig.session.data.has(JOINED_TAB_KEY), false)

  // The page event after it: with no joined record nothing is followed, so a tab
  // that still holds a port is not navigated by a later page.
  const after = new RecordingTabs({ 7: ELSEWHERE, 8: ELSEWHERE })
  await followRoomPage(ROOM_PAGE, rig.deps, after, new Map())
  assert.deepEqual(after.updated, [])
})

/* -------------------------------------------------------------------------- *
 * T262 / D3: Leave ends a room no record names, and the ask names its own tab.
 *
 * Two holes the phase review found. `chrome.storage.session` dies with the
 * browser and `chrome.storage.local` does not, so after a restart the seat is the
 * whole room and Leave used to answer ok and end nothing - a woken worker then
 * rebuilt the room from that seat. And a content script has no `chrome.tabs`, so
 * its `{ type: 'isJoinedTab' }` names no tab and was answered "not joined" in
 * every tab, the joined one included.
 * -------------------------------------------------------------------------- */

test('a leave with a seat and no session record still ends the room (T262)', async () => {
  const rig = tabRig()
  // Exactly what a browser restart leaves: the seat (and the clock) in local, no
  // joined tab and no pending join - and the registration, which survives the
  // restart on purpose (`persistAcrossSessions`).
  rig.local.data.set(SEAT_KEY, { id: 'm1', proof: 'p1', code: CODE, name: 'Ana', address: INVITATION })
  rig.local.data.set(CLOCK_KEY, { code: CODE, offset: 12, rtt: 4 })
  rig.scripting.registerContentScripts([
    {
      id: CONTENT_SCRIPT_ID,
      matches: [SITE],
      js: ['content.js'],
      runAt: 'document_start',
      allFrames: true,
      persistAcrossSessions: true,
    },
  ])
  assert.equal(rig.session.data.has(JOINED_TAB_KEY), false, 'the record that named the tab died with the browser')
  assert.notEqual(await storedRoom(rig.local.store), null, 'and the seat is the whole room a wake would rebuild')

  // Leave, naming no tab at all - the card is gone with the restart, and the only
  // tab that could press it is a page the add-on is still switched on for.
  const answer = await handleTabRequest({ type: 'leave' }, rig.deps, rig.room)
  assert.equal(answer?.ok, true)
  assert.equal(answer?.joined, false)
  assert.equal(answer?.sentence, LEAVE_GRANT_UNNAMED, 'the site it cannot name is said, not swallowed')
  assert.equal(rig.room.leaves, 1, 'the room is ended, not merely forgotten')
  assert.equal(rig.session.data.has(JOINED_TAB_KEY), false)
  assert.equal(rig.session.data.has(PENDING_JOIN_KEY), false)
  assert.equal(rig.scripting.registered.length, 0, 'the site comes off: its one id is still known')
  assert.deepEqual(rig.sites.removed, [], 'and no grant is asked for a pattern no record names')

  // Nothing a woken worker could dial: the seat and the clock are gone from the
  // one area they live in, so a later `restoreRoom` finds no room to rebuild.
  assert.equal(await storedRoom(rig.local.store), null)
  assert.equal(await storedRoom(rig.local.woken().store), null)
  assert.equal(rig.local.data.has(CLOCK_KEY), false)

  // And with nothing at all stored, Leave is still idempotent: ok, and no second
  // ending of a room that is already over.
  assert.deepEqual(await handleTabRequest({ type: 'leave' }, rig.deps, rig.room), { ok: true, joined: false })
  assert.equal(rig.room.leaves, 1, 'a leave with nothing to end ends nothing')
  assert.equal(rig.scripting.unregistered.length, 1, 'and asks the browser for nothing')
})

test('a page ask that names no tab is answered from its sender (T262)', async () => {
  const rig = tabRig()
  // A browser that holds the site finishes the join on the verb itself, so the
  // joined tab is stored here without any prompt.
  rig.sites.request({ origins: [SITE] })
  assert.deepEqual(
    await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, rig.deps, rig.room),
    { ok: true },
  )

  // The page's own ask: `content.ts` sends `{ type: 'isJoinedTab' }`, because a
  // content script has no `chrome.tabs`, and the sender is the browser's word on
  // where it came from.
  assert.deepEqual(await handleTabRequest({ type: 'isJoinedTab' }, rig.deps, rig.room, { tab: { id: 7 } }), {
    ok: true,
    joined: true,
  })
  assert.deepEqual(await handleTabRequest({ type: 'isJoinedTab' }, rig.deps, rig.room, { tab: { id: 8 } }), {
    ok: true,
    joined: false,
  })

  // Neither a tab id nor a sender: could not say, so never a yes.
  assert.deepEqual(await handleTabRequest({ type: 'isJoinedTab' }, rig.deps, rig.room), {
    ok: false,
    joined: false,
    sentence: NO_TAB_SENTENCE,
  })
  assert.deepEqual(await handleTabRequest({ type: 'isJoinedTab' }, rig.deps, rig.room, {}), {
    ok: false,
    joined: false,
    sentence: NO_TAB_SENTENCE,
  })

  // A message that names a tab behaves exactly as before, and its name wins over
  // the sender: an extension page that said which tab it meant said it.
  assert.deepEqual(
    await handleTabRequest({ type: 'isJoinedTab', tabId: 8 }, rig.deps, rig.room, { tab: { id: 7 } }),
    { ok: true, joined: false },
  )
  assert.deepEqual(await handleTabRequest({ type: 'isJoinedTab', tabId: 7 }, rig.deps, rig.room, { tab: { id: 8 } }), {
    ok: true,
    joined: true,
  })

  // Leave is the same rule: a page cannot name a tab, so the sender decides
  // whether the press is the room's own or another tab's.
  assert.deepEqual(await handleTabRequest({ type: 'leave' }, rig.deps, rig.room, { tab: { id: 8 } }), {
    ok: false,
    joined: false,
  })
  assert.equal(rig.session.data.has(JOINED_TAB_KEY), true, 'another tab cannot end the room')
  assert.equal(rig.room.leaves, 0)

  assert.deepEqual(await handleTabRequest({ type: 'leave' }, rig.deps, rig.room, { tab: { id: 7 } }), {
    ok: true,
    joined: false,
  })
  assert.equal(rig.room.leaves, 1, 'the room\'s own tab ended it')
  assert.equal(rig.session.data.has(JOINED_TAB_KEY), false)
})

/* -------------------------------------------------------------------------- *
 * T265 / D2: the card names the site the room is watching, and a press grants
 * and enters it.
 *
 * The card cannot read a tab's address itself (T259's report: a browser hides it
 * until the add-on holds that origin's grant), so the background is where the
 * page the room is watching becomes a value - the view's `page` - and
 * `switchSite` is the verb after the card's own ask.
 * -------------------------------------------------------------------------- */

/** A page the room moved to, on a site the invitation never granted. */
const WATCHED_PAGE = 'https://player.test:8443/watch?v=7'
/** What Chrome asks for it: that origin and nothing wider (D2 keeps the port). */
const WATCHED_SITE = 'https://player.test:8443/*'

test('the view carries the page the room is watching, and the one site it names (T265)', async () => {
  const rig = tabRig()
  // The room's page, as a `welcome` or a `pageCommitted` announces it.
  const event: RoomEvent = { type: 'page', page: WATCHED_PAGE, from: 'welcome' }
  applyRoomEvent(event)
  assert.deepEqual(roomView().page, { url: WATCHED_PAGE, title: null }, 'the browser gave no title')

  // The card reads the same page the same way: one origin, one pattern, one name.
  assert.deepEqual(pageSite(WATCHED_PAGE, 'chrome'), {
    pattern: WATCHED_SITE,
    origin: 'https://player.test:8443',
    site: 'player.test:8443',
  })
  // Firefox drops the port, never the origin.
  assert.deepEqual(pageSite(WATCHED_PAGE, 'firefox'), {
    pattern: 'https://player.test/*',
    origin: 'https://player.test',
    site: 'player.test',
  })
  // A page that is not a site is nothing to ask for.
  assert.equal(pageSite('chrome://newtab', 'chrome'), null)
  assert.equal(pageSite('not an address', 'chrome'), null)

  // A title reaches the view only when the browser will give one for the tab the
  // joined tab really is - and the card paints what it is told.
  rig.sites.request({ origins: [SITE] })
  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, rig.deps, rig.room)
  const tabs = new RecordingTabs({ 7: WATCHED_PAGE }, { 7: 'Episode 7' })
  await fillPageTitle(WATCHED_PAGE, tabs)
  assert.deepEqual(roomView().page, { url: WATCHED_PAGE, title: 'Episode 7' })

  // Leave forgets it: a new room's page is not the last room's (T257's rule).
  endRoom(rig.local.store)
  assert.equal(roomView().page, null)
})

test('a press for the room\'s new site switches that one site on and moves the joined tab only (T265)', async () => {
  const rig = tabRig()
  rig.sites.request({ origins: [SITE] })
  const tabs = new RecordingTabs({ 7: ELSEWHERE, 8: ELSEWHERE })
  const sent = new Map<number, string>()

  // The join the room's own invitation made: tab 7 is the room's tab, on the old
  // site - and tab 8 is another tab on the same site, which is never moved.
  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, rig.deps, rig.room)

  // The card has already asked for the watched page's origin; this is the half
  // after the grant.
  rig.sites.request({ origins: [WATCHED_SITE] })
  const answer = await handleTabRequest(
    { type: 'switchSite', tabId: 7, url: WATCHED_PAGE },
    rig.deps,
    rig.room,
    null,
    tabs,
    sent,
  )
  assert.deepEqual(answer, { ok: true, joined: true })

  // One registration, and it carries both origins the join holds (T272): the
  // invitation's own stays registered, rather than being replaced by the newest.
  assert.deepEqual(rig.scripting.registered.map((one) => one.matches), [[SITE, WATCHED_SITE]])
  // The joined tab went to the room's page; the other tab did not move.
  assert.deepEqual(tabs.updated, [{ tabId: 7, url: WATCHED_PAGE }])
  assert.equal(tabs.here[8], ELSEWHERE)
  // And the record now carries the site the person granted (T257, T262).
  assert.deepEqual(joinedTabOf(rig.session.data.get(JOINED_TAB_KEY)), { tabId: 7, sitePattern: WATCHED_SITE })
  assert.deepEqual(roomView().page, { url: WATCHED_PAGE, title: null })

  // Leave drops the grant the press made **and** the one the join did: the record
  // carries one pattern, and both were taken from the browser (T266).
  assert.deepEqual(await handleTabRequest({ type: 'leave', tabId: 7 }, rig.deps, rig.room), {
    ok: true,
    joined: false,
  })
  assert.deepEqual(rig.sites.removed, [SITE, WATCHED_SITE])
})

test('a switch for another tab does nothing but say so (T265)', async () => {
  const rig = tabRig()
  rig.sites.request({ origins: [SITE] })
  const tabs = new RecordingTabs({ 7: ELSEWHERE, 8: ELSEWHERE })
  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, rig.deps, rig.room)

  // D3: the room belongs to one tab, and a verb naming another is not its to make.
  const answer = await handleTabRequest(
    { type: 'switchSite', tabId: 8, url: WATCHED_PAGE },
    rig.deps,
    rig.room,
    null,
    tabs,
    new Map(),
  )
  assert.deepEqual(answer, { ok: false, joined: false, sentence: NOT_ROOMS_TAB })
  assert.deepEqual(tabs.updated, [], 'no tab is moved for another tab\'s ask')
  assert.deepEqual(rig.scripting.registered.map((one) => one.matches), [[SITE]], 'and no site is switched on')
})

test('a registration or a tab the browser refuses is one sentence each (T265)', async () => {
  // The registration: the site is the browser's, but the add-on cannot switch on.
  const refuses = tabRig()
  refuses.sites.request({ origins: [SITE] })
  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, refuses.deps, refuses.room)
  refuses.scripting.refuse = true
  const tabs = new RecordingTabs({ 7: ELSEWHERE })
  assert.deepEqual(
    await handleTabRequest({ type: 'switchSite', tabId: 7, url: WATCHED_PAGE }, refuses.deps, refuses.room, null, tabs, new Map()),
    { ok: false, sentence: SCRIPT_NOT_REGISTERED },
  )
  assert.deepEqual(tabs.updated, [], 'and nothing is moved towards a site with no panel on it')

  // The tab: registered first, because a tab sent to a site the add-on is not on
  // would load the room's page with no panel - then the press says the tab is gone.
  const gone = tabRig()
  gone.sites.request({ origins: [SITE] })
  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, gone.deps, gone.room)
  assert.deepEqual(
    await handleTabRequest(
      { type: 'switchSite', tabId: 7, url: WATCHED_PAGE },
      gone.deps,
      gone.room,
      null,
      new GoneTabs(),
      new Map(),
    ),
    { ok: false, sentence: TAB_GONE },
  )
  assert.deepEqual(gone.scripting.registered.map((one) => one.matches), [[SITE, WATCHED_SITE]])

  // A page the app cannot canonicalise is not followed at all.
  assert.deepEqual(
    await handleTabRequest(
      { type: 'switchSite', tabId: 7, url: 'not an address' },
      gone.deps,
      gone.room,
      null,
      new RecordingTabs({ 7: ELSEWHERE }),
      new Map(),
    ),
    { ok: false, sentence: UNFOLLOWABLE_PAGE },
  )
})

/* -------------------------------------------------------------------------- *
 * T266 / R62: Leave releases every grant the join path took, and a page cannot
 * end a room it does not name.
 *
 * Two holes the phase review found. The joined record carries one pattern - the
 * last site a press switched to (T265) - so after "Watch on <site>" Leave gave
 * back the new site and left the room's own origin granted, which is the grant
 * the person gave at Join. And the branch that ends a room whose session records
 * are gone compared no tab id at all, so any page on a granted origin could end
 * the room after a browser restart.
 * -------------------------------------------------------------------------- */

test('leave releases the invitation\'s grant and the site a press added (T266)', async () => {
  const rig = tabRig()
  const tabs = new RecordingTabs({ 7: ELSEWHERE })
  // The browser already holds the room's site, so the join finishes on the verb.
  rig.sites.request({ origins: [SITE] })
  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, rig.deps, rig.room)
  assert.deepEqual(grantedOf(rig.session.data.get(GRANTS_KEY)), [SITE], 'the join remembered its own origin')

  // The room follows its host to another site, and the person presses for it
  // (T265): a second grant, on a second origin.
  rig.sites.request({ origins: [WATCHED_SITE] })
  assert.deepEqual(
    await handleTabRequest(
      { type: 'switchSite', tabId: 7, url: WATCHED_PAGE },
      rig.deps,
      rig.room,
      null,
      tabs,
      new Map(),
    ),
    { ok: true, joined: true },
  )
  assert.deepEqual(grantedOf(rig.session.data.get(GRANTS_KEY)), [SITE, WATCHED_SITE])
  // The record carries the last site, which is exactly why the list has to exist.
  assert.deepEqual(joinedTabOf(rig.session.data.get(JOINED_TAB_KEY)), { tabId: 7, sitePattern: WATCHED_SITE })

  // Leave gives both back, and says nothing, because nothing is still held.
  assert.deepEqual(await handleTabRequest({ type: 'leave', tabId: 7 }, rig.deps, rig.room), {
    ok: true,
    joined: false,
  })
  assert.deepEqual([...rig.sites.removed].sort(), [SITE, WATCHED_SITE].sort(), 'both origins are dropped')
  assert.equal(rig.sites.granted.size, 0, 'no grant the add-on took survives')
  assert.equal(rig.session.data.has(GRANTS_KEY), false, 'and the list goes with the room')
})

test('a grant the browser will not release is one sentence naming what survives (T266)', async () => {
  const rig = tabRig()
  const tabs = new RecordingTabs({ 7: ELSEWHERE })
  rig.sites.request({ origins: [SITE] })
  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, rig.deps, rig.room)
  rig.sites.request({ origins: [WATCHED_SITE] })
  await handleTabRequest(
    { type: 'switchSite', tabId: 7, url: WATCHED_PAGE },
    rig.deps,
    rig.room,
    null,
    tabs,
    new Map(),
  )
  // The browser takes the room's own origin away and keeps the site a press added.
  rig.sites.hold.add(WATCHED_SITE)

  const answer = await handleTabRequest({ type: 'leave', tabId: 7 }, rig.deps, rig.room)
  assert.equal(answer?.ok, true, 'the room still ends: the grant left behind is the browser\'s')
  assert.equal(answer?.sentence, leaveHeldSentence([WATCHED_SITE]))
  assert.equal(answer?.sentence?.includes(WATCHED_SITE), true, 'the sentence names what survives')
  assert.equal(answer?.sentence?.includes(SITE), false, 'and not the site it did release')
  assert.equal(answer?.sentence?.includes('\n'), false, 'one sentence')
  assert.equal(rig.sites.granted.has(WATCHED_SITE), true)
  assert.equal(rig.sites.granted.has(SITE), false)
  assert.equal(rig.session.data.has(GRANTS_KEY), false, 'nothing about this room outlives the press')
})

test('a page cannot end a room no record names, and the card\'s leave still does (T266)', async () => {
  const rig = tabRig()
  // Exactly what a browser restart leaves: the seat (and the clock) in local, the
  // registration still in place on purpose (`persistAcrossSessions`), and no
  // session record naming a tab.
  rig.local.data.set(SEAT_KEY, { id: 'm1', proof: 'p1', code: CODE, name: 'Ana', address: INVITATION })
  rig.local.data.set(CLOCK_KEY, { code: CODE, offset: 12, rtt: 4 })
  rig.scripting.registerContentScripts([
    {
      id: CONTENT_SCRIPT_ID,
      matches: [SITE],
      js: ['content.js'],
      runAt: 'document_start',
      allFrames: true,
      persistAcrossSessions: true,
    },
  ])

  // A page on the granted origin asks to leave: the sender is the browser's own
  // word on the tab it came from, and no record says that tab is the room's.
  assert.deepEqual(await handleTabRequest({ type: 'leave' }, rig.deps, rig.room, { tab: { id: 9 } }), {
    ok: false,
    joined: false,
  })
  // Naming a tab of its own does not help a page either: with no record nothing
  // names it as the room's.
  assert.deepEqual(await handleTabRequest({ type: 'leave', tabId: 11 }, rig.deps, rig.room, { tab: { id: 11 } }), {
    ok: false,
    joined: false,
  })
  assert.equal(rig.room.leaves, 0, 'the room is still live after a page asked twice')
  assert.notEqual(await storedRoom(rig.local.store), null, 'and nothing a wake would dial has gone')
  assert.equal(rig.scripting.registered.length, 1, 'the site is still switched on')
  assert.deepEqual(rig.sites.removed, [], 'and no grant was asked about')

  // The card is an extension page: no sender tab, and it names its own tab. Its
  // Leave still ends this room, as T262 built it.
  assert.deepEqual(await handleTabRequest({ type: 'leave', tabId: 12 }, rig.deps, rig.room), {
    ok: true,
    joined: false,
    sentence: LEAVE_GRANT_UNNAMED,
  })
  assert.equal(rig.room.leaves, 1, 'the card\'s own leave ended it')
  assert.equal(await storedRoom(rig.local.store), null)
  assert.equal(rig.scripting.registered.length, 0)
})

/* -------------------------------------------------------------------------- *
 * T272 / D2: the registration keeps every grant the join holds, and the
 * background's own half of T270 is read here.
 *
 * Three things the phase review found. A "Watch on <site>" press registered the
 * newest site alone, so the join's other granted origin was held by the browser
 * and not switched on - a room that returned to it followed the tab and drew no
 * panel, and the card had nothing to offer because the grant was still there.
 * T270's one-prompt join had only the card's fake behind it, so the background's
 * own verbs (`roomPage`, its timeout, a two-origin `completeJoin`, Leave's film
 * record) are driven below as they are, with no card in the way.
 * -------------------------------------------------------------------------- */

/** A page on the room's own site: the earlier origin a room can return to (T272). */
const BACK_HOME = 'http://10.0.0.9:8123/watch?v=9'
/** A third site a room can move to, so "every origin" is more than two. */
const THIRD_PAGE = 'https://third.test/film'
const THIRD_SITE = 'https://third.test/*'

test('a Watch press registers every origin the join holds, so a room can come home (T272)', async () => {
  const rig = tabRig()
  endRoom(rig.local.store)
  const tabs = new RecordingTabs({ 7: ELSEWHERE })
  rig.sites.request({ origins: [SITE] })
  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, rig.deps, rig.room)
  assert.deepEqual(rig.scripting.registered.map((one) => one.matches), [[SITE]], 'the Join registered its own origin')

  // The room follows its host to the film site, and the person presses for it (T265).
  rig.sites.request({ origins: [WATCHED_SITE] })
  assert.deepEqual(
    await handleTabRequest(
      { type: 'switchSite', tabId: 7, url: WATCHED_PAGE },
      rig.deps,
      rig.room,
      null,
      tabs,
      new Map(),
    ),
    { ok: true, joined: true },
  )
  // One registration, and its pattern list is every origin the join holds - not the
  // newest one alone. That list is what the browser injects the panel by, so the
  // earlier origin is switched on, not merely granted.
  assert.deepEqual(rig.scripting.registered.map((one) => one.matches), [[SITE, WATCHED_SITE]])
  assert.deepEqual(rig.scripting.registered.map((one) => one.js), [['content.js']])

  // The room returns to the site the invitation granted: the held registration still
  // names it, which is the reader's proof that page gets its panel. Before T272 this
  // registration named the film site only, and the grant alone put no panel anywhere.
  await followRoomPage(BACK_HOME, rig.deps, tabs, new Map())
  assert.deepEqual(tabs.updated.at(-1), { tabId: 7, url: BACK_HOME })
  assert.equal(rig.scripting.registered[0]?.matches.includes(SITE), true, 'the earlier origin is still switched on')

  // A third site adds a third origin and drops none: the registration only grows.
  applyRoomEvent({ type: 'page', page: THIRD_PAGE, from: 'pageCommitted' })
  rig.sites.request({ origins: [THIRD_SITE] })
  assert.deepEqual(
    await handleTabRequest({ type: 'switchSite', tabId: 7 }, rig.deps, rig.room, null, tabs, new Map()),
    { ok: true, joined: true },
  )
  assert.deepEqual(rig.scripting.registered.map((one) => one.matches), [[SITE, WATCHED_SITE, THIRD_SITE]])
})

test('the room page is answered for a pending join only, and written beside it (T272)', async () => {
  const rig = tabRig()
  endRoom(rig.local.store)

  // Nothing waiting for a prompt: no page is read and none is written.
  assert.deepEqual(await handleTabRequest({ type: 'roomPage', tabId: 7 }, rig.deps, rig.room), {
    ok: false,
    page: null,
  })

  // The card's Join, waiting for the browser's own prompt (D2).
  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, rig.deps, rig.room)
  // Another tab's ask is not this join's: the one prompt belongs to the tab that pressed.
  assert.deepEqual(await handleTabRequest({ type: 'roomPage', tabId: 8 }, rig.deps, rig.room), {
    ok: false,
    page: null,
  })
  assert.equal(rig.session.data.has(PENDING_FILM_KEY), false, 'and nothing was written for it')

  // The room names the page it is watching - its `welcome`'s page frame - and the read
  // hands it back and writes it beside the pending join, which is what makes the one
  // prompt's second origin a site `completeJoin` can register, remember and follow.
  applyRoomEvent({ type: 'page', page: WATCHED_PAGE, from: 'welcome' })
  assert.deepEqual(await handleTabRequest({ type: 'roomPage', tabId: 7 }, rig.deps, rig.room), {
    ok: true,
    page: { url: WATCHED_PAGE, title: null },
  })
  assert.deepEqual(pendingFilmOf(rig.session.data.get(PENDING_FILM_KEY)), { tabId: 7, url: WATCHED_PAGE })
  assert.equal(rig.session.data.has(PENDING_JOIN_KEY), true, 'the read leaves the pending join waiting')

  // A click without a sender and without a tab is answered as "cannot say", never a page.
  assert.deepEqual(await handleTabRequest({ type: 'roomPage' }, rig.deps, rig.room), { ok: false, page: null })
})

test('a room page read that never answers falls back to the invitation\'s origin alone (T272)', async () => {
  const rig = tabRig()
  endRoom(rig.local.store)
  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, rig.deps, rig.room)

  // A room that says nothing at all: the read waits its deadline and gives up.
  const started = Date.now()
  assert.deepEqual(await handleTabRequest({ type: 'roomPage', tabId: 7 }, rig.deps, rig.room), {
    ok: true,
    page: null,
  })
  assert.equal(
    Date.now() - started >= ROOM_PAGE_READ_MS - 100,
    true,
    'the read waited its short deadline rather than answering at once',
  )
  assert.equal(rig.session.data.has(PENDING_FILM_KEY), false, 'a page nobody found is not written beside the join')

  // The press therefore asks for the invitation's origin alone, and the join is D2's
  // first draft: one registration, one remembered grant, and Leave gives that one back.
  rig.sites.request({ origins: [SITE] })
  assert.equal((await completeJoin(rig.deps, [SITE])).ok, true)
  assert.deepEqual(rig.scripting.registered.map((one) => one.matches), [[SITE]])
  assert.deepEqual(grantedOf(rig.session.data.get(GRANTS_KEY)), [SITE])
  assert.deepEqual(await handleTabRequest({ type: 'leave', tabId: 7 }, rig.deps, rig.room), {
    ok: true,
    joined: false,
  })
  assert.deepEqual(rig.sites.removed, [SITE])
  assert.equal(rig.sites.granted.size, 0)
})

test('a join with a film page registers both matches, and Leave releases both (T272)', async () => {
  const rig = tabRig()
  endRoom(rig.local.store)
  // The card's Join: the browser holds neither origin, so the join waits for a prompt.
  assert.deepEqual(
    await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, rig.deps, rig.room),
    { ok: true },
  )
  // The room's page, found by the card's short read and written beside the join.
  applyRoomEvent({ type: 'page', page: WATCHED_PAGE, from: 'welcome' })
  await handleTabRequest({ type: 'roomPage', tabId: 7 }, rig.deps, rig.room)

  // The browser asks once and the person answers once: both origins arrive together.
  rig.sites.request({ origins: [SITE, WATCHED_SITE] })
  const done = await completeJoin(rig.deps, [SITE, WATCHED_SITE])
  assert.equal(done.ok, true)
  assert.deepEqual(rig.scripting.registered.map((one) => one.matches), [[SITE, WATCHED_SITE]], 'one registration, both matches')
  assert.deepEqual(grantedOf(rig.session.data.get(GRANTS_KEY)), [SITE, WATCHED_SITE], 'and both are remembered for Leave')
  assert.equal(rig.session.data.has(PENDING_FILM_KEY), false, 'the film record is spent by the join that used it')
  assert.equal(rig.session.data.has(PENDING_JOIN_KEY), false)
  assert.deepEqual(joinedTabOf(rig.session.data.get(JOINED_TAB_KEY)), { tabId: 7, sitePattern: SITE })

  // Leave gives both back: the list, not the record's one pattern, is what it reads.
  assert.deepEqual(await handleTabRequest({ type: 'leave', tabId: 7 }, rig.deps, rig.room), {
    ok: true,
    joined: false,
  })
  assert.deepEqual([...rig.sites.removed].sort(), [SITE, WATCHED_SITE].sort(), 'both origins are dropped')
  assert.equal(rig.sites.granted.size, 0, 'no grant the one prompt took survives')
  assert.equal(rig.session.data.has(GRANTS_KEY), false)
  assert.equal(rig.session.data.has(PENDING_FILM_KEY), false, 'and the film record goes with the room')
})

/* -------------------------------------------------------------------------- *
 * T274 / T275 / D2: the one press's two origins may arrive in more than one
 * `permissions.onAdded` event, an origin already held sends no event at all, and
 * a join may finish while its tab is still navigating. None of them means the
 * panel is gone, and the join stands on the invitation's origin (T275).
 * -------------------------------------------------------------------------- */

/** The card, as the joined tab's card is: the room is the tab's, and the panel is the question. */
function joinedCardState(): ReturnType<typeof initialCard> {
  return { ...initialCard(), face: 'joined', code: CODE, joinedTab: true, tabId: 7 }
}

test('the prompt\'s two origins may land in either order, and the invitation\'s origin joins at once (T275)', async () => {
  for (const order of [
    [SITE, WATCHED_SITE],
    [WATCHED_SITE, SITE],
  ] as const) {
    const rig = tabRig()
    endRoom(rig.local.store)
    // The card's Join: the browser holds neither origin, so the join waits for
    // the browser's one prompt.
    await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, rig.deps, rig.room)
    // The room's page, written beside the pending join by the card's short read.
    applyRoomEvent({ type: 'page', page: WATCHED_PAGE, from: 'welcome' })
    await handleTabRequest({ type: 'roomPage', tabId: 7 }, rig.deps, rig.room)
    applyRoomEvent({ type: 'seated', selfId: 'm1', code: CODE, members: [], chat: [], playback: null })
    // The browser grants exactly the origin its event reports - a placeholder for
    // whichever of the two arrives first.
    rig.sites.granted.add(order[0])
    const first = await grantArrived(rig.deps, [order[0]])
    if (order[0] === SITE) {
      // The invitation's origin is the join's own site: it stands at once, with
      // both patterns registered and one injection into the document already there.
      assert.equal(first.ok, true, 'the invitation\'s origin is the join')
      assert.deepEqual(joinedTabOf(rig.session.data.get(JOINED_TAB_KEY)), { tabId: 7, sitePattern: SITE })
      assert.deepEqual(rig.scripting.registered.map((one) => one.matches), [[SITE, WATCHED_SITE]])
      assert.deepEqual(rig.scripting.injected, [
        { target: { tabId: 7, allFrames: true }, files: ['content.js'] },
      ])
      assert.deepEqual(grantedOf(rig.session.data.get(GRANTS_KEY)), [SITE], 'only what has arrived is remembered yet')

      // The film site's event may land after the join is done: the site is
      // remembered for Leave then, and the join is not finished a second time.
      rig.sites.granted.add(WATCHED_SITE)
      const late = await grantArrived(rig.deps, [WATCHED_SITE])
      assert.equal(late.ok, false, 'the join is already complete')
      assert.deepEqual([...grantedOf(rig.session.data.get(GRANTS_KEY))].sort(), [SITE, WATCHED_SITE].sort())
    } else {
      // The film site's grant is not the join's own: the join waits for the
      // invitation's origin, and what arrived is remembered so a Leave can release it.
      assert.equal(first.ok, false)
      assert.equal(rig.session.data.has(JOINED_TAB_KEY), false, 'no joined tab before the invitation\'s origin')
      assert.equal(rig.scripting.registered.length, 0, 'and no site is switched on yet')
      assert.equal(rig.scripting.injected.length, 0)
      assert.deepEqual(grantedOf(rig.session.data.get(GRANTS_KEY)), [WATCHED_SITE], 'the arrived origin is remembered')

      // The invitation's origin lands: one join, one registration, one injection.
      rig.sites.granted.add(SITE)
      const second = await grantArrived(rig.deps, [SITE])
      assert.equal(second.ok, true)
      assert.deepEqual(joinedTabOf(rig.session.data.get(JOINED_TAB_KEY)), { tabId: 7, sitePattern: SITE })
      assert.deepEqual(rig.scripting.registered.map((one) => one.matches), [[SITE, WATCHED_SITE]])
      assert.deepEqual(rig.scripting.injected, [
        { target: { tabId: 7, allFrames: true }, files: ['content.js'] },
      ])
      assert.deepEqual([...grantedOf(rig.session.data.get(GRANTS_KEY))].sort(), [SITE, WATCHED_SITE].sort())
    }
    assert.equal(rig.session.data.has(PENDING_JOIN_KEY), false)
    assert.equal(rig.session.data.has(PENDING_GRANTS_KEY), false, 'the half-arrived grants are spent')
    assert.equal(roomView().sentence, null, 'no "would not take the panel": the panel was injected')

    // The card's own final state, from the view the background published: joined,
    // this tab is the room's, and no sentence saying otherwise.
    const card = cardFromView(joinedCardState(), roomView())
    assert.equal(card.face, 'joined')
    assert.equal(card.joinedTab, true)
    assert.equal(card.sentence, null)

    // Leave gives back every origin the press took, whichever event brought it.
    assert.deepEqual(await handleTabRequest({ type: 'leave', tabId: 7 }, rig.deps, rig.room), {
      ok: true,
      joined: false,
    })
    assert.deepEqual([...rig.sites.removed].sort(), [SITE, WATCHED_SITE].sort(), 'both origins are dropped')
    assert.equal(rig.sites.granted.size, 0)
    assert.equal(rig.session.data.has(GRANTS_KEY), false)
  }
})

test('a press reporting one origin of two, the other already held, joins and Leave releases both (T275)', async () => {
  const rig = tabRig()
  endRoom(rig.local.store)
  // The browser holds the film site before the press: it reports no event for
  // that origin, and the one prompt reports the invitation's origin alone.
  rig.sites.granted.add(WATCHED_SITE)
  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, rig.deps, rig.room)
  applyRoomEvent({ type: 'page', page: WATCHED_PAGE, from: 'welcome' })
  await handleTabRequest({ type: 'roomPage', tabId: 7 }, rig.deps, rig.room)
  applyRoomEvent({ type: 'seated', selfId: 'm1', code: CODE, members: [], chat: [], playback: null })
  rig.sites.granted.add(SITE)

  const done = await grantArrived(rig.deps, [SITE])
  assert.equal(done.ok, true, 'the invitation\'s origin is the join')
  assert.equal(done.sentence, undefined, 'and the panel path is intact')
  assert.deepEqual(joinedTabOf(rig.session.data.get(JOINED_TAB_KEY)), { tabId: 7, sitePattern: SITE })
  assert.deepEqual(rig.scripting.registered.map((one) => one.matches), [[SITE, WATCHED_SITE]], 'both patterns are registered')
  assert.deepEqual(rig.scripting.injected, [
    { target: { tabId: 7, allFrames: true }, files: ['content.js'] },
  ])
  assert.deepEqual([...grantedOf(rig.session.data.get(GRANTS_KEY))].sort(), [SITE, WATCHED_SITE].sort(), 'the held origin is remembered too')
  assert.equal(rig.session.data.has(PENDING_JOIN_KEY), false)
  assert.equal(rig.session.data.has(PENDING_GRANTS_KEY), false, 'no half-arrived origin is left behind')

  // The card's own final state: joined, this tab holds the room, no sentence
  // saying the tab would not take the panel.
  const card = cardFromView(joinedCardState(), roomView())
  assert.equal(card.face, 'joined')
  assert.equal(card.joinedTab, true)
  assert.equal(card.sentence, null)

  assert.deepEqual(await handleTabRequest({ type: 'leave', tabId: 7 }, rig.deps, rig.room), {
    ok: true,
    joined: false,
  })
  assert.deepEqual([...rig.sites.removed].sort(), [SITE, WATCHED_SITE].sort(), 'Leave releases both origins')
  assert.equal(rig.sites.granted.size, 0)
  assert.equal(rig.session.data.has(GRANTS_KEY), false)
})

test('a Leave before the join completes releases the origin that has already arrived (T275)', async () => {
  const rig = tabRig()
  endRoom(rig.local.store)
  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, rig.deps, rig.room)
  applyRoomEvent({ type: 'page', page: WATCHED_PAGE, from: 'welcome' })
  await handleTabRequest({ type: 'roomPage', tabId: 7 }, rig.deps, rig.room)

  // The film site's origin is the only one the browser has given so far, so the
  // join is still waiting for the invitation's origin.
  rig.sites.granted.add(WATCHED_SITE)
  const half = await grantArrived(rig.deps, [WATCHED_SITE])
  assert.equal(half.ok, false)
  assert.equal(rig.session.data.has(JOINED_TAB_KEY), false)
  assert.deepEqual(grantedOf(rig.session.data.get(GRANTS_KEY)), [WATCHED_SITE], 'the arrived origin is remembered')

  assert.deepEqual(await handleTabRequest({ type: 'leave', tabId: 7 }, rig.deps, rig.room), {
    ok: true,
    joined: false,
  })
  assert.deepEqual(rig.sites.removed, [WATCHED_SITE], 'the half-arrived origin is released')
  assert.equal(rig.sites.granted.size, 0)
  assert.equal(rig.session.data.has(PENDING_JOIN_KEY), false)
  assert.equal(rig.session.data.has(PENDING_GRANTS_KEY), false)
  assert.equal(rig.session.data.has(GRANTS_KEY), false)
})

test('a join whose tab is still navigating says nothing, and the panel arrives with the page (T274)', async () => {
  const rig = tabRig()
  endRoom(rig.local.store)
  // The tab is not on the room's page yet: it is loading it (or is about to be
  // sent there). The one injection has no document of its own to land in.
  const tabs = new RecordingTabs({ 7: WATCHED_PAGE }, {}, { 7: 'loading' })
  rig.scripting.refuseInjection = true
  await handleTabRequest({ type: 'join', target: targetFor(), name: 'Ana', tabId: 7 }, rig.deps, rig.room)
  applyRoomEvent({ type: 'page', page: WATCHED_PAGE, from: 'welcome' })
  await handleTabRequest({ type: 'roomPage', tabId: 7 }, rig.deps, rig.room)
  applyRoomEvent({ type: 'seated', selfId: 'm1', code: CODE, members: [], chat: [], playback: null })
  rig.sites.request({ origins: [SITE, WATCHED_SITE] })

  // The prompt's two origins land while the tab is still loading the room's page.
  const done = await grantArrived(rig.deps, [SITE, WATCHED_SITE], tabs)
  assert.equal(done.ok, true)
  assert.equal(done.sentence, undefined, 'the join does not claim the panel is missing while the tab loads')
  assert.equal(rig.scripting.injected.length, 0)
  assert.equal(roomView().sentence, null, 'and the card is told nothing it cannot back')
  const said = cardFromView(joinedCardState(), roomView())
  assert.equal(said.face, 'joined')
  assert.equal(said.sentence, null)
  assert.deepEqual(rig.scripting.registered.map((one) => one.matches), [[SITE, WATCHED_SITE]])

  // The navigation lands, and the document takes the panel: the re-check the
  // tabs.onUpdated `complete` listener makes injects into the document now on
  // the tab.
  tabs.statuses[7] = 'complete'
  rig.scripting.refuseInjection = false
  assert.equal(await repairPanel(rig.deps, 7, tabs), true)
  assert.deepEqual(rig.scripting.injected, [
    { target: { tabId: 7, allFrames: true }, files: ['content.js'] },
  ])
  assert.equal(roomView().sentence, null, 'the panel is there, and the card was never told otherwise')
  const now = cardFromView(said, roomView())
  assert.equal(now.face, 'joined')
  assert.equal(now.joinedTab, true)
  assert.equal(now.sentence, null)
})

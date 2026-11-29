/**
 * Tickets 226 and 233: the add-on is a fourth client of §6.5's gate.
 *
 * `extension/src/room.ts` owns the add-on's socket (D3) and has no player, so the
 * unconditional `readyAck` it used to send was a claim about a film it could not
 * read. T233 moved the answer to where the film is: a `ready` frame becomes a
 * `gate` event, the background asks every page (`bridge.ts`' GateAnswer), and the
 * one frame holding the elected element answers when its own `readyState` can
 * play the seek. The room client turns that answer into exactly one `readyAck`
 * per gate.
 *
 * The socket and the timers are injected, as in `addon-room.test.ts`; the page's
 * own seek to the gate's target follows from the `state` that precedes the
 * `ready` frame, so what is left to test is the answer - which is what the four
 * cases below are: not ready, reaching ready, a second gate, and no player.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { RoomClient, type AddonStore, type RoomEvent, type SocketLike, type Timers } from '../../extension/src/room.ts'
import { GateAnswer } from '../../extension/src/bridge.ts'
import { readJoinLink, type JoinTarget } from '../../src/ui/join.ts'
import { GATE_DEADLINE_MS } from '../../src/shared/timing.ts'

const LINK = 'http://10.0.0.9:8123/join?c=ABC234'
const CODE = 'ABC234'

function target(): JoinTarget {
  const reading = readJoinLink(LINK)
  assert.equal(reading.kind, 'target')
  return reading.kind === 'target' ? reading.target : ({} as JoinTarget)
}

/** The browser's `WebSocket`, as the client uses it: the wire kept as data. */
class FakeSocket implements SocketLike {
  readonly sent: Array<Record<string, unknown>> = []
  onopen: SocketLike['onopen'] = null
  onmessage: SocketLike['onmessage'] = null
  onclose: SocketLike['onclose'] = null
  onerror: SocketLike['onerror'] = null

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
  }

  close(): void {}

  open(): void {
    this.onopen?.({})
  }

  deliver(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }

  frames(type: string): Array<Record<string, unknown>> {
    return this.sent.filter((frame) => frame.type === type)
  }
}

interface Rig {
  client: RoomClient
  socket: FakeSocket
  events: RoomEvent[]
}

/** One seated add-on client with its socket and events visible to the test. */
async function rig(): Promise<Rig> {
  const events: RoomEvent[] = []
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
  // §6.1's beats and §10.2's retry are held still: this test is frames, not time.
  const timers: Timers = { every: (): unknown => null, after: (): unknown => null, cancel: (): void => {} }
  const socket = new FakeSocket()
  const client = new RoomClient({
    target: target(),
    name: 'Ana',
    store,
    onEvent: (event: RoomEvent): void => {
      events.push(event)
    },
    open: (): SocketLike => socket,
    timers,
  })
  await client.start()
  await new Promise((resolve) => setTimeout(resolve, 0))
  socket.open()
  return { client, socket, events }
}

function welcome(): Record<string, unknown> {
  return {
    type: 'welcome',
    selfId: 'm1',
    room: { code: CODE, playback: { playing: true, position: 12, updatedAt: 1, rate: 1 } },
    members: [{ id: 'm1' }, { id: 'owner' }],
    chatTail: [],
    epoch: 1,
    proof: 'p1',
  }
}

function readyFrame(): Record<string, unknown> {
  return {
    type: 'ready',
    ready: [],
    waiting: ['m1', 'owner'],
    deadline: Date.now() + GATE_DEADLINE_MS,
  }
}

/**
 * The background's own half for one gate: the event `room.ts` raised becomes the
 * page's question (`gate.asked()`), and the page's answer comes back as the ack.
 * That is exactly `applyRoomEvent`'s `gate` case and `handleRequest`'s
 * `gateReady` case in `background.ts`, with the port stood in for by this call.
 */
function askPage(events: RoomEvent[], gate: GateAnswer): void {
  assert.ok(
    events.some((event) => event.type === 'gate'),
    'the gate reached the page',
  )
  gate.asked()
}

/**
 * One beat of the page-to-room path: the player's reading goes to the gate, and
 * only an answer becomes the background's `gateReady`, which is the one thing
 * that makes `room.ts` send `readyAck`. True when this beat acked the room.
 */
function beat(client: RoomClient, gate: GateAnswer, readyState: number | null): boolean {
  if (!gate.answer(readyState)) return false
  return client.ackReady()
}

test('a `ready` frame opens a gate and sends no `readyAck` of its own (T233)', async () => {
  const { socket, events } = await rig()
  socket.deliver(welcome())
  assert.equal(events.length, 1, 'the welcome is the one event so far')

  socket.deliver(readyFrame())

  assert.deepEqual(events.map((event) => event.type), ['seated', 'gate'], 'the gate is an event, not an answer')
  assert.deepEqual(socket.frames('readyAck'), [], 'the socket has no player, so it claims nothing')
  assert.deepEqual(
    socket.sent.filter((frame) => frame.type !== 'hello' && frame.type !== 'ping'),
    [],
    'the switch says nothing else on the wire',
  )
})

test('not ready, no ack (§6.5 step 3: the player says when)', async () => {
  const { client, socket, events } = await rig()
  socket.deliver(welcome())
  socket.deliver(readyFrame())
  const gate = new GateAnswer()
  askPage(events, gate)

  for (const reading of [0, 1, 2]) {
    assert.equal(beat(client, gate, reading), false, `readyState ${reading} cannot play the seek`)
  }

  assert.deepEqual(socket.frames('readyAck'), [])
})

test('reaching ready, exactly one ack (§6.5 step 3)', async () => {
  const { client, socket, events } = await rig()
  socket.deliver(welcome())
  socket.deliver(readyFrame())
  const gate = new GateAnswer()
  askPage(events, gate)

  assert.equal(beat(client, gate, 2), false, 'still loading: the poll says nothing')
  assert.equal(beat(client, gate, 3), true, 'readyState 3 is what GATE_READY_STATE asks for')

  const acks = socket.frames('readyAck')
  assert.equal(acks.length, 1, 'exactly one ack')
  assert.deepEqual(acks[0], { type: 'readyAck' }, '§5: the frame is empty - the socket says who')

  // The page keeps polling while the film loads; the same gate is not answered twice.
  assert.equal(beat(client, gate, 4), false, 'the gate is already answered')
  assert.equal(socket.frames('readyAck').length, 1, 'still one ack')
})

test('a second `ready` frame gets exactly one more ack (T233: a new gate re-arms it)', async () => {
  const { client, socket, events } = await rig()
  socket.deliver(welcome())
  socket.deliver(readyFrame())
  const gate = new GateAnswer()
  askPage(events, gate)
  assert.equal(beat(client, gate, 3), true)
  assert.equal(socket.frames('readyAck').length, 1)

  // §6.5's next seek: the room asks again, and the page may answer this one.
  socket.deliver(readyFrame())
  assert.deepEqual(events.map((event) => event.type), ['seated', 'gate', 'gate'])
  askPage(events, gate)

  assert.equal(beat(client, gate, 3), true, 'the second gate is answerable too')
  assert.equal(socket.frames('readyAck').length, 2, 'exactly one more, not two')

  assert.equal(beat(client, gate, 4), false, 'and still one per gate')
  assert.equal(socket.frames('readyAck').length, 2)

  // §6.5's release: the room moved the playhead, so that gate is over - and the
  // next one is a new gate, not a number this window has already answered.
  socket.deliver({
    type: 'state',
    playback: { playing: true, position: 30, updatedAt: 2, rate: 1 },
    revision: 2,
  })
  assert.equal(client.ackReady(), false, 'a released gate takes no answer')
  socket.deliver(readyFrame())
  askPage(events, gate)
  assert.equal(beat(client, gate, 3), true, 'a gate opened after the release is answerable')
  assert.equal(socket.frames('readyAck').length, 3)
})

test('no player, no ack at all (T233: the 8 s deadline releases the room, §6.5)', async () => {
  const { client, socket, events } = await rig()
  socket.deliver(welcome())
  socket.deliver(readyFrame())
  const gate = new GateAnswer()
  askPage(events, gate)

  // A page with no elected element, or one it cannot read, has no readyState:
  // every beat of the 8 s deadline says nothing rather than guessing "ready".
  for (let tick = 0; tick < 8; tick += 1) {
    assert.equal(beat(client, gate, null), false, 'no player to read')
  }

  assert.deepEqual(socket.frames('readyAck'), [], 'the room waited its deadline, as it would with no add-on')
})

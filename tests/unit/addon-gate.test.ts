/**
 * Ticket 226: the add-on is a fourth client of §6.5's gate.
 *
 * `extension/src/room.ts` owns the add-on's socket (D3), so the one thing worth
 * proving without a browser is its **frame switch's** answer: a `ready` frame
 * becomes exactly one `readyAck` on the wire and nothing else — no event for the
 * background to draw, no report, no chat. A room whose only guest is an add-on
 * member must not spend the whole 8 s deadline on every seek, which is what the
 * switch's `default` case would do to it.
 *
 * The socket and the timers are injected, as in `addon-room.test.ts`; the page's
 * own seek to the gate's target follows from the `state` that precedes the
 * `ready` frame, so what is left to test is the answer.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { RoomClient, type AddonStore, type RoomEvent, type SocketLike, type Timers } from '../../extension/src/room.ts'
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

test('the add-on answers `ready` with one `readyAck` (§6.5 step 3)', async () => {
  const { socket, events } = await rig()
  socket.deliver(welcome())
  assert.equal(events.length, 1, 'the welcome is the one event so far')

  socket.deliver({
    type: 'ready',
    ready: [],
    waiting: ['m1', 'owner'],
    deadline: Date.now() + GATE_DEADLINE_MS,
  })

  const acks = socket.frames('readyAck')
  assert.equal(acks.length, 1, 'exactly one ack')
  assert.deepEqual(acks[0], { type: 'readyAck' }, '§5: the frame is empty — the socket says who')
  assert.equal(events.length, 1, 'a gate is the room machinery, not an event to draw')
  assert.deepEqual(
    socket.sent.filter((frame) => frame.type !== 'readyAck' && frame.type !== 'hello' && frame.type !== 'ping'),
    [],
    'the switch answers the gate and says nothing else',
  )
})

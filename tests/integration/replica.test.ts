/**
 * T02 / ADR-061: the app holds the room.
 *
 * Two apps in one room over real loopback sockets: the **authority** (the app
 * that holds the room, `startHarness`) and a second app - a **node** - whose
 * window reaches the room one hop away (T01's relay). The node reads the frames
 * it relays into its replica, so the room it holds is the authority's own room
 * and not a second opinion; this case measures that, then starts a room from
 * the replica and reads the `welcome` it gives a re-dialling seat.
 *
 * Nothing here chooses a successor or moves authority: a restored room may only
 * be started by a test at this point (T03 brings the successor, T04 the mesh).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket } from 'ws'

import { createRoom, type RoomState } from '../../src/server/room.ts'
import { createReplica, replicateRoom, roomFromReplica, type RoomReplica } from '../../src/server/replica.ts'
import { attachRoomSocket } from '../../src/server/socket.ts'
import type {
  ClientFrame,
  RoomStateFrame,
  ServerFrame,
  WelcomeFrame,
} from '../../src/shared/protocol.ts'
import { CODE, startHarness, waitFor } from './harness.ts'

/** The room's page: a website room is what the replica carries here (§14: file mode ends with its owner). */
const PAGE = 'https://example.com/watch?v=m4t02'

/** One app: its own sidecar, its own room, and the replica it holds as a node. */
interface App {
  port: number
  room: RoomState
  replica: RoomReplica
  close(): Promise<void>
}

async function serve(room: RoomState, replica: RoomReplica): Promise<App> {
  const server = createServer()
  const wss = attachRoomSocket(server, room, { replica })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const { port } = server.address() as AddressInfo
  return {
    port,
    room,
    replica,
    close: async () => {
      for (const socket of wss.clients) socket.terminate()
      await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())))
    },
  }
}

/** One page: its socket, and every frame a room sent it. */
interface Page {
  frames: ServerFrame[]
  send(frame: ClientFrame | Record<string, unknown>): void
  next(match: (frame: ServerFrame) => boolean, timeoutMs?: number): Promise<ServerFrame>
  close(): Promise<void>
}

async function openPage(port: number, query = ''): Promise<Page> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/${query}`)
  const frames: ServerFrame[] = []
  let offered = 0
  socket.on('message', (data: unknown) => {
    frames.push(JSON.parse(String(data)) as ServerFrame)
  })
  socket.on('error', () => {
    // A dropped link is the case's business, not a crash.
  })
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', reject)
  })
  return {
    frames,
    send: (frame) => socket.send(JSON.stringify(frame)),
    next: async (match, timeoutMs = 3000) =>
      waitFor(
        () => {
          const at = frames.findIndex((frame, index) => index >= offered && match(frame))
          if (at === -1) return null
          offered = at + 1
          return frames[at] as ServerFrame
        },
        timeoutMs,
        'frame',
      ),
    close: async () => {
      socket.close()
      await closed
    },
  }
}

/** Sends `hello` (with the seat it claims, if it has one) and waits for the answer. */
async function hello(
  page: Page,
  code: string,
  name: string,
  seat?: { id: string; proof: string },
): Promise<WelcomeFrame | ServerFrame> {
  page.send({
    type: 'hello',
    code,
    name,
    ...(seat === undefined ? {} : { id: seat.id, proof: seat.proof }),
  })
  return page.next((frame) => frame.type === 'welcome' || frame.type === 'error')
}

test('T02: the node holds the room, and a room started from it welcomes a seat', async () => {
  const harness = await startHarness({ clients: 1, names: ['sam'] })
  // The second app: its own room nobody is in, and the replica it keeps.
  const node = await serve(createRoom('NODE001'), createReplica())
  let restoredApp: App | null = null
  try {
    assert.equal(node.room.members.size === 0, true, 'the node starts with a room of its own')

    // The window behind the node: its socket is the node, the room rides the query.
    const page = await openPage(node.port, `?node=127.0.0.1:${harness.port}`)
    const welcomed = await hello(page, CODE, 'guest')
    assert.equal(welcomed.type, 'welcome')
    if (welcomed.type !== 'welcome') return
    const guest = { id: welcomed.selfId, proof: welcomed.proof ?? '' }
    assert.equal(guest.proof.length, 64, 'the room issued this seat its own proof')

    // 1. A chat. It rides a `chat` frame, not a `roomState`, so this is the
    //    replica's own fold rather than a fresh snapshot.
    page.send({ type: 'chat', text: 'from the node window' })
    await waitFor(
      () => node.replica.latest()?.chatTail.some((message) => message.text === 'from the node window') === true,
      3000,
      'the replica to hear the chat',
    )

    // 2. A page change. §5's `setPage` is staged and the authority commits it
    //    five seconds later, so this is the change that proves a node hears a
    //    page that did not exist when it joined (ADR-032).
    harness.owner.send({ type: 'setPage', page: PAGE, epoch: harness.room.authority.epoch })
    await waitFor(() => harness.room.page === PAGE, 15_000, 'the page commit')
    await waitFor(() => node.replica.latest()?.room.page === PAGE, 3000, 'the replica to hear the page')

    // 3. A play: it travels as `state`, which the replica folds into `playback`.
    harness.owner.send({ type: 'play', position: 12 })
    await waitFor(() => {
      const held = node.replica.latest()
      return held !== null && held.room.playback.playing && held.room.playback.position === 12
    }, 3000, 'the replica to hear the play')

    // 4. A rename: a roster change, and a `roomState` broadcast with it.
    page.send({ type: 'rename', name: 'Ada' })
    await waitFor(
      () => node.replica.latest()?.seats.some((seat) => seat.id === guest.id && seat.name === 'Ada') === true,
      3000,
      'the replica to hear the rename',
    )

    // The non-authority node holds the authority's room, field for field. The
    // authority's side is read from the room itself, so a replica that quietly
    // invented a seat or a position could not pass by mirroring its own mistake.
    const authority = JSON.parse(JSON.stringify(replicateRoom(harness.room))) as RoomStateFrame
    assert.deepEqual(node.replica.latest(), authority)
    assert.equal(node.room.members.size, 0, 'and the node is still a relay, never a seat')
    assert.equal(
      authority.seats.some((seat) => seat.controllers),
      true,
      'the room\'s grant is in the replica',
    )
    // ADR-061: no proof value is anywhere in what crossed the wire.
    assert.equal(JSON.stringify(authority).includes(guest.proof), false)

    // A room this app serves, started from the replica: it is the room, not a
    // room that merely knows its code.
    restoredApp = await serve(roomFromReplica(node.replica.latest() as RoomStateFrame), createReplica())
    const back = await openPage(restoredApp.port)
    const again = await hello(back, CODE, 'Ada', guest)
    assert.equal(again.type, 'welcome')
    if (again.type !== 'welcome') return
    assert.equal(again.selfId, guest.id, 'the seat that re-dialled is the seat it was')
    assert.equal(again.room.page, PAGE, 'with the room\'s page')
    assert.equal(again.room.playback.playing, true, 'and the playhead it was holding')
    assert.equal(again.room.playback.position, 12)
    assert.deepEqual(again.chatTail, authority.chatTail, 'and the room\'s chat tail')
    assert.equal(
      again.chatTail.some((message) => message.text === 'from the node window'),
      true,
      'the line the replica folded is in it',
    )
    assert.equal(again.proof, guest.proof, 'a room that never held the proof echoes the member its own')
    assert.equal(
      again.room.controllers.includes(guest.id),
      false,
      'and the guest still holds no control',
    )

    await back.close()
    await page.close()
  } finally {
    if (restoredApp !== null) await restoredApp.close()
    await node.close()
    await harness.close()
  }
})

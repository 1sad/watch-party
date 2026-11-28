/**
 * T05 / `spec.md` §14 row 4, ADR-024, ADR-061: a file room's two ends.
 *
 * The milestone's rule is that a room outlives its owner - except in file mode,
 * where the owner's app holds the only copy of the bytes. So the rule names the
 * **owner**, not whoever holds authority: a file room whose owner's app dies
 * ends, and one whose *guest* holds authority moves as any room does, with the
 * owner still serving the film.
 *
 * Both cases are built over real loopback sockets, and both are read the way a
 * window reads them: the frames it receives, and whether its own socket (its
 * player) was ever closed.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket, type WebSocketServer } from 'ws'

import { createRoom, type RoomMedia, type RoomState } from '../../src/server/room.ts'
import { createReplica, restoreRoomInto, type RoomReplica } from '../../src/server/replica.ts'
import {
  attachRoomSocket,
  RESTORED_WITHOUT_FILE_SENTENCE,
} from '../../src/server/socket.ts'
import type { ClientFrame, RoomStateFrame, ServerFrame } from '../../src/shared/protocol.ts'
import { settle, waitFor } from './harness.ts'

const CODE = 'T05F01'
/** The room's own view of the pick: the wire's media plus where the bytes are. */
const FILE: RoomMedia = {
  kind: 'file',
  id: 'film-1',
  title: 'film.mp4',
  duration: 60,
  contentType: 'video/mp4',
  path: 'C:\\films\\film.mp4',
}

/** One app: its own sidecar, its room, the replica it holds, and its own log. */
interface App {
  port: number
  room: RoomState
  replica: RoomReplica
  log: string[]
  /** The process dying: every socket torn down, the listener closed, no goodbye. */
  kill(): Promise<void>
}

async function startApp(code: string): Promise<App> {
  const room = createRoom(code)
  const log: string[] = []
  const server = createServer()
  let address: string | null = null
  const replica = createReplica()
  const wss: WebSocketServer = attachRoomSocket(server, room, {
    replica,
    address: () => address,
    log: (line) => log.push(line),
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const { port } = server.address() as AddressInfo
  address = `127.0.0.1:${port}`
  return {
    port,
    room,
    replica,
    log,
    kill: async () => {
      // A killed process, not a leaving one: no `roomOver` reaches a survivor.
      for (const socket of wss.clients) socket.terminate()
      await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())))
    },
  }
}

/** One window: its socket, every frame the room sent it, and whether it closed. */
interface Page {
  frames: ServerFrame[]
  closed: boolean
  send(frame: ClientFrame | Record<string, unknown>): void
  next(match: (frame: ServerFrame) => boolean, timeoutMs?: number): Promise<ServerFrame>
  close(): Promise<void>
}

async function openPage(port: number, id: string, query = ''): Promise<Page> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/${query}`)
  const frames: ServerFrame[] = []
  let offered = 0
  const page: Page = {
    frames,
    closed: false,
    send: (frame) => socket.send(JSON.stringify(frame)),
    next: async (match, timeoutMs = 5000) =>
      waitFor(
        () => {
          const at = frames.findIndex((frame, index) => index >= offered && match(frame))
          if (at === -1) return null
          offered = at + 1
          return frames[at] as ServerFrame
        },
        timeoutMs,
        `${id}'s frame`,
      ),
    close: async () => {
      if (page.closed) return
      socket.close()
      await new Promise<void>((resolve) => socket.once('close', () => resolve()))
    },
  }
  socket.on('message', (data: unknown) => {
    frames.push(JSON.parse(String(data)) as ServerFrame)
  })
  socket.on('error', () => {
    // A dropped link is the case's business, not a crash.
  })
  socket.on('close', () => {
    page.closed = true
  })
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', reject)
  })
  return page
}

/** Sends `hello` and waits for the room's answer, taking a refusal as one. */
async function hello(page: Page, code: string, name: string): Promise<ServerFrame> {
  page.send({ type: 'hello', code, name })
  return page.next((frame) => frame.type === 'welcome' || frame.type === 'error')
}

/** The id a `welcome` seated this window under; fails the case if it was an `error`. */
function selfIdOf(answer: ServerFrame): string {
  assert.equal(answer.type, 'welcome', 'the room must seat this window')
  return answer.type === 'welcome' ? answer.selfId : ''
}

test('T05: a file room ends, with one line and no re-dial, when the owner\'s app dies', async () => {
  const owner = await startApp(CODE)
  const guest = await startApp('T05G01')
  try {
    // The owner's own window, joined from this machine's loopback - the seat the
    // room marks as its owner (`room.ts`'s `isLocal`).
    const sam = await openPage(owner.port, 'sam')
    const samId = selfIdOf(await hello(sam, CODE, 'sam'))
    // File mode, per §4.2: `media` set and `page` clear.
    owner.room.media = FILE
    sam.send({ type: 'play', position: 12 })
    await waitFor(() => owner.room.playback.playing === true, 3000, 'the owner to press play')

    // A guest app whose window reaches the room one hop away (T01's relay).
    const bob = await openPage(guest.port, 'bob', `?node=127.0.0.1:${owner.port}`)
    assert.equal((await hello(bob, CODE, 'bob')).type, 'welcome')
    // T02: the guest's replica is the room, file and all.
    await waitFor(
      () => guest.replica.latest()?.room.media?.id === FILE.id,
      3000,
      'the replica to hold the room\'s file',
    )
    const held = guest.replica.latest()
    assert.equal(held?.room.owner, samId)
    // A room that has not moved is held by the app that created it, and that
    // app's own seat is the owner - the case the rule reads as the owner's app.
    assert.equal(held?.room.authority.memberId, samId)

    // The owner's app dies with no goodbye (ADR-024's exception: the bytes are
    // here, and they go with it).
    await owner.kill()

    // §14: one plain line - the room's own `roomOver` - which is what sends a
    // window back to its first screen (R39) and stops its ladder.
    const over = await bob.next((frame) => frame.type === 'roomOver')
    assert.equal(over.type === 'roomOver' ? over.reason : null, 'owner_left')
    await waitFor(() => bob.closed, 3000, 'the page socket to close behind the line')

    // No transfer and no second line: the survivor cannot hold a room whose film
    // it cannot serve, so it says the room is over and stops there.
    await settle(600)
    assert.equal(
      guest.log.some((line) => line.startsWith('[node] promoted ')),
      false,
      'the survivor did not take a file room',
    )
    assert.equal(
      guest.log.some((line) => line === '[node] over reason=owner_left'),
      true,
      'the survivor said the room was over, once',
    )
    assert.equal(
      bob.frames.some((frame) => frame.type === 'authorityChanged'),
      false,
      'nothing claims the room moved',
    )
    await sam.close()
  } finally {
    await guest.kill()
    await owner.kill()
  }
})

test('T05: a file room whose guest holds authority transfers when that guest dies, and the film keeps playing', async () => {
  const SAM = 'seat-sam'
  const BOB = 'seat-bob'
  // The owner's app (this window's sam) and the guest app that holds the room.
  const owner = await startApp(CODE)
  const guest = await startApp(CODE)
  try {
    // A file room whose **authority** is the guest app and whose **owner** is the
    // window on the owner's app: the one ordering the rule has to tell apart
    // (ADR-024's exception names the owner, not the host). The guest's room is
    // started from the room's own snapshot, as a promoted room is.
    const state: RoomStateFrame = {
      type: 'roomState',
      room: {
        code: CODE,
        createdAt: Date.now() - 60_000,
        owner: SAM,
        authority: { memberId: BOB, epoch: 2 },
        controllers: [SAM, BOB],
        page: null,
        media: FILE,
        playback: { playing: true, position: 12, updatedAt: Date.now(), rate: 1 },
        revision: 7,
      },
      seats: [
        { id: SAM, name: 'sam', joinedAt: 1, controllers: true, timelineOffset: 0, proofHash: '' },
        { id: BOB, name: 'bob', joinedAt: 2, controllers: true, timelineOffset: 0, proofHash: '' },
      ],
      chatTail: [],
      epoch: 2,
      nodes: [],
    }
    restoreRoomInto(guest.room, state)
    // `restoreRoomInto()` drops the file on purpose (the path lives in the
    // owner's process); this room's owner is the *other* app and is still up, so
    // the film this room is playing is real.
    guest.room.media = FILE

    // The owner's window reaches the guest's room one hop away, and its replica
    // learns the room the guest serves - file, owner and authority.
    const sam = await openPage(owner.port, 'sam', `?node=127.0.0.1:${guest.port}`)
    assert.equal((await hello(sam, CODE, 'sam')).type, 'welcome')
    await waitFor(
      () => owner.replica.latest()?.room.media?.id === FILE.id,
      3000,
      'the owner app\'s replica to hold the room',
    )
    const held = owner.replica.latest()
    assert.equal(held?.room.owner, SAM, 'the owner is the window on the surviving app')
    assert.equal(held?.room.authority.memberId, BOB, 'and the dead app is not it')

    // The guest app dies. The owner's app is the successor - it was here first.
    await guest.kill()

    // §4.4: the room moves, and the page is told in one line without losing its
    // socket - its picture is never remounted (ADR-061).
    const moved = await sam.next((frame) => frame.type === 'authorityChanged', 4000)
    assert.equal(moved.type === 'authorityChanged' ? moved.epoch : null, 3, 'the epoch went up by one')
    assert.equal(sam.closed, false, 'the window kept its socket, so the film kept playing')
    await waitFor(
      () => owner.log.some((line) => line.startsWith('[node] promoted ')),
      2000,
      'the owner\'s app to take the room',
    )
    // The film: the restored room is still playing where the replica left it.
    assert.equal(owner.room.playback.playing, true)
    assert.equal(owner.room.playback.position, 12)
    // And what a restored file room says (T02's note): the bytes stayed behind,
    // so the room says so once, plainly, rather than showing a film no new window
    // can load. The line is the room's own chat (one system message), and it
    // reaches the window that was never remounted.
    assert.equal(
      owner.room.chat.filter((message) => message.text === RESTORED_WITHOUT_FILE_SENTENCE).length,
      1,
      'the restored room said it once',
    )
    // A window that arrives after the move is told, in the snapshot it is seated
    // with, why the room has no film of its own (`welcome.chatTail`).
    const late = await openPage(owner.port, 'late')
    const lateWelcome = await hello(late, CODE, 'late')
    assert.equal(lateWelcome.type, 'welcome')
    assert.equal(
      lateWelcome.type === 'welcome' &&
        lateWelcome.chatTail.some((message) => message.text === RESTORED_WITHOUT_FILE_SENTENCE),
      true,
      'a window that joins afterwards is told the file did not come along',
    )
    assert.equal(owner.room.media, null)
    await sam.close()
  } finally {
    await guest.kill()
    await owner.kill()
  }
})

/**
 * T03 / `spec.md` §4.4, ADR-024, ADR-033, ADR-061: the room survives its host.
 *
 * Three apps in one website room over real loopback sockets: the **authority**
 * (whose own window is the room's owner), and two **nodes** whose windows reach
 * the room one hop away (T01's relay) and whose replicas hold it (T02). Then the
 * authority is destroyed **with no goodbye** and the room must move.
 *
 * "No goodbye" is how a killed process dies: this harness is one process, so the
 * authority is ended by **terminating every socket it holds and closing its
 * listener** - never by closing them (`socket.close()` sends a close frame, and
 * the room's own `roomOver` goes before it), and never by letting the owner's
 * close handler run its goodbye. Every node sees a dead link, which is exactly
 * what a killed sidecar looks like from the outside (`spec.md` §4.4's "a process
 * death is a close, not a silence").
 *
 * The reads are the acceptance criteria: a new authority serves inside 2 s
 * (measured, not claimed), the room it serves is the replica's, both windows are
 * still connected and were never remounted, one line in each names the new host,
 * a chat crosses the moved room both ways, and a frame bearing the old epoch is
 * refused `stale_host`.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket, type WebSocketServer } from 'ws'

import { createRoom, type RoomState } from '../../src/server/room.ts'
import { createReplica, type RoomReplica } from '../../src/server/replica.ts'
import { attachRoomSocket } from '../../src/server/socket.ts'
import type { ClientFrame, ServerFrame } from '../../src/shared/protocol.ts'
import { settle, waitFor } from './harness.ts'

const CODE = 'T03R01'
const PAGE = 'https://example.com/watch?v=m4t03'

/** One app: its own sidecar, its room, the replica it holds, and its own log. */
interface App {
  port: number
  room: RoomState
  replica: RoomReplica
  /** The sidecar's own lines: the relay, the failover and the promotion land here. */
  log: string[]
  /** The process dying: every socket torn down, the listener closed, no goodbye. */
  kill(): Promise<void>
}

async function startApp(code: string): Promise<App> {
  const room = createRoom(code)
  const log: string[] = []
  const server = createServer()
  /** Where other nodes dial this app; set once the port is known, as `main.ts` does. */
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
      // T03: "with no goodbye". Terminate first, so not one frame - the room's
      // `roomOver` included - can reach a survivor, then close the listener.
      for (const socket of wss.clients) socket.terminate()
      await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())))
    },
  }
}

/** One window: its socket, every frame the room sent it, and whether it closed. */
interface Page {
  id: string
  frames: ServerFrame[]
  /** True the moment this socket closed, for "the player was never remounted". */
  closed: boolean
  send(frame: ClientFrame | Record<string, unknown>): void
  /** Waits for the first frame this window has not been handed yet. */
  next(match: (frame: ServerFrame) => boolean, timeoutMs?: number): Promise<ServerFrame>
  close(): Promise<void>
}

async function openPage(port: number, id: string, query = ''): Promise<Page> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/${query}`)
  const frames: ServerFrame[] = []
  /** How far this window's frames have been handed out; `next()` never goes back. */
  let offered = 0
  const page: Page = {
    id,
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
      // A socket the authority's death already closed is closed: waiting for a
      // second `close` event would wait for ever.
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

test('T03: three nodes in one room; the authority is destroyed and the room moves without either window losing its socket', async () => {
  const authority = await startApp(CODE)
  const nodeB = await startApp('NODE0B1')
  const nodeC = await startApp('NODE0C1')
  try {
    // The authority's own window: a plain seat of the room it serves, and its owner.
    const sam = await openPage(authority.port, 'sam')
    const welcomedSam = await hello(sam, CODE, 'sam')
    assert.equal(welcomedSam.type, 'welcome')

    // Two apps whose windows reach the room one hop away. Each node puts its own
    // address on the hello it relays (T03), which is the room's list of nodes.
    const bob = await openPage(nodeB.port, 'bob', `?node=127.0.0.1:${authority.port}`)
    const welcomedBob = await hello(bob, CODE, 'bob')
    assert.equal(welcomedBob.type, 'welcome')
    if (welcomedBob.type !== 'welcome') return
    // A clear join order, because §4.4 rule 1 reads `joinedAt`: bob joined the
    // room second, so bob's node is the successor when the room's host dies.
    await settle(20)
    const cat = await openPage(nodeC.port, 'cat', `?node=127.0.0.1:${authority.port}`)
    const welcomedCat = await hello(cat, CODE, 'cat')
    assert.equal(welcomedCat.type, 'welcome')
    if (welcomedCat.type !== 'welcome') return

    // The room holds where each node answers, and it reached both replicas. T04
    // made the room's own node one of them: sam's window carries the address of
    // the app that serves the room, so a survivor can dial it - and the dead
    // address, not the seat, is what rules it out at the transfer below.
    await waitFor(() => authority.room.nodes.size === 3, 3000, 'the room to learn its three nodes')
    await waitFor(
      () => nodeC.replica.latest()?.nodes?.some((node) => node.memberId === welcomedBob.selfId) === true,
      3000,
      'node C to hold the room\'s node list',
    )

    // A room worth surviving: its page, and a playhead.
    sam.send({ type: 'setPage', page: PAGE, epoch: 0 })
    await waitFor(() => authority.room.page === PAGE, 15_000, 'the page commit')
    sam.send({ type: 'play', position: 12 })
    await waitFor(() => nodeB.replica.latest()?.room.playback.playing === true, 3000, 'the play')

    // The authority dies with no goodbye (see this file's header for how).
    const killedAt = Date.now()
    await authority.kill()

    // §4.4 rule 1: bob is the successor, and it serves the room from its replica.
    await waitFor(
      () => nodeB.log.some((line) => line.startsWith('[node] promoted ')),
      2000,
      'the successor to take the room',
    )
    const servedAfterMs = Date.now() - killedAt
    assert.ok(servedAfterMs < 2000, `a new authority served in ${servedAfterMs} ms`)
    // ... and only one node took it: a second promotion would be two writers.
    await settle(500)
    assert.equal(
      nodeC.log.some((line) => line.startsWith('[node] promoted ')),
      false,
      'the survivor did not promote itself as well',
    )

    // The room bob serves is the replica's room, and control went with it (ADR-033).
    assert.equal(nodeB.room.authority.memberId, welcomedBob.selfId)
    assert.equal(nodeB.room.authority.epoch, 1, 'the epoch went up by one')
    assert.equal(nodeB.room.page, PAGE, 'the room\'s page survived')
    assert.equal(nodeB.room.playback.playing, true, 'and so did its playhead')
    assert.equal(nodeB.room.playback.position, 12)
    assert.equal(
      nodeB.room.controllers.includes(welcomedBob.selfId),
      true,
      'control travels with the authority',
    )

    // Neither window lost its socket: the page was not reloaded or remounted
    // (§4.4, ADR-061 - the node re-dials the successor and re-sends the hello).
    assert.equal(bob.closed, false, 'the new host\'s page kept its socket')
    assert.equal(cat.closed, false, 'the other window kept its socket')

    // One line in each window, and the same one: bob's node has the room.
    const bobLine = await bob.next((frame) => frame.type === 'authorityChanged')
    assert.equal(bobLine.type === 'authorityChanged' ? bobLine.memberId : null, welcomedBob.selfId)
    assert.equal(bobLine.type === 'authorityChanged' ? bobLine.epoch : null, 1)
    const catLine = await cat.next((frame) => frame.type === 'authorityChanged')
    assert.equal(catLine.type === 'authorityChanged' ? catLine.memberId : null, welcomedBob.selfId)

    // A chat from a remaining window reaches the moved room and comes back.
    cat.send({ type: 'chat', text: 'after the kill' })
    const heardByBob = await bob.next(
      (frame) => frame.type === 'chat' && frame.kind === 'user' && frame.text === 'after the kill',
    )
    const backToCat = await cat.next(
      (frame) => frame.type === 'chat' && frame.kind === 'user' && frame.text === 'after the kill',
    )
    assert.equal(heardByBob.type, 'chat')
    assert.equal(backToCat.type, 'chat')

    // §4.4 rule 3: the old epoch is refused, and the room does not move.
    bob.send({ type: 'setPage', page: 'https://example.com/other', epoch: 0 })
    const refused = await bob.next((frame) => frame.type === 'error' || frame.type === 'pageCommitted')
    assert.equal(refused.type, 'error')
    assert.equal(refused.type === 'error' ? refused.code : null, 'stale_host')
    assert.equal(nodeB.room.page, PAGE, 'the refused frame moved nothing')

    await bob.close()
    await cat.close()
    await sam.close()
  } finally {
    await nodeC.kill()
    await nodeB.kill()
    // The authority's listener is already gone when the case reaches here; a
    // second close of a closed server is a no-op, so this is safe either way.
    await authority.kill()
  }
})

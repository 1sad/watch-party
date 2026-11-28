/**
 * T01 / ADR-061: the window talks to its own app, and its app talks to the room.
 *
 * Two sidecars over real sockets on loopback: the **authority** (the app that
 * holds the room, `startHarness`) and a **node** (a second app with a room of
 * its own that nobody is in). The page's socket goes to the node - its own
 * origin - and names the authority on the query, exactly as `App.svelte` does
 * for a window launched with an invitation. Everything the page says reaches
 * the room one hop later, and everything the room says comes back the same way.
 *
 * The node's own room stays empty: that is how these cases tell a relay from a
 * seat, and it is the whole of the topology change T01 lands.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket } from 'ws'

import { createRoom } from '../../src/server/room.ts'
import { attachRoomSocket } from '../../src/server/socket.ts'
import type { ClientFrame, ServerFrame } from '../../src/shared/protocol.ts'
import { CODE, settle, startHarness, waitFor, type Harness } from './harness.ts'

/** A second app: its own sidecar, its own (empty) room. */
interface NodeSidecar {
  port: number
  /** The members of the node's own room - always empty in these cases. */
  members(): number
  /** Everything the node's own sidecar logged (its relay line lands here). */
  log: string[]
  close(): Promise<void>
}

async function startNode(): Promise<NodeSidecar> {
  const room = createRoom('NODE001')
  const server = createServer()
  const log: string[] = []
  const wss = attachRoomSocket(server, room, { log: (line) => log.push(line) })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const { port } = server.address() as AddressInfo
  return {
    port,
    members: () => room.members.size,
    log,
    close: async () => {
      for (const socket of wss.clients) socket.terminate()
      await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())))
    },
  }
}

/** One page behind a node: its socket, and every frame the room sent it. */
interface NodePage {
  socket: WebSocket
  frames: ServerFrame[]
  send(frame: ClientFrame | Record<string, unknown>): void
  /** Waits for the first frame this page has not been handed yet. */
  next(match: (frame: ServerFrame) => boolean, timeoutMs?: number): Promise<ServerFrame>
  close(): Promise<void>
}

async function openPage(node: NodeSidecar, authorityPort: number): Promise<NodePage> {
  // The same URL shape `App.svelte`'s `openSocket` builds for a window handed an
  // invitation: the node's own address, with the room as the relay target.
  const socket = new WebSocket(`ws://127.0.0.1:${node.port}/?node=127.0.0.1:${authorityPort}`)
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
    socket,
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

/** Sends `hello` and waits for the room's answer, accepting a refusal as one. */
async function hello(page: NodePage, code: string, name: string): Promise<ServerFrame> {
  page.send({ type: 'hello', code, name })
  return page.next((frame) => frame.type === 'welcome' || frame.type === 'error')
}

test('T01: a page behind a node is seated in the room the node relays to, not in the node', async () => {
  const harness = await startHarness({ clients: 1, names: ['sam'] })
  const node = await startNode()
  try {
    const page = await openPage(node, harness.port)
    const answered = await hello(page, CODE, 'guest')
    assert.equal(answered.type, 'welcome')

    // Roster: the room's own member and this window's page, in one room.
    assert.deepEqual(
      answered.type === 'welcome'
        ? answered.members.map((member) => member.displayName).sort()
        : [],
      ['guest', 'sam'],
    )
    // The page's socket is the node's own origin, and the room rides the query.
    assert.equal(page.socket.url, `ws://127.0.0.1:${node.port}/?node=127.0.0.1:${harness.port}`)
    assert.equal(new URL(page.socket.url).host, `127.0.0.1:${node.port}`)

    // The node seated nobody itself: the page's hello reached the authority.
    assert.equal(node.members(), 0)
    await waitFor(() => node.log.some((line) => line.startsWith('[node] relay ')), 2000, 'relay line')

    await page.close()
  } finally {
    await node.close()
    await harness.close()
  }
})

test('T01: chat crosses the node both ways and a play in the room lands in the page', async () => {
  const harness = await startHarness({ clients: 1, names: ['sam'] })
  const node = await startNode()
  try {
    const page = await openPage(node, harness.port)
    await hello(page, CODE, 'guest')
    // The join's own system line, so the next user message is unambiguous.
    await page.next((frame) => frame.type === 'chat' && frame.kind === 'system')

    // Page -> node -> room -> the room's own window.
    page.send({ type: 'chat', text: 'from the guest window' })
    const heard = await harness.owner.next(
      (frame) => frame.type === 'chat' && frame.kind === 'user' && frame.text === 'from the guest window',
    )
    assert.equal(heard.frame.type, 'chat')

    // Room -> node -> page.
    harness.owner.send({ type: 'chat', text: 'from the room' })
    const echoed = await page.next(
      (frame) => frame.type === 'chat' && frame.kind === 'user' && frame.text === 'from the room',
    )
    assert.equal(echoed.type, 'chat')

    // One press of play in the room is applied by the page behind the node.
    harness.owner.send({ type: 'play', position: 12 })
    const state = await page.next((frame) => frame.type === 'state' && frame.playback.playing)
    assert.equal(state.type === 'state' ? state.playback.position : null, 12)

    await page.close()
  } finally {
    await node.close()
    await harness.close()
  }
})

test('T01: the room still gates the node’s link by its code (ADR-044)', async () => {
  const harness = await startHarness({ clients: 1, names: ['sam'] })
  const node = await startNode()
  try {
    const page = await openPage(node, harness.port)
    const answered = await hello(page, 'WRONG1', 'guest')
    assert.equal(answered.type, 'error')
    assert.equal(answered.type === 'error' ? answered.code : null, 'bad_room')
    assert.equal(node.members(), 0)
    // Nothing of a refused page reaches the room's roster either.
    await settle()
    assert.deepEqual(
      [...harness.room.members.values()].map((member) => member.id),
      [harness.owner.selfId],
    )
    await page.close()
  } finally {
    await node.close()
    await harness.close()
  }
})

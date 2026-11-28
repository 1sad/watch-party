/**
 * T04 / ADR-024 ("every app holds a direct connection to every other app"),
 * ADR-061 ("a room of N apps holds N(N-1)/2 links, and no node relays another's
 * frames"), `spec.md` §5's `peers` frame.
 *
 * Four apps in one website room over real loopback sockets. The authority is the
 * app whose own window is the room's, and the other three are **nodes**: their
 * windows reach the room one hop away (T01's relay), they hold the room's
 * replica (T02) and they can take it (T03). This file reads what the milestone
 * adds on top of them:
 *
 * - six links and twelve ends - three per app, read from each app's mesh - and
 *   every node's link kept alive by the room's own ping, never a second frame
 *   from a third app (ADR-061);
 * - the authority of that room killed with no goodbye: the room continues in a
 *   survivor, and an app that joins afterwards is seated by the room's page, its
 *   position and its chat tail out of the survivor's replica - and joins the
 *   mesh itself;
 * - T08: an app whose window closed first loses its vote and its dial, so no
 *   remaining node re-dials the departed port and the next transfer elects a
 *   live node (§4.4 rule 1, ADR-061).
 *
 * "No goodbye" is how a killed process dies, so the authority is ended by
 * terminating every socket it holds and closing its listener (see T03's
 * `takeover.test.ts`): never by closing them, and never by letting the owner's
 * close handler run its goodbye.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket, type WebSocketServer } from 'ws'

import { createRoom, type RoomState } from '../../src/server/room.ts'
import { createReplica, type RoomReplica } from '../../src/server/replica.ts'
import { createMesh, type Mesh } from '../../src/server/mesh.ts'
import { attachRoomSocket } from '../../src/server/socket.ts'
import type { ClientFrame, ServerFrame } from '../../src/shared/protocol.ts'
import { CODE, settle, waitFor } from './harness.ts'

const PAGE = 'https://example.com/watch?v=m4t04'
const POSITION = 12

/**
 * One app: its own sidecar, its own room, the replica it holds, its mesh and its
 * own log. `meshCode` is the **room's** code - the one its own window's page
 * presents - because a node link is gated by that code (ADR-044) and this app's
 * own room has a different one until it is promoted to serve the room.
 */
interface App {
  port: number
  address: string
  room: RoomState
  replica: RoomReplica
  mesh: Mesh
  /** The sidecar's own lines: the relay, the mesh, the promotion land here. */
  log: string[]
  /** The process dying: every socket torn down, the listener closed, no goodbye. */
  kill(): Promise<void>
}

async function startApp(code: string, meshCode = code): Promise<App> {
  const room = createRoom(code)
  const log: string[] = []
  const server = createServer()
  /** Where other nodes dial this app; set once the port is known, as `main.ts` does. */
  let address: string | null = null
  const replica = createReplica()
  const mesh = createMesh({
    code: () => meshCode,
    address: () => address,
    log: (line) => log.push(line),
  })
  const wss: WebSocketServer = attachRoomSocket(server, room, {
    replica,
    mesh,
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
    address,
    room,
    replica,
    mesh,
    log,
    kill: async () => {
      // T03's rule: terminate first, so not one frame - the room's `roomOver`
      // included - can reach a survivor, then close the listener.
      for (const socket of wss.clients) socket.terminate()
      await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())))
    },
  }
}

/** One window: its socket, every frame the room sent it, and whether it closed. */
interface Page {
  id: string
  frames: ServerFrame[]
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

/** Four apps in one room, each with one window: the layout both cases start from. */
async function fourApps(): Promise<{ apps: App[]; pages: Page[] }> {
  const authority = await startApp(CODE)
  const nodeB = await startApp('MESHB2', CODE)
  const nodeC = await startApp('MESHC3', CODE)
  const nodeD = await startApp('MESHD4', CODE)
  const apps = [authority, nodeB, nodeC, nodeD]
  const pages = [
    await openPage(authority.port, 'sam'),
    // A node's window names the room on its own sidecar's query (T01).
    await openPage(nodeB.port, 'bob', `?node=${authority.address}`),
    await openPage(nodeC.port, 'cat', `?node=${authority.address}`),
    await openPage(nodeD.port, 'dan', `?node=${authority.address}`),
  ]
  const names = ['sam', 'bob', 'cat', 'dan']
  for (const [index, page] of pages.entries()) {
    const welcomed = await hello(page, CODE, names[index] ?? 'guest')
    assert.equal(welcomed.type, 'welcome', `${names[index]} joined by the room's link`)
  }
  return { apps, pages }
}

/** Three apps in one room, one window each: the layout T08's departure case starts from. */
async function threeApps(): Promise<{ apps: App[]; pages: Page[]; ids: string[] }> {
  const authority = await startApp(CODE)
  const nodeB = await startApp('MESHB2', CODE)
  const nodeC = await startApp('MESHC3', CODE)
  const apps = [authority, nodeB, nodeC]
  const pages = [
    await openPage(authority.port, 'sam'),
    await openPage(nodeB.port, 'bob', `?node=${authority.address}`),
    await openPage(nodeC.port, 'cat', `?node=${authority.address}`),
  ]
  const names = ['sam', 'bob', 'cat']
  const ids: string[] = []
  for (const [index, page] of pages.entries()) {
    const welcomed = await hello(page, CODE, names[index] ?? 'guest')
    assert.equal(welcomed.type, 'welcome', `${names[index]} joined by the room's link`)
    ids.push(welcomed.type === 'welcome' ? welcomed.selfId : '')
  }
  return { apps, pages, ids }
}

test('T04: four apps in one room hold six links and twelve ends, and no frame travels through a third app', async () => {
  const { apps, pages } = await fourApps()
  const [authority, nodeB, nodeC, nodeD] = apps as [App, App, App, App]
  const [sam, bob, cat, dan] = pages as [Page, Page, Page, Page]
  try {
    // The room's node list is every node in the room: the app that serves it
    // (its own window carries the address) and the three that relayed a hello.
    await waitFor(() => authority.room.nodes.size === 4, 5000, 'the room to know all four nodes')

    // N(N-1)/2 for four apps: six links, so twelve ends, three on each app.
    await waitFor(
      () => apps.every((app) => app.mesh.ends() === 3),
      8000,
      'every app to hold three peer links',
    )
    const ends = apps.map((app) => app.mesh.ends())
    assert.deepEqual(ends, [3, 3, 3, 3], 'three ends per node')
    assert.equal(
      ends.reduce((total, count) => total + count, 0),
      12,
      'six links have twelve ends',
    )
    // Each app names exactly the other three, so the six links are six pairs and
    // no pair holds two.
    for (const app of apps) {
      const others = apps
        .map((other) => other.address)
        .filter((address) => address !== app.address)
        .sort()
      assert.deepEqual(app.mesh.up(), others, `the peers ${app.address} holds`)
    }

    // A node is never a roster member: the room holds the four windows and no
    // more, and the nodes' own rooms stay empty.
    assert.equal(authority.room.members.size, 4)
    assert.equal(nodeB.room.members.size, 0)
    assert.equal(nodeC.room.members.size, 0)
    assert.equal(nodeD.room.members.size, 0)

    // One room, one hop: a message crosses between two windows without any app
    // passing it on to another.
    cat.send({ type: 'chat', text: 'six links, one room' })
    const heardBySam = await sam.next(
      (frame) => frame.type === 'chat' && frame.kind === 'user' && frame.text === 'six links, one room',
    )
    assert.equal(heardBySam.type, 'chat')
    // A command travels the same way (the room's own window holds control,
    // ADR-030), and every window reads it: two hops at most, never three.
    sam.send({ type: 'play', position: POSITION })
    for (const window of [bob, cat, dan]) {
      const played = await window.next((frame) => frame.type === 'state' && frame.playback.playing)
      assert.equal(played.type === 'state' ? played.playback.position : null, POSITION)
    }

    // ADR-061: no node relays another node's frames. Everything a peer link
    // carried is the mesh's own upkeep (its hello, the ping, the pong, the
    // room's peers list) - not one chat or state frame reached an app through a
    // third one.
    await settle(300)
    for (const app of apps) {
      assert.equal(app.mesh.foreign(), 0, `${app.address} took no frame through a third app`)
    }

    await bob.close()
    await cat.close()
    await dan.close()
    await sam.close()
  } finally {
    for (const app of apps) await app.kill()
  }
})

test('T04: the room survives the authority of four apps being killed, and a later app is seated from a replica and joins the mesh', async () => {
  const { apps, pages } = await fourApps()
  const [authority, nodeB, nodeC, nodeD] = apps as [App, App, App, App]
  const [sam, bob] = pages as [Page, Page]
  let late: App | null = null
  try {
    // The room is fully meshed before it is put at risk, so the link that dies
    // is the only one it loses.
    await waitFor(
      () => apps.every((app) => app.mesh.ends() === 3),
      8000,
      'every app to hold three peer links',
    )

    // A room worth surviving: its page, a playhead and its chat tail.
    sam.send({ type: 'setPage', page: PAGE, epoch: 0 })
    await waitFor(() => authority.room.page === PAGE, 15_000, 'the page commit')
    sam.send({ type: 'play', position: POSITION })
    await waitFor(
      () => nodeB.replica.latest()?.room.playback.playing === true,
      5000,
      'the playhead to reach the replica',
    )
    bob.send({ type: 'chat', text: 'before the kill' })
    await waitFor(
      () => nodeB.replica.latest()?.chatTail.some((message) => message.text === 'before the kill') === true,
      5000,
      'the chat tail to reach the replica',
    )

    // The authority dies with no goodbye (this file's header says how).
    const deadAddress = authority.address
    await authority.kill()

    // §4.4 rule 1: bob is the successor - sam's seat is the dead app's own node,
    // so the address that stopped answering is what rules it out - and the room
    // is served again from bob's replica, not from the dead app.
    await waitFor(
      () => nodeB.log.some((line) => line.startsWith('[node] promoted ')),
      4000,
      'the successor to take the room',
    )
    assert.equal(nodeB.room.page, PAGE, 'the room page survived')
    assert.equal(nodeB.room.playback.playing, true, 'and so did its playhead')
    assert.equal(nodeB.room.playback.position, POSITION)
    assert.equal(
      [...nodeB.room.nodes.values()].includes(deadAddress),
      false,
      'the dead app is no longer a node the room would dial',
    )
    // The room moved, and the two windows that survived kept their sockets.
    for (const window of [bob]) assert.equal(window.closed, false)
    assert.equal(pages[2]?.closed, false)
    assert.equal(pages[3]?.closed, false)

    // The room continues: a message from one surviving window reaches another.
    pages[2]?.send({ type: 'chat', text: 'after the kill' })
    const backToBob = await bob.next(
      (frame) => frame.type === 'chat' && frame.kind === 'user' && frame.text === 'after the kill',
    )
    assert.equal(backToBob.type, 'chat')

    // A fresh app joins by the room's link - the address the invitation names
    // now - and the authority's node seats it out of its replica: page,
    // position and chat tail all come from the room the survivor holds.
    late = await startApp('MESHE5', CODE)
    const erin = await openPage(late.port, 'erin', `?node=${nodeB.address}`)
    const welcomed = await hello(erin, CODE, 'erin')
    assert.equal(welcomed.type, 'welcome')
    if (welcomed.type !== 'welcome') return
    assert.equal(welcomed.room.page, PAGE, 'the newcomer is seated with the room\'s page')
    assert.equal(welcomed.room.playback.playing, true)
    assert.equal(welcomed.room.playback.position, POSITION, 'and the room\'s position')
    assert.ok(
      welcomed.chatTail.some((message) => message.text === 'before the kill'),
      'and the room\'s chat tail from the replica',
    )

    // ... and the newcomer's node joins the mesh: four nodes again, six links,
    // three ends on each.
    const room = [nodeB, nodeC, nodeD, late]
    await waitFor(
      () => room.every((app) => app.mesh.ends() === 3),
      8000,
      'the room the mesh holds after the newcomer',
    )
    await settle(200)
    for (const app of room) {
      assert.equal(app.mesh.foreign(), 0, `${app.address} took no frame through a third app`)
      assert.equal(
        app.mesh.up().includes(deadAddress),
        false,
        `${app.address} dropped the link to the app that died`,
      )
    }

    await erin.close()
    await bob.close()
  } finally {
    if (late !== null) await late.kill()
    await nodeC.kill()
    await nodeD.kill()
    await nodeB.kill()
    await authority.kill()
  }
})

test('T08: a departed app loses its vote and its dial, so the next transfer elects a live node', async () => {
  const { apps, pages, ids } = await threeApps()
  const [authority, nodeB, nodeC] = apps as [App, App, App]
  const [sam, bob, cat] = pages as [Page, Page, Page]
  // bob joined before cat, so before T08 the replica's list still named his node
  // and §4.4 rule 1 would hand him the room.
  const bobId = ids[1] ?? ''
  try {
    await waitFor(() => authority.room.nodes.size === 3, 5000, 'the room to know all three nodes')
    await waitFor(
      () => apps.every((app) => app.mesh.ends() === 2),
      8000,
      'three apps to hold two peer links each',
    )
    // A room worth moving: its page, in the survivor's replica too.
    sam.send({ type: 'setPage', page: PAGE, epoch: 0 })
    await waitFor(() => authority.room.page === PAGE, 15_000, 'the page commit')
    await waitFor(
      () => nodeC.replica.latest()?.room.page === PAGE,
      5000,
      "the page to reach cat's replica",
    )

    // bob's window closes first. That is a seat leaving, not a room ending (T07):
    // his address must leave the room's node list with him.
    await bob.close()
    await waitFor(() => !authority.room.nodes.has(bobId), 5000, 'the room to drop the departed node')
    await waitFor(
      () => (nodeC.replica.latest()?.nodes ?? []).every((node) => node.memberId !== bobId),
      5000,
      'the replica to drop the departed node',
    )
    // The `peers` frame the remaining nodes dial off names no member at the
    // departed port, so the mesh sweep has nothing to re-dial every second.
    const peers = await cat.next(
      (frame) => frame.type === 'peers' && !frame.members.some((peer) => peer.address === nodeB.address),
      5000,
    )
    assert.equal(peers.type, 'peers')
    const listed = peers.type === 'peers' ? peers.members : []
    assert.equal(
      listed.some((peer) => peer.address === nodeB.address),
      false,
      `the peers frame after the departure: ${JSON.stringify(listed)}`,
    )

    // The host stops a sidecar once its window is gone, so the port is nobody's
    // door any more - and neither remaining node keeps a link to it.
    await nodeB.kill()
    await waitFor(
      () => [authority, nodeC].every((app) => !app.mesh.up().includes(nodeB.address)),
      8000,
      'every remaining node to drop the departed dial',
    )

    // The authority dies with no goodbye. Rule 1 reads cat off the replica: bob
    // is ruled out by his missing address, not by a roster row that went away.
    const deadAddress = authority.address
    await authority.kill()
    await waitFor(
      () => nodeC.log.some((line) => line.startsWith('[node] promoted ')),
      6000,
      'the live node to take the room',
    )
    assert.equal(nodeC.room.page, PAGE, 'the room page survived')
    assert.equal(cat.closed, false, 'the window kept its socket through the move')
    assert.equal(
      [...nodeC.room.nodes.keys()].includes(bobId),
      false,
      'the departed app is still not a node the room would dial',
    )
    assert.equal(
      [...nodeC.room.nodes.values()].includes(deadAddress),
      false,
      'and neither is the app that died',
    )

    // The room continues in the node that is left: its window is a seat of the
    // room it now serves.
    cat.send({ type: 'chat', text: 'after both' })
    const back = await cat.next(
      (frame) => frame.type === 'chat' && frame.kind === 'user' && frame.text === 'after both',
    )
    assert.equal(back.type, 'chat')

    await cat.close()
  } finally {
    await nodeC.kill()
    await nodeB.kill()
    await authority.kill()
  }
})

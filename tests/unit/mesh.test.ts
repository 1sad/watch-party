/**
 * T04 / ADR-024, ADR-061: the mesh's own decisions, without a room.
 *
 * A node's link is the part of the phase a room cannot show: who dials whom
 * (one link per pair, never two), what a link carries (its `hello`, the room's
 * own ping, and nothing of a page's), and what "up" means. `createMesh()` takes
 * its dialler as an option for exactly this: the cases below hold peers that
 * answer, peers that stay silent, and a peer that leaves the room.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { createMesh, dialsFrom, peersFrame, type MeshSocket } from '../../src/server/mesh.ts'

/** A socket that records what the mesh said and can be told what the peer did. */
class FakeSocket implements MeshSocket {
  readonly url: string
  readonly sent: string[] = []
  closed = false
  private readonly handlers = new Map<string, ((data?: unknown) => void)[]>()

  constructor(url: string) {
    this.url = url
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.closed = true
  }

  on(event: string, listener: (data?: unknown) => void): void {
    const existing = this.handlers.get(event) ?? []
    existing.push(listener)
    this.handlers.set(event, existing)
  }

  /** Something the peer did: its handshake finished, it spoke, or it went away. */
  emit(event: 'open' | 'close' | 'error'): void
  emit(event: 'message', data: unknown): void
  emit(event: 'open' | 'close' | 'error' | 'message', data?: unknown): void {
    for (const listener of this.handlers.get(event) ?? []) listener(data)
  }

  frames(): Record<string, unknown>[] {
    return this.sent.map((text) => JSON.parse(text) as Record<string, unknown>)
  }
}

/** A mesh whose dialler hands back the sockets it opened, in order. */
function meshWithPeers(): {
  mesh: ReturnType<typeof createMesh>
  opened: FakeSocket[]
} {
  const opened: FakeSocket[] = []
  const mesh = createMesh({
    code: () => 'ROOM01',
    address: () => '127.0.0.1:6002',
    open: (url) => {
      const socket = new FakeSocket(url)
      opened.push(socket)
      return socket
    },
    pingMs: 1_000,
    silenceMs: 60_000,
    log: () => {},
  })
  return { mesh, opened }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

test('T04: the peers frame is the room\'s node list, sorted, with nothing undialable on it', () => {
  const frame = peersFrame(
    new Map([
      ['seat-b', '127.0.0.1:6003'],
      ['seat-a', '127.0.0.1:6001'],
      ['seat-x', 'not-an-address'],
    ]),
  )
  assert.equal(frame.type, 'peers')
  assert.deepEqual(frame.members, [
    { id: 'seat-a', address: '127.0.0.1:6001' },
    { id: 'seat-b', address: '127.0.0.1:6003' },
  ])
  // Two nodes holding the same room hold the same list.
  assert.deepEqual(peersFrame(new Map()), { type: 'peers', members: [] })
})

test('T04: a pair has one dialling side - the lower address - so no pair holds two links', () => {
  assert.equal(dialsFrom('127.0.0.1:6001', '127.0.0.1:6002'), true)
  assert.equal(dialsFrom('127.0.0.1:6002', '127.0.0.1:6001'), false)
  assert.equal(dialsFrom('127.0.0.1:6002', '127.0.0.1:6002'), false, 'a node never dials itself')
  assert.equal(dialsFrom(null, '127.0.0.1:6001'), false, 'a node with no address yet dials nobody')
})

test('T04: adopting the room\'s list dials the peers this side owns, one hello each', () => {
  const { mesh, opened } = meshWithPeers()
  mesh.adopt([
    { id: 'a', address: '127.0.0.1:6001' },
    { id: 'b', address: '127.0.0.1:6002' },
    { id: 'c', address: '127.0.0.1:6003' },
    { id: 'd', address: '127.0.0.1:6004' },
  ])
  // Lower addresses dial this node; this node dials the higher ones.
  assert.deepEqual(
    opened.map((socket) => socket.url),
    ['ws://127.0.0.1:6003/', 'ws://127.0.0.1:6004/'],
  )
  assert.equal(mesh.ends(), 0, 'a link is an end once its handshake is done')

  opened[0]?.emit('open')
  assert.equal(mesh.ends(), 1)
  // The link says who is calling and which room it is (ADR-044), where the peer
  // can dial back - the same `host:port` a page's hello carries - and which epoch
  // of the room it believes in, so T247 can tell a frozen host from a live one.
  assert.deepEqual(opened[0]?.frames()[0], {
    type: 'hello',
    code: 'ROOM01',
    node: true,
    address: '127.0.0.1:6002',
    lastEpoch: 0,
  })
  assert.deepEqual(mesh.up(), ['127.0.0.1:6003'])
  mesh.close()
})

test('T04: a peer that leaves the room loses its link, and the next one is dialled', () => {
  const { mesh, opened } = meshWithPeers()
  mesh.adopt([{ id: 'c', address: '127.0.0.1:6003' }])
  opened[0]?.emit('open')
  assert.equal(mesh.ends(), 1)

  mesh.adopt([])
  assert.equal(opened[0]?.closed, true, 'the link to a node the room no longer lists is closed')
  assert.equal(mesh.ends(), 0)
  assert.deepEqual(mesh.up(), [])

  mesh.adopt([{ id: 'e', address: '127.0.0.1:6005' }])
  assert.equal(opened.length, 2, 'a node that joined after it is dialled too')
  mesh.close()
})

test('T04: a node that dialled in is an end, answers the room\'s ping, and carries nothing else', () => {
  const { mesh } = meshWithPeers()
  const replies: { type: string; t0?: number; t1?: number; t2?: number }[] = []
  const link = mesh.accept('127.0.0.1:6001', (frame) => {
    replies.push(frame as { type: string })
  })
  assert.equal(mesh.ends(), 1)
  assert.deepEqual(mesh.up(), ['127.0.0.1:6001'])

  // §6.1's beat, answered in the room's own shape: one protocol on both links.
  link.heard(JSON.stringify({ type: 'ping', t0: 42 }))
  assert.equal(replies[0]?.type, 'pong')
  assert.equal(replies[0]?.t0, 42)

  // ADR-061: a node never relays another node's frames, and this is the count
  // that says so. `peers` is the mesh's own upkeep, a page's frame is not.
  link.heard(JSON.stringify({ type: 'peers', members: [] }))
  assert.equal(mesh.foreign(), 0)
  link.heard(JSON.stringify({ type: 'chat', kind: 'user', text: 'through a third node' }))
  assert.equal(mesh.foreign(), 1)

  link.dropped()
  assert.equal(mesh.ends(), 0)
  mesh.close()
})

test('T247: twenty seconds of silence is a peer that is gone, and the node that dialled it is told once', async () => {
  const opened: FakeSocket[] = []
  const gone: string[] = []
  const mesh = createMesh({
    code: () => 'ROOM01',
    address: () => '127.0.0.1:6002',
    open: (url) => {
      const socket = new FakeSocket(url)
      opened.push(socket)
      return socket
    },
    pingMs: 20,
    silenceMs: 80,
    deadMs: 240,
    dead: (address) => gone.push(address),
    log: () => {},
  })
  mesh.adopt([{ id: 'c', address: '127.0.0.1:6003' }])
  opened[0]?.emit('open')
  assert.equal(mesh.ends(), 1)

  // §14 row 3: at 10 s (80 ms here) the link is dropped and dialled again, and
  // that alone is not a dead app - the room does not move on a blip.
  await sleep(120)
  assert.deepEqual(gone, [], 'a peer over the link rung is suspect, not gone')
  assert.equal(opened[0]?.closed, true)

  // 20 s of silence (240 ms here), counted for the peer and not for the link the
  // sweep re-dialled: that is a host that is gone, and it is said once.
  await sleep(220)
  assert.deepEqual(gone, ['127.0.0.1:6003'])
  await sleep(200)
  assert.deepEqual(gone, ['127.0.0.1:6003'], 'one silence is one report, however many dials it takes')
  mesh.close()
})

test('T247: a peer that is answering is never reported gone, and a resumed one starts over', async () => {
  const opened: FakeSocket[] = []
  const gone: string[] = []
  const mesh = createMesh({
    code: () => 'ROOM01',
    address: () => '127.0.0.1:6002',
    open: (url) => {
      const socket = new FakeSocket(url)
      opened.push(socket)
      return socket
    },
    pingMs: 20,
    silenceMs: 80,
    deadMs: 240,
    dead: (address) => gone.push(address),
    log: () => {},
  })
  mesh.adopt([{ id: 'c', address: '127.0.0.1:6003' }])
  opened[0]?.emit('open')
  // The room's own beat, answered: a happy peer never reaches the dead rung.
  for (let beat = 0; beat < 12; beat += 1) {
    opened[0]?.emit('message', JSON.stringify({ type: 'pong', t0: 1, t1: 2, t2: 3 }))
    await sleep(40)
  }
  assert.deepEqual(gone, [])

  // Then it stops answering: 20 s of silence is now the difference, and one
  // report is all the mesh says for it.
  await sleep(400)
  assert.deepEqual(gone, ['127.0.0.1:6003'])
  mesh.close()
})

test('T247: a node link carries the epoch it believes in, and an authority change comes back on it', async () => {
  const opened: FakeSocket[] = []
  const changes: { epoch: number; memberId: string }[] = []
  const mesh = createMesh({
    code: () => 'ROOM01',
    address: () => '127.0.0.1:6002',
    open: (url) => {
      const socket = new FakeSocket(url)
      opened.push(socket)
      return socket
    },
    pingMs: 1_000,
    silenceMs: 60_000,
    epoch: () => 3,
    authority: (change) => changes.push({ epoch: change.epoch, memberId: change.memberId }),
    log: () => {},
  })
  mesh.adopt([{ id: 'c', address: '127.0.0.1:6003' }])
  opened[0]?.emit('open')
  // ADR-016 rule 3: the node says which room it thinks it is in, so a host that
  // was frozen and resumed can be told it is out of date (T247).
  assert.equal(opened[0]?.frames()[0]?.lastEpoch, 3)

  // The authority's answer on the same link: this node's room is the fork.
  opened[0]?.emit(
    'message',
    JSON.stringify({ type: 'authorityChanged', epoch: 4, memberId: 'seat-b', reason: 'link_closed' }),
  )
  assert.deepEqual(changes, [{ epoch: 4, memberId: 'seat-b' }])
  // It is the mesh's own upkeep, not a page's frame through a third node.
  assert.equal(mesh.foreign(), 0)
  mesh.close()
})

test('T04: a peer that stops answering is down, and the node that dials it dials again', async () => {
  const opened: FakeSocket[] = []
  const mesh = createMesh({
    code: () => 'ROOM01',
    address: () => '127.0.0.1:6002',
    open: (url) => {
      const socket = new FakeSocket(url)
      opened.push(socket)
      return socket
    },
    pingMs: 20,
    silenceMs: 80,
    log: () => {},
  })
  mesh.adopt([{ id: 'c', address: '127.0.0.1:6003' }])
  opened[0]?.emit('open')
  assert.equal(mesh.ends(), 1)
  // The link pinged and got nothing back: the peer is not up (10 s in the app,
  // 80 ms here), so the end goes and the sweep tries the room's list again.
  await sleep(300)
  assert.equal(opened[0]?.closed, true)
  assert.ok(
    (opened[0]?.frames().filter((frame) => frame.type === 'ping').length ?? 0) >= 1,
    'the dead link was pinged before it was dropped',
  )
  assert.ok(opened.length > 1, 'a peer the room still lists is dialled again')
  mesh.close()
})

test('T247b: the app the room superseded is dialled by this side, and again until it answers', async () => {
  const opened: FakeSocket[] = []
  const mesh = createMesh({
    code: () => 'ROOM01',
    address: () => '127.0.0.1:6002',
    open: (url) => {
      const socket = new FakeSocket(url)
      opened.push(socket)
      return socket
    },
    pingMs: 40,
    silenceMs: 60,
    log: () => {},
  })
  // This node's address sorts higher, so the pair's own rule says the *peer*
  // dials: a returned host that stayed frozen would never be reached that way.
  assert.equal(dialsFrom('127.0.0.1:6002', '127.0.0.1:6001'), false)
  assert.equal(opened.length, 0)

  // §14 row 3 / ADR-016: the address the room left behind is dialled anyway,
  // and the hello on it names the epoch the peer has to hear.
  mesh.tell('127.0.0.1:6001')
  assert.deepEqual(
    opened.map((socket) => socket.url),
    ['ws://127.0.0.1:6001/'],
  )
  opened[0]?.emit('open')
  assert.equal(opened[0]?.frames()[0]?.type, 'hello')
  assert.equal(opened[0]?.frames()[0]?.lastEpoch, 0)

  // It has not answered (a frozen app accepts the connection and says nothing):
  // the link goes at the silence rung and the same address is dialled again,
  // because the epoch is the whole of what this link is for.
  await sleep(120)
  assert.equal(opened[0]?.closed, true)
  assert.ok(opened.length > 1, 'the app that has not answered is told again')

  // It answers: the telling is done, and the address is no longer dialled.
  const answered = opened[opened.length - 1]
  answered?.emit('open')
  answered?.emit('message', JSON.stringify({ type: 'ping', t0: 1 }))
  const after = opened.length
  await sleep(160)
  assert.equal(opened.length, after, 'an app that answered is not told again')
  mesh.close()
})

test('T247c: one line per telling says why it did or did not dial', (t) => {
  // T250: the sweep's interval is mocked and the mesh's clock injected, so each
  // of the three lines below is decided by a step in this case, not by when a
  // loaded machine happens to run the sweep. On the real interval the sweep's
  // silence rung (a gap *greater* than `silenceMs`) and its retry pace (a gap of
  // at least `silenceMs`) both open at 60 ms; a tick landing exactly there reads
  // the link as still open, and the retry line says `linked=yes ... why=linked`.
  t.mock.timers.enable({ apis: ['setInterval'] })
  let at = 1_000
  const lines: string[] = []
  const opened: FakeSocket[] = []
  const mesh = createMesh({
    code: () => 'ROOM01',
    address: () => '127.0.0.1:6002',
    open: (url) => {
      const socket = new FakeSocket(url)
      opened.push(socket)
      return socket
    },
    now: () => at,
    pingMs: 40,
    silenceMs: 60,
    log: (line) => lines.push(line),
  })
  const tellLines = (): string[] => lines.filter((line) => line.startsWith('[mesh] tell'))

  // The pair's own rule would have the peer dial this side, and there is no
  // link: the telling dials anyway, and says so before it does (T247c - this is
  // the line T247b's live run did not have, which hid a dial that never opened).
  mesh.tell('127.0.0.1:6001')
  assert.deepEqual(opened.map((socket) => socket.url), ['ws://127.0.0.1:6001/'])
  assert.deepEqual(tellLines(), [
    '[mesh] tell addr=127.0.0.1:6001 own=127.0.0.1:6002 linked=no told=yes via=tell why=dial',
  ])

  // The peer answers, so it is a live end with this node's hello already on it:
  // a second link to the same address is one the pair does not allow, so the
  // telling dials nothing and the line names the gate that closed (`linked`).
  opened[0]?.emit('open')
  opened[0]?.emit('message', JSON.stringify({ type: 'ping', t0: 1 }))
  mesh.tell('127.0.0.1:6001')
  assert.equal(opened.length, 1, 'a live peer holds one link, and a telling dials no second')
  assert.equal(
    tellLines().at(-1),
    '[mesh] tell addr=127.0.0.1:6001 own=127.0.0.1:6002 linked=yes told=yes via=tell why=linked',
  )

  // The peer went quiet past the silence rung, so the link is gone and the
  // sweep's own retry dials the address again - as a `retry`, not a new telling.
  // One tick past the rung, so the sweep drops the link and dials in the same
  // pass; the clock does not move again, so no second retry can appear.
  at += 61
  t.mock.timers.tick(20)
  assert.deepEqual(tellLines().slice(2), [
    '[mesh] tell addr=127.0.0.1:6001 own=127.0.0.1:6002 linked=no told=yes via=retry why=dial',
  ])
  assert.equal(opened.length, 2, 'the retry dials a fresh link')

  // The retry is paced by the silence rung, not one per sweep tick.
  t.mock.timers.tick(20)
  assert.equal(tellLines().length, 3, 'a retry is paced, not one per tick')
  mesh.close()
})

test('T247b: a refused dial is no answer, and the room\'s own list takes the address back', async () => {
  const opened: FakeSocket[] = []
  const mesh = createMesh({
    code: () => 'ROOM01',
    address: () => '127.0.0.1:6002',
    open: (url) => {
      const socket = new FakeSocket(url)
      opened.push(socket)
      return socket
    },
    pingMs: 40,
    silenceMs: 60,
    log: () => {},
  })
  // A suspended app can refuse the connection while it is away - its own accept
  // queue is where a frozen handshake sits - so a refusal is not an answer and
  // the same address is dialled again, at the room's 10 s (60 ms) pace and not
  // on every sweep tick (20 ms here).
  mesh.tell('127.0.0.1:6004')
  opened[0]?.emit('close')
  await sleep(120)
  assert.ok(opened.length > 1, 'a refused telling is tried again')
  assert.ok(opened.length <= 3, 'and tried at the room\'s pace, not on every sweep tick')
  mesh.close()
})

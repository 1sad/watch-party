/**
 * Ticket 230b: file mode holds no offset.
 *
 * §4.5's scope is "website mode only", and §7.2 says why: file mode hands every
 * window the same bytes from the owner's app, so a per-viewer offset has nothing
 * left to correct. The ticket exists because that rule was only half enforced:
 * `setOffset` is refused when it *arrives* at a room with no page (`socket.ts`),
 * but a `setMedia` **clears the page** of a room where the offset was set
 * (§4.2), and the panel is hidden in file mode — so the member could not clear
 * it either. Every later report then reads `drift = −offset`: a +5 offset is
 * past §6.3's 1.75 s-behind bound, so the authority hard-seeks that member every
 * 5 s for the rest of the film.
 *
 * Two properties, and this file holds both:
 *
 * 1. a pick (`setMedia`) leaves **no** offset anywhere — the room's rows are 0,
 *    the pick re-broadcasts §5's `members` so every window's own row says 0, and
 *    the ladder's target for that member is the room's own position, so two
 *    reports on the room's position earn no nudge, no seek and no snap;
 * 2. a **page commit** keeps the offset — a new episode on the same site is
 *    still that person's own copy, and clearing it there would undo a viewer's
 *    fix on every episode change (ADR-021's per-source memory, session 2, is
 *    what will decide that properly).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { MembersFrame } from '../../src/shared/protocol.ts'
import {
  PAGE_STAGE_MS,
  commitDuePage,
  createRoom,
  stagePage,
  type RoomState,
} from '../../src/server/room.ts'
import { attachRoomSocket } from '../../src/server/socket.ts'
import { OFFSET_SUPPRESS_MS, expected, targetFor } from '../../src/shared/timing.ts'
import { ScriptedClient } from '../support/client.ts'
import type { WebSocketServer } from 'ws'

const CODE = 'FILE01'
const PAGE = 'https://www.example.test/watch'
const NEXT_PAGE = 'https://www.example.test/episode-2'
const OWNER = 'sam'
const DUB = 'alex'

interface Harness {
  room: RoomState
  clients: ScriptedClient[]
  /** The authority's clock, in millis; the room and its sockets both read it. */
  now: () => number
  advance(ms: number): void
  close(): Promise<void>
}

/**
 * One authority with a fake clock and the given members seated in a **website**
 * room — the only room §4.5 gives an offset to, and therefore the only place a
 * pick can leave one behind.
 */
async function openRoom(members: number): Promise<Harness> {
  let at = 1_000_000
  const clock = (): number => at
  const room = createRoom(CODE, clock)
  room.page = PAGE
  const server = createServer()
  const wss: WebSocketServer = attachRoomSocket(server, room, { now: clock })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const { port } = server.address() as AddressInfo

  const names = [OWNER, DUB]
  const clients: ScriptedClient[] = []
  for (let index = 0; index < members; index += 1) {
    clients.push(await ScriptedClient.open(port, CODE, names[index]))
  }

  return {
    room,
    clients,
    now: clock,
    advance: (ms) => {
      at += ms
    },
    close: async () => {
      await Promise.all(clients.map((client) => client.close()))
      for (const socket of wss.clients) socket.terminate()
      await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())))
    },
  }
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** §5's `report`, as a file-mode page sends it: this member's own playhead. */
function sendReport(client: ScriptedClient, position: number): void {
  client.send({
    type: 'report',
    position,
    readyState: 4,
    buffered: 60,
    rate: 1,
    duration: 60,
    rtt: 0,
  })
}

/** Every correction the room aimed at this member since `from`. */
function corrections(clients: readonly ScriptedClient[], from: number): string[] {
  return clients
    .flatMap((client) => client.frames.slice(from))
    .map((record) => record.frame.type)
    .filter((type) => type === 'state' || type === 'nudge')
}

/** §5's `setOffset`, and the `members` broadcast that carries it back. */
async function setOffset(client: ScriptedClient, offset: number): Promise<void> {
  client.send({ type: 'setOffset', timelineOffset: offset })
  await client.next(
    (seen) =>
      seen.type === 'members' &&
      seen.members.some((row) => row.id === client.selfId && row.timelineOffset === offset),
  )
}

/**
 * Drop the frames that have already landed (a join's roster, a command's echo),
 * so a wait below can only be answered by what the test does **after** it —
 * otherwise a stale `members` row from before the pick would satisfy a
 * post-pick wait and the assertion would prove nothing.
 */
async function drain(client: ScriptedClient): Promise<void> {
  for (;;) {
    try {
      await client.next(() => true, 40)
    } catch {
      return
    }
  }
}

test('a pick clears every offset, and the ladder then puts that member on the room’s own position (T230b, §4.5, §7.2)', async () => {
  const harness = await openRoom(2)
  const mediaDir = await mkdtemp(join(tmpdir(), 'watch-party-file-mode-'))
  try {
    const [sam, alex] = harness.clients as [ScriptedClient, ScriptedClient]

    // The premise: a member of this website room has fixed their own copy, and
    // the room is playing, so 5 s of drift is a hard seek (§6.3).
    await setOffset(alex, 5)
    await sam.play(0)
    await alex.next((seen) => seen.type === 'state')
    // Past §6.7's 2 s suppression, so nothing below can be answered by silence.
    harness.advance(OFFSET_SUPPRESS_MS + 100)

    // What the offset does to the ladder while the room is a website room: this
    // member's copy belongs 5 s past the room's position, so a report **on** the
    // room's position is 5 s of drift - the chase this ticket closes.
    const playingAt = harness.now()
    const roomPosition = expected(harness.room.playback, playingAt)
    assert.equal(harness.room.members.get(alex.selfId)?.timelineOffset, 5, 'the room holds alex’s +5')
    assert.equal(
      targetFor(harness.room.playback, harness.room.members.get(alex.selfId)!, playingAt) - roomPosition,
      5,
      'with the offset, the member’s target is the room +5',
    )

    // The owner picks a file (§7.2): one file, every window gets the same bytes.
    // Everything alex has already been told is cleared away, so the waits below
    // can only be answered by the pick.
    await drain(alex)
    const file = join(mediaDir, 'film.mp4')
    await writeFile(file, 'not really a film')
    sam.send({
      type: 'setMedia',
      id: 'm1',
      title: 'film.mp4',
      duration: 60,
      path: file,
      epoch: harness.room.authority.epoch,
    })
    await alex.next((seen) => seen.type === 'media')

    // §4.5's scope, enforced by the room's own record: no row holds an offset.
    assert.equal(harness.room.media?.kind, 'file')
    assert.equal(harness.room.page, null, 'the pick cleared the page (§4.2)')
    assert.deepEqual(
      [...harness.room.members.values()].map((member) => member.timelineOffset),
      [0, 0],
      'the pick cleared every member’s offset, not just the picker’s',
    )

    // §5's `members` is how a page reads its own number back, so the clearance
    // has to be on the wire or that window keeps applying the +5 it was told.
    const { frame } = await alex.next(
      (seen) =>
        seen.type === 'members' &&
        seen.members.some((row) => row.id === alex.selfId && row.timelineOffset === 0),
    )
    const broadcast = frame as MembersFrame
    assert.equal(
      broadcast.members.find((row) => row.id === alex.selfId)?.timelineOffset,
      0,
      'the member’s own row says 0',
    )

    // The film starts at zero (§4.2, ADR-050) and the room plays it; the ladder
    // then sees this member on the room's own position — which in file mode is
    // where that member's picture is, byte for byte.
    await sam.play(0)
    // The pick's own reset, then the play that follows it: both are states, and
    // consuming them here keeps the count below to what this test's reports cause.
    await alex.next((seen) => seen.type === 'state' && seen.reason === 'media')
    await alex.next((seen) => seen.type === 'state' && seen.reason === 'play')
    harness.advance(3000)
    const after = harness.now()
    assert.equal(
      targetFor(harness.room.playback, harness.room.members.get(alex.selfId)!, after),
      expected(harness.room.playback, after),
      'the ladder’s target for that member is the room’s own position',
    )

    const mark = alex.frames.length
    const here = expected(harness.room.playback, after)
    sendReport(alex, here)
    await delay(140)
    sendReport(alex, here)
    await delay(160)
    assert.deepEqual(
      corrections([alex], mark),
      [],
      'two reports on the room’s position earn no nudge, no seek and no snap',
    )
    assert.equal(
      harness.room.members.get(alex.selfId)?.driftStrikes,
      0,
      'and no drift strike is taken: the room reads this member as in line',
    )
  } finally {
    await harness.close()
    await rm(mediaDir, { recursive: true, force: true })
  }
})

test('a page commit keeps the same member’s offset (T230b, §4.5, ADR-021)', async () => {
  const harness = await openRoom(2)
  try {
    const [sam, alex] = harness.clients as [ScriptedClient, ScriptedClient]
    await setOffset(alex, 5)

    // The window's end, through the room's own two functions (§5's `setPage`
    // stages, `pageCommitted` lands). The timer between them is `socket.ts`'s,
    // so it is driven here rather than waited out.
    const staged = stagePage(harness.room, sam.selfId, NEXT_PAGE, harness.room.authority.epoch, harness.now)
    assert.equal(staged.ok, true)
    harness.advance(PAGE_STAGE_MS)
    const commit = commitDuePage(harness.room, harness.now)
    assert.ok(commit !== null, 'the window ended, so the page landed')
    assert.equal(harness.room.page, NEXT_PAGE)

    // A new episode on the same site is still that person's own copy: the value
    // survives, because clearing it here would undo the viewer's fix on every
    // episode change (ADR-021's per-source memory is what will decide it).
    assert.equal(
      harness.room.members.get(alex.selfId)?.timelineOffset,
      5,
      'the offset survives a page commit',
    )
    assert.equal(
      harness.room.members.get(sam.selfId)?.timelineOffset,
      0,
      'and it is still only that member’s own row',
    )

    // It still means the same thing in the new film: the target stays the room
    // plus the offset, which is why a page commit may not quietly drop it.
    const at = harness.now()
    assert.equal(
      targetFor(harness.room.playback, harness.room.members.get(alex.selfId)!, at) -
        expected(harness.room.playback, at),
      5,
    )
  } finally {
    await harness.close()
  }
})

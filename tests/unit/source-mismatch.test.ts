/**
 * Ticket 229: a member on a different copy is flagged.
 *
 * §4.5's free half is two rules and one number, all of them the room's:
 *
 * - the **first** duration reported becomes the room's canonical
 *   `timelineDuration`, and a later report that disagrees is flagged, never
 *   overwritten - so the room's timeline never moves under the people watching
 *   it;
 * - a member whose own copy is more than `DIFFERENT_DURATION_THRESHOLD` (2.5 s,
 *   Syncplay's) from that canonical is in §5's `membersWithDifferentSource`; a
 *   member who reports no duration is never in it;
 * - the frame that carries the list is the **room's**, so it reaches a member
 *   who has reported no duration of its own.
 *
 * Nothing here aligns anybody: §4.5 is explicit that a duration delta cannot say
 * whether the extra seconds are a front logo or a tail credit roll, so the
 * number flags and never offsets (that is ticket 230's).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { Member, SourceInfoFrame } from '../../src/shared/protocol.ts'
import {
  createRoom,
  joinRoom,
  membersWithDifferentSource,
  recordSource,
  type RoomState,
} from '../../src/server/room.ts'
import { DIFFERENT_DURATION_THRESHOLD, durationDifference } from '../../src/shared/room.ts'
import { attachRoomSocket } from '../../src/server/socket.ts'
import { ScriptedClient } from '../support/client.ts'
import type { WebSocketServer } from 'ws'

const CODE = 'SRC0001'

function member(id: string, extra: Partial<Member> = {}): Member {
  return {
    id,
    name: id,
    joinedAt: 0,
    transport: 'app',
    status: 'online',
    lastSeen: 0,
    rtt: 0,
    timelineOffset: 0,
    source: null,
    driftStrikes: 0,
    ready: false,
    address: null,
    ...extra,
  }
}

/** A room with these members seated, in join order; the first one is the owner. */
function seated(ids: readonly string[]): RoomState {
  const room = createRoom(CODE, () => 0)
  ids.forEach((id, index) => {
    joinRoom(room, member(id, { joinedAt: index }), { isLocal: index === 0 })
  })
  return room
}

/** §4.5's report half: what this member's player says its copy is. */
function report(room: RoomState, id: string, duration: number | undefined): void {
  recordSource(room, id, duration, 'https://www.example.test/watch')
}

/** The badged difference, as the roster reads it: the member's own copy against the room's. */
function gap(room: RoomState, id: string): number | null {
  return durationDifference(room.members.get(id)?.source?.duration, room.playback.timelineDuration)
}

// ---------------------------------------------------------------------------
// The room's canonical duration and who differs from it.
// ---------------------------------------------------------------------------

test('the first duration reported is the room’s, and exactly one member is flagged (T229, §4.5)', () => {
  const room = seated(['sam', 'alex', 'robin'])

  // The room's own copy is the sub, at 60.0 s; alex is 0.1 s off it - a different
  // encode, but not a different *length* - and robin's dub carries a 5 s logo.
  report(room, 'sam', 60.0)
  report(room, 'alex', 59.9)
  report(room, 'robin', 65.0)

  assert.equal(room.playback.timelineDuration, 60.0, 'the first report is the canonical duration')
  assert.deepEqual(membersWithDifferentSource(room), ['robin'], 'exactly one member differs')
  assert.equal(gap(room, 'robin'), 5, 'the dub is 5 s longer than the sub')
  assert.ok(Math.abs((gap(room, 'alex') ?? NaN) - 0.1) < 1e-9, 'alex is a hair off, and not flagged')
  assert.equal(membersWithDifferentSource(room).includes('sam'), false, 'the reporter is not exempt')
})

test('a later report of a different duration never replaces the canonical one (T229, §4.5)', () => {
  const room = seated(['sam', 'alex', 'robin'])
  report(room, 'sam', 60.0)
  report(room, 'robin', 65.0)

  // robin's player now measures a copy it has re-buffered; the room's timeline is
  // still the one the room started on, and nobody is dragged to robin's length.
  assert.equal(recordSource(room, 'robin', 70.0, undefined).sourceChanged, true)
  assert.equal(room.playback.timelineDuration, 60.0, 'the canonical duration is never overwritten')
  assert.equal(gap(room, 'robin'), 10, 'robin’s own gap follows robin’s copy, not the room’s')
  assert.deepEqual(membersWithDifferentSource(room), ['robin'])

  // A second, agreeing report is not news: the same list, twice, is one frame.
  report(room, 'robin', 70.0)
  assert.equal(recordSource(room, 'robin', 70.0, undefined).sourceChanged, false)
})

test('the threshold’s edges: 2.4 s is not flagged, 2.6 s is, 2.5 s is not (T229, §4.5)', () => {
  const room = seated(['sam', 'alex', 'robin', 'kim'])
  report(room, 'sam', 60)
  assert.equal(DIFFERENT_DURATION_THRESHOLD, 2.5, 'Syncplay’s number, exactly')

  report(room, 'alex', 62.4)
  report(room, 'robin', 62.6)
  report(room, 'kim', 62.5)

  assert.deepEqual(membersWithDifferentSource(room), ['robin'], 'only the one past 2.5 s')
  assert.equal(gap(room, 'alex')! > DIFFERENT_DURATION_THRESHOLD, false)
  assert.equal(gap(room, 'robin')! > DIFFERENT_DURATION_THRESHOLD, true)
})

test('a member who reports no duration is never flagged (T229, §4.5)', () => {
  const room = seated(['sam', 'alex', 'robin'])
  report(room, 'sam', 60)
  report(room, 'robin', 65)

  // alex's player cannot say (a page whose element never loaded a duration), and
  // a member that has said nothing at all is in the same position.
  report(room, 'alex', undefined)
  assert.equal(room.members.get('alex')?.source, null, 'no duration is no copy on the row')
  assert.equal(gap(room, 'alex'), null, 'and no number to badge')
  assert.deepEqual(membersWithDifferentSource(room), ['robin'])

  // A page whose player cannot say cannot set the canonical either: the room's
  // timeline is still the first *known* duration.
  const fresh = seated(['sam', 'alex'])
  report(fresh, 'alex', undefined)
  assert.equal(fresh.playback.timelineDuration, undefined)
  assert.deepEqual(membersWithDifferentSource(fresh), [], 'no canonical, nobody to differ from')
})

// ---------------------------------------------------------------------------
// The frame is the room's: over real sockets, to a member who never reported.
// ---------------------------------------------------------------------------

interface TestRoom {
  room: RoomState
  wss: WebSocketServer
  clients: ScriptedClient[]
  close(): Promise<void>
}

async function openRoom(members: number): Promise<TestRoom> {
  const room = createRoom(CODE)
  const server = createServer()
  const wss = attachRoomSocket(server, room)

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const { port } = server.address() as AddressInfo

  const names = ['sam', 'alex', 'robin']
  const clients: ScriptedClient[] = []
  for (let index = 0; index < members; index += 1) {
    clients.push(await ScriptedClient.open(port, CODE, names[index]))
  }

  return {
    room,
    wss,
    clients,
    close: async () => {
      await Promise.all(clients.map((client) => client.close()))
      for (const socket of wss.clients) socket.terminate()
      await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())))
    },
  }
}

/** §5's `report`, as the page sends it: a measurement, never a command. */
function sendReport(client: ScriptedClient, duration: number | undefined): void {
  client.send({
    type: 'report',
    position: 0,
    readyState: 4,
    buffered: 0,
    rate: 1,
    ...(duration === undefined ? {} : { duration }),
    origin: 'https://www.example.test/watch',
    rtt: 0,
  })
}

test('`sourceInfo` reaches a member who has reported no duration of its own (T229, §5)', async () => {
  const harness = await openRoom(3)
  try {
    const [sam, alex, robin] = harness.clients as [ScriptedClient, ScriptedClient, ScriptedClient]

    // sam's 60.0 s is the room's; alex's dub is 65 s; robin never reports.
    sendReport(sam, 60.0)
    sendReport(alex, 65.0)

    // The frame the room sends, read by the member who knows nothing about it.
    const { frame } = await robin.next((seen) => seen.type === 'sourceInfo')
    const source = frame as SourceInfoFrame
    assert.deepEqual(source.membersWithDifferentSource, [alex.selfId], 'the room names the dub, not the reporter')
    assert.equal(harness.room.playback.timelineDuration, 60.0)

    // R34: nothing about a copy is chat, and nothing about it moves the room.
    assert.equal(
      robin.frames.some(
        (record) =>
          record.frame.type === 'chat' &&
          /cop|dur|source|differ/i.test(String(record.frame.text)),
      ),
      false,
      'a different copy is never a chat line',
    )
    assert.equal(harness.room.playback.playing, false, 'a report is a measurement, not a command')

    // The reporter is told too (§5's echo rule), so their own row can badge itself.
    assert.equal(
      alex.frames.some((record) => record.frame.type === 'sourceInfo'),
      true,
      'the frame goes to everyone, the sender included',
    )
  } finally {
    await harness.close()
  }
})

test('the flag clears when the differing member comes back in step (T229, §4.5)', async () => {
  const harness = await openRoom(2)
  try {
    const [sam, alex] = harness.clients as [ScriptedClient, ScriptedClient]
    sendReport(sam, 60.0)
    sendReport(alex, 65.0)
    const up = (await sam.next((seen) => seen.type === 'sourceInfo')).frame as SourceInfoFrame
    assert.deepEqual(up.membersWithDifferentSource, [alex.selfId])

    // alex's player now says 60 s - a different mirror, the same length.
    sendReport(sam, 60.0)
    sendReport(alex, 60.0)
    const cleared = (await sam.next((seen) => seen.type === 'sourceInfo')).frame as SourceInfoFrame
    assert.deepEqual(cleared.membersWithDifferentSource, [], 'a copy back in step stops being flagged')
  } finally {
    await harness.close()
  }
})

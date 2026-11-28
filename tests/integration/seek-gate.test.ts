/**
 * Ticket 226: §6.5's ready gate over real sockets.
 *
 * The harness is the sidecar in-library with scripted clients on loopback
 * (`tests/integration/harness.ts`), so what this file proves is the whole
 * round trip the unit test cannot: a seek while both windows are playing pauses
 * the room, every window is asked, and the room starts them together on §6.4's
 * beat — inside ADR-039's quarter second. The second case is §6.5's last line:
 * a window that never answers is waited out at the deadline and the rest of the
 * room starts anyway.
 *
 * The clients here answer the gate by hand: `ScriptedClient` has no page, and
 * "the player reached the seek's target" is the one thing only a real player can
 * say, so the test says it.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import type { Playback, ReadyFrame, StateFrame } from '../../src/shared/protocol.ts'
import { CORRECTION_DEADBAND_SECONDS, GATE_DEADLINE_MS } from '../../src/shared/timing.ts'
import type { ScriptedClient } from '../support/client.ts'
import { settle, startHarness, waitFor } from './harness.ts'

/** Waits for this client's `ready` frame and answers it (§6.5 step 3). */
async function ackGate(client: ScriptedClient, timeoutMs = 3000): Promise<{ frame: ReadyFrame; at: number }> {
  const record = await client.nextOf('ready', timeoutMs)
  client.send({ type: 'readyAck' })
  return { frame: record.frame as ReadyFrame, at: record.at }
}

/** §6.4's release, as this window saw it: a state that says "playing from here, on that beat". */
function releasedAt(playback: Playback, position: number): boolean {
  return playback.playing && Math.abs(playback.position - position) < 0.5
}

test('a seek while both windows play pauses the room and resumes both together (§6.5)', async () => {
  const harness = await startHarness({ clients: 2, duration: 600 })
  try {
    const owner = harness.clients[0] as ScriptedClient
    const guest = harness.clients[1] as ScriptedClient

    const playing = await owner.play(0)
    assert.equal(playing.frame.playback.playing, true, 'the room is playing before the seek')

    const target = 120
    const seek = await owner.seek(target, true)
    const paused = seek.frame.playback
    assert.equal(paused.playing, false, '§6.5 step 2: the room pauses rather than playing now')
    assert.equal(paused.position, target, 'the room sits on the seek target')
    assert.equal(paused.startAt, undefined, 'no beat until the gate releases')

    // Step 2's other half: both windows are asked, and both are owed an answer.
    const [ownerGate, guestGate] = await Promise.all([ackGate(owner), ackGate(guest)])
    assert.deepEqual(ownerGate.frame.waiting.sort(), [owner.selfId, guest.selfId].sort())
    assert.deepEqual(ownerGate.frame.ready, [], 'nobody has answered yet')
    assert.ok(
      Math.abs(ownerGate.frame.deadline - ownerGate.at - GATE_DEADLINE_MS) <= 250,
      'the deadline is §6.5\'s 8 s from the seek, not from the ack',
    )

    // Step 4: everyone answered, so the room starts them on a scheduled beat.
    const [ownerStart, guestStart] = await Promise.all([
      owner.next((frame) => frame.type === 'state' && releasedAt(frame.playback, target)),
      guest.next((frame) => frame.type === 'state' && releasedAt(frame.playback, target)),
    ])
    const release = ownerStart.frame as StateFrame
    assert.equal(typeof release.playback.startAt, 'number', '§6.4: the release carries the beat')
    assert.equal(
      release.playback.startAt,
      (guestStart.frame as StateFrame).playback.startAt,
      'one beat, both windows',
    )

    const startAt = release.playback.startAt as number
    assert.ok(startAt > release.playback.updatedAt - 1, '§5: the position is valid at the beat')

    // Both players hold the scheduled start on a timer, then play from it.
    await waitFor(
      () => owner.player.startFiredAt !== null && guest.player.startFiredAt !== null,
      5000,
      'both windows started on the beat',
    )
    assert.ok((owner.player.startFiredAt as number) >= startAt, 'the owner did not start before the beat')
    assert.ok((guest.player.startFiredAt as number) >= startAt, 'the guest did not start before the beat')

    await settle(300)
    const gap = Math.abs(owner.player.currentTime - guest.player.currentTime)
    assert.ok(
      gap <= CORRECTION_DEADBAND_SECONDS,
      `the two windows are ${gap.toFixed(3)} s apart (ADR-039 allows ${CORRECTION_DEADBAND_SECONDS} s)`,
    )
    // Both are past the seek target and moving: the room really resumed.
    assert.ok(owner.player.currentTime >= target, 'the owner plays on from the seek target')
    assert.ok(guest.player.currentTime >= target, 'the guest plays on from the seek target')
  } finally {
    await harness.close()
  }
})

test('a window that never acks is waited out at the deadline, and the room starts (§6.5 steps 4-5)', async () => {
  const harness = await startHarness({ clients: 3, duration: 600 })
  try {
    const owner = harness.clients[0] as ScriptedClient
    const guest = harness.clients[1] as ScriptedClient
    const silent = harness.clients[2] as ScriptedClient

    await owner.play(0)
    const target = 45
    const seek = await owner.seek(target, true)
    assert.equal(seek.frame.playback.playing, false, 'the room is paused by the gate')

    const [ownerGate, guestGate, silentGate] = await Promise.all([
      ackGate(owner),
      ackGate(guest),
      silent.nextOf('ready'),
    ])
    assert.deepEqual(silentGate.frame.type, 'ready')
    const waiting = (ownerGate.frame as ReadyFrame).waiting
    assert.equal(waiting.length, 3, 'every window is owed an answer when the gate opens')
    assert.deepEqual((guestGate.frame as ReadyFrame).waiting, waiting)
    assert.equal(waiting.includes(silent.selfId), true)

    // The third window never answers. The room must release on the deadline
    // rather than wait for it.
    const release = await owner.next(
      (frame) => frame.type === 'state' && releasedAt(frame.playback, target),
      GATE_DEADLINE_MS + 3000,
    )
    const playback = (release.frame as StateFrame).playback
    assert.equal(playback.playing, true, 'the room started on the deadline, not never')
    assert.equal(typeof playback.startAt, 'number')
    assert.ok(
      release.at >= (ownerGate.frame as ReadyFrame).deadline - 100,
      `released at ${release.at} before the deadline ${(ownerGate.frame as ReadyFrame).deadline}`,
    )

    // The two windows that answered still start together, and the silent one is
    // left to §6.3's ladder rather than holding the room.
    await waitFor(
      () => guest.player.startFiredAt !== null,
      5000,
      'the acking guest started on the release beat',
    )
    await settle(300)
    const gap = Math.abs(owner.player.currentTime - guest.player.currentTime)
    assert.ok(
      gap <= CORRECTION_DEADBAND_SECONDS,
      `the two answering windows are ${gap.toFixed(3)} s apart (ADR-039 allows ${CORRECTION_DEADBAND_SECONDS} s)`,
    )
    const silentPlayback = silent.lastPlayback()
    assert.ok(silentPlayback !== null, 'the silent window was told to start like everyone else')
    assert.equal(silentPlayback.playing, true, 'it is not left stopped by its own silence')
  } finally {
    await harness.close()
  }
})

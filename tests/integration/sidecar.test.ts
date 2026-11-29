import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'

import { findLanIp } from '../../src/server/discovery.ts'
import { createRoom } from '../../src/server/room.ts'
import { attachRoomSocket } from '../../src/server/socket.ts'
import { ROOM_CODE_META } from '../../src/ui/served-code.ts'

// The number-one integration fact of M1's first ticket: the sidecar is startable
// as its own process and its first stdout line is a port the page answers on.
// T6b adds the fixture: the page cannot play what the sidecar does not serve.
const root = fileURLToPath(new URL('../..', import.meta.url))

async function startSidecar(): Promise<{ child: ChildProcess; port: number }> {
  const child = spawn(process.execPath, ['src/server/main.ts'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  const line = await new Promise<string>((resolve, reject) => {
    let buffered = ''
    const timer = setTimeout(() => reject(new Error(`no PORT line; saw ${JSON.stringify(buffered)}`)), 10_000)
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      buffered += chunk
      const end = buffered.indexOf('\n')
      if (end !== -1) {
        clearTimeout(timer)
        resolve(buffered.slice(0, end))
      }
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })

  const match = /^PORT (\d+)$/.exec(line)
  assert.ok(match, `first line was ${JSON.stringify(line)}`)
  return { child, port: Number(match[1]) }
}

test('the sidecar process prints PORT <n> and serves /healthz on that port', async () => {
  const { child, port } = await startSidecar()
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`)
    assert.equal(response.status, 200)
    assert.match(await response.text(), /^\d+\.\d+\.\d+/)
  } finally {
    child.kill()
  }
})

// T05: the bridge the host injects into every frame of the site view is a
// sidecar asset (ADR-038, "nothing of ours runs in it except one bridge
// script"). The served bytes are compared with the file the unit test reads, so
// there is one copy of them.
test('the sidecar serves the frame bridge at /bridge.js, as the file the tests read', async () => {
  const { child, port } = await startSidecar()
  try {
    const response = await fetch(`http://127.0.0.1:${port}/bridge.js`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /^text\/javascript/)
    const served = await response.text()
    const file = readFileSync(new URL('../../src/shared/player-bridge.js', import.meta.url), 'utf8')
    assert.equal(served, file)
    assert.match(served, /playerReport/)
    assert.match(served, /playerEvent/)
  } finally {
    child.kill()
  }
})

// T6b item 1: "served by the sidecar at /fixture". A `<video>` seeks by asking
// for a byte range from a keyframe, so the range response is the ticket's proof
// that a seek to 30 s is a seek and not a full download.
test('the sidecar serves the committed fixture at /fixture, with byte ranges', async () => {
  const { child, port } = await startSidecar()
  try {
    const head = await fetch(`http://127.0.0.1:${port}/fixture`, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-type'), 'video/mp4')
    assert.equal(head.headers.get('accept-ranges'), 'bytes')
    const size = Number(head.headers.get('content-length'))
    assert.ok(size > 0, 'the fixture file is there and has bytes')

    const range = await fetch(`http://127.0.0.1:${port}/fixture`, { headers: { range: 'bytes=0-99' } })
    assert.equal(range.status, 206)
    assert.equal(range.headers.get('content-range'), `bytes 0-99/${size}`)
    const body = new Uint8Array(await range.arrayBuffer())
    assert.equal(body.length, 100)
    assert.equal(String.fromCharCode(...body.slice(4, 8)), 'ftyp', 'these are the mp4’s own bytes')

    // T9a1 replaced the old "suffix is refused" rule: the shared parser answers
    // the tail form (`bytes=-500`) as the last 500 bytes, so one parser has one
    // meaning for every shape a client can send.
    const suffix = await fetch(`http://127.0.0.1:${port}/fixture`, { headers: { range: 'bytes=-500' } })
    assert.equal(suffix.status, 206)
    assert.equal(suffix.headers.get('content-range'), `bytes ${size - 500}-${size - 1}/${size}`)
    assert.equal(suffix.headers.get('content-length'), '500')
  } finally {
    child.kill()
  }
})

/** What `/discovery` answers, as far as this file reads it (T2's start screen). */
interface DiscoveryPayload {
  status?: unknown
  roomCode?: unknown
  invite?: { raw?: string; lanRaw?: string | null } | null
}

async function discoveryOf(port: number): Promise<DiscoveryPayload> {
  const response = await fetch(`http://127.0.0.1:${port}/discovery`)
  assert.equal(response.status, 200, '/discovery answers this machine\'s own window')
  return (await response.json()) as DiscoveryPayload
}

/** Polls an async probe: the promote is a transfer, so there is a moment to wait for. */
async function until<T>(
  probe: () => Promise<T | null>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== null) return value
    if (Date.now() >= deadline) throw new Error(`${label} did not happen within ${timeoutMs}ms`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/**
 * The other app in the room: a real room on a real listener, with its own
 * window seated from loopback first - so the room belongs to *that* app, and
 * the guest seat is a guest (the successor choice excludes the authority's
 * seat). Then this app joins it, hears it, and loses it the way a transfer is
 * actually made (ADR-061).
 */
async function startAuthority(code: string): Promise<{ port: number; close(): Promise<void> }> {
  const server = createServer()
  const wss = attachRoomSocket(server, createRoom(code))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const { port } = server.address() as AddressInfo
  const own = new WebSocket(`ws://127.0.0.1:${port}/`)
  const seated = welcome(own)
  await new Promise<void>((resolve, reject) => {
    own.once('open', () => resolve())
    own.once('error', reject)
  })
  own.send(JSON.stringify({ type: 'hello', code, name: 'host' }))
  await seated
  let closing: Promise<void> | null = null
  return {
    port,
    close: () =>
      (closing ??= (async () => {
        for (const socket of wss.clients) socket.terminate()
        await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())))
      })()),
  }
}

/** The room's answer arriving through the relay: the replica holds the room after this. */
function welcome(socket: WebSocket, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('the room never answered through the relay')),
      timeoutMs,
    )
    socket.on('message', (data: unknown) => {
      let frame: { type?: unknown }
      try {
        frame = JSON.parse(String(data)) as { type?: unknown }
      } catch {
        return
      }
      if (frame.type !== 'welcome') return
      clearTimeout(timer)
      resolve()
    })
  })
}

// T249b: the code this app serves is the room's, not the one it booted with.
//
// A promote moves the room onto the survivor (`restoreRoomInto()`), code
// included, while the start screen's payload was built once from this process's
// own code. So after T249's transfer both windows correctly showed the room's
// invitation while `/discovery`, the served page's `<meta>` and the HTTP gate
// still spoke the old code - and a fresh browser at the survivor's own
// invitation met the gate's page instead of the room.
test('after a promote, the sidecar serves the room\'s own code at every door', async () => {
  const { child, port } = await startSidecar()
  // The transfer is this test's premise, so it is read off the log that says it
  // happened rather than assumed from a wait: a code that "followed" a promote
  // that never ran would prove nothing.
  let output = ''
  child.stdout?.on('data', (chunk: string) => {
    output += chunk
  })
  try {
    assert.ok(port > 0, 'the app answers on its own port')
    // The network verdict is not this ticket's subject; waiting for it makes the
    // two reads below comparable, because only the code may change between them.
    const boot = await until(
      async () => {
        const state = await discoveryOf(port)
        return state.status === 'ready' ? state : null
      },
      20_000,
      'the app\'s own discovery attempt to finish',
    )
    const bootCode = boot.roomCode
    assert.equal(typeof bootCode, 'string', 'the app boots with a code of its own')
    const bootRaw = boot.invite?.raw
    assert.ok(
      typeof bootRaw === 'string' && bootRaw.endsWith(`/join?c=${String(bootCode)}`),
      `the invitation names the code it booted with (${String(bootRaw)})`,
    )

    const roomCode = 'P6UHZC'
    const authority = await startAuthority(roomCode)
    const page = new WebSocket(`ws://127.0.0.1:${port}/?node=127.0.0.1:${authority.port}`)
    const answer = welcome(page)
    try {
      await new Promise<void>((resolve, reject) => {
        page.once('open', () => resolve())
        page.once('error', reject)
      })
      page.send(JSON.stringify({ type: 'hello', code: roomCode, name: 'survivor' }))
      // The room answering through the relay: this app's replica holds the room,
      // which is what §4.4 rule 1 reads a successor off after the link closes.
      await answer

      // §14 row 3 / ADR-016: the app that held the room goes, and the room is
      // this one's - the room's code lands on this app's room with it.
      await authority.close()
      const promoted = await until(
        async () => (/\[node\] promoted /.test(output) ? output : null),
        10_000,
        'the room to move onto this app',
      )
      assert.match(promoted, /\[node\] promoted epoch=1 seat=\S+/, 'the transfer is the one the read follows')

      const moved = await until(
        async () => {
          const state = await discoveryOf(port)
          return state.roomCode === roomCode ? state : null
        },
        10_000,
        'the served code to follow the promote',
      )

      // Door 1: `/discovery` - the code and, with it, the whole invitation.
      assert.equal(moved.roomCode, roomCode, '/discovery answers the room\'s code')
      assert.equal(
        moved.invite?.raw,
        String(bootRaw).replace(String(bootCode), roomCode),
        'the invitation is the same door with the room\'s code in it, not the old one',
      )
      assert.ok(
        moved.invite?.lanRaw?.endsWith(`/join?c=${roomCode}`),
        'the same-network invitation follows the room too',
      )

      // Door 2: the page a stranger's browser is served. Only a caller from
      // another address gets the `<meta>` at all, so this arrives from the LAN.
      const lanIp = findLanIp()
      assert.ok(lanIp, 'this check needs a real second address, because 127.0.0.1 is this machine')
      const invited = await fetch(`http://${lanIp}:${port}/join?c=${roomCode}`)
      assert.equal(invited.status, 200, 'the survivor\'s own invitation opens the room')
      assert.ok(
        (await invited.text()).includes(`<meta name="${ROOM_CODE_META}" content="${roomCode}">`),
        'the served page carries the room\'s code',
      )

      // Door 3: the gate. The code this app booted with is not the room's any
      // more, and a stranger presenting it is refused exactly as before.
      const wrong = await fetch(`http://${lanIp}:${port}/join?c=${String(bootCode)}`)
      assert.equal(wrong.status, 403, 'a code that is not the room\'s is still refused')
      assert.match(await wrong.text(), /Enter the room code/)
    } finally {
      page.close()
    }
  } finally {
    child.kill()
  }
})

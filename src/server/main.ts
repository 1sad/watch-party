import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { portLine } from '../shared/port.ts'
import { newRoomCode } from '../shared/room.ts'
import { createSidecarServer } from './app.ts'
import { discover, findLanIp, releaseMapping } from './discovery.ts'
import type { DiscoveryResult } from './discovery.ts'
import { buildInviteLinks } from './invite.ts'
import type { InviteLinks } from './invite.ts'
import { createRoom } from './room.ts'
import { attachRoomSocket, createRefusalBook } from './socket.ts'

// src/server/main.ts → repo root, which holds package.json and dist/.
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

function readVersion(): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    if (typeof parsed === 'object' && parsed !== null) {
      const version = (parsed as { version?: unknown }).version
      if (typeof version === 'string' && version.length > 0) return version
    }
  } catch {
    // Fall through: a missing or unreadable package.json must not stop the page.
  }
  return '0.0.0'
}

interface StartPayload {
  status: 'pending' | 'ready'
  roomCode: string
  lanIp: string | null
  localPort: number
  result: DiscoveryResult | null
  invite: InviteLinks | null
}

/** What discovery has said so far: the one part of the payload the network moves. */
interface DiscoveredState {
  status: 'pending' | 'ready'
  localPort: number
  result: DiscoveryResult | null
}

// The listener binds every interface: a guest has to reach this, and the
// window still loads it from 127.0.0.1 (ADR-034). One listener, two jobs.
const lanIp = findLanIp()
const roomCode = newRoomCode()
const mapPorts = process.env.WATCHPARTY_NO_MAP !== '1'
const dev = process.env.NODE_ENV !== 'production'

let discovered: DiscoveredState = {
  status: 'pending',
  localPort: 0,
  result: null,
}

// The room lives here and nowhere else (ADR-034): the host reads one port line
// and knows nothing about codes, members or frames. The socket shares the page's
// listener, so the window and a guest dial the same port (T3 item 1).
const room = createRoom(roomCode)

/**
 * The start screen's state, made now rather than stored (T2, T249b). The code
 * is the **room's** (`room.code`), not the one this process booted with: a
 * promote puts the room's own code on it (`restoreRoomInto()`), and an
 * invitation built once at boot would then send every guest to a code the room
 * refuses - the survivor's own window would show one address while `/discovery`,
 * the served page's `<meta>` and the HTTP gate all spoke the old code (§14).
 * So the invitation is rebuilt from the same code, and this is the only place
 * either of them is decided.
 */
function startPayload(): StartPayload {
  const code = room.code
  const result = discovered.result
  return {
    status: discovered.status,
    roomCode: code,
    lanIp,
    localPort: discovered.localPort,
    result,
    invite: buildInviteLinks({
      kind: result?.kind ?? 'upnp_unavailable',
      externalIp: result?.externalIp,
      mappedPort: result?.mappedPort ?? null,
      lanIp,
      localPort: result?.localPort ?? discovered.localPort,
      code,
    }),
  }
}

function log(line: string): void {
  process.stdout.write(`${line}\n`)
}

// T71: one refusal book for both doors. A wrong code presented at `/join?c=`
// and a wrong code sent in a `hello` frame bill the same caller, so a script
// cannot move from one door to the other to start over.
const refusals = createRefusalBook()

const server = createSidecarServer({
  distDir: join(root, 'dist'),
  // T6b's clip stays served for the tests (T9a3 makes it the tests' only
  // consumer: the page no longer opens on it; `/fixture` is one path, nothing
  // more, and `tests/integration/sidecar.test.ts` is what still reads it).
  fixture: join(root, 'tests', 'fixtures', 'fixture.mp4'),
  // T05: `/bridge.js`, the one script of ours the site view runs, in every frame.
  bridge: join(root, 'src', 'shared', 'player-bridge.js'),
  // T9a1: `/media/<id>` streams the one file the owner registered; the id is
  // the only thing a guest's window ever holds.
  media: () => room.media,
  log,
  version: readVersion(),
  start: () => startPayload(),
  retryDiscovery: () => void runDiscovery(),
  refusals,
})

attachRoomSocket(server, room, {
  log,
  refusals,
  // T03 / `spec.md` §4.4: the address this app answers on, so its `hello` can
  // tell the room where its node is. The port is the listener's own and is only
  // assigned inside `listen()` below, which is why this is a function.
  address: () => {
    const port = discovered.localPort
    if (port === 0) return null
    return `${lanIp ?? '127.0.0.1'}:${port}`
  },
  // Dev-only: one line per `state`, so a check can count them in the host log.
  // A production sidecar (`NODE_ENV=production`) passes nothing and logs none.
  debug: dev ? (line) => process.stdout.write(`[dev] ${line}\n`) : undefined,
})

server.on('error', (error: Error) => {
  process.stderr.write(`sidecar: cannot listen: ${error.message}\n`)
  process.exit(1)
})

let discovering = false

async function runDiscovery(): Promise<void> {
  if (discovering) return
  discovering = true
  try {
    // Listen first, then map (T2 Method notes): a mapping that succeeds while
    // the listener is down produces a link that fails for the guest. A re-run
    // forgets the last verdict, so the invitation falls back to the same
    // network while the attempt is out (`startPayload()`).
    discovered = { ...discovered, status: 'pending', result: null }

    const result = await discover({
      localPort: discovered.localPort,
      lanIp,
      map: mapPorts,
    })

    discovered = { status: 'ready', localPort: discovered.localPort, result }

    // T65: the attempt's trace is printed by discovery.ts itself, on stdout,
    // so the shipped build (NODE_ENV=production) records it too. Nothing to
    // repeat behind the `dev` gate here.
  } finally {
    discovering = false
  }
}

server.listen(0, '0.0.0.0', () => {
  const address = server.address()
  if (address === null || typeof address === 'string') {
    process.stderr.write('sidecar: listening but no port\n')
    process.exit(1)
  }

  discovered = { ...discovered, localPort: address.port }
  // The host parses exactly this line, and nothing else, from stdout.
  process.stdout.write(`${portLine(address.port)}\n`)
  // T9a3: file mode's opening state, said once after the PORT line (which must
  // stay first) so a check can tell "no file yet" from "the pick never
  // happened". A fresh window shows the picker and plays nothing; the T6b
  // fixture is served for the tests only, never opened by the page any more.
  log('[media] none set - the room opens with no file')
  void runDiscovery()
})

// T66b: the room's mapping is taken down when this process stops, so a
// participant's router does not keep the port open (ADR-045). The host kills
// the sidecar's tree without a signal, which is why the mapping also carries a
// lease; these are the paths where there is time to undo it.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) {
  process.once(signal, () => {
    void releaseMapping().finally(() => process.exit(0))
  })
}

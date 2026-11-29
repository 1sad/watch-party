/**
 * Ticket 221b3: an idle page's dead ports come back on a reason, not on a timer.
 *
 * Fault (ticket 224c, 2026-11-28): with the add-on on a fixture page the MV3
 * worker went to sleep, and after that a page's and a frame's ports were dead
 * with nothing to re-open them - only a Join press did - so the panel and the
 * film stayed inert until the page was reloaded. §10.2's rule ("never hold state
 * only in memory, reconnect on wake", D11) is the rule this breaks: the page
 * looked joined while it heard nothing.
 *
 * The trigger chosen here is a **reason**, never a timer. The page re-opens its
 * port when it has something to send - the film's own §5 report, a person's
 * press, the page's own fullscreen, someone coming back to the tab (`wake`) -
 * and each reason opens a port only when there is none. A paused page with
 * nothing to say therefore stays quiet, which is the phone's battery rule the
 * ticket names: no poll for a tab nobody is looking at.
 *
 * Everything below is asked without a browser: the bridge takes a stand-in
 * `chrome.runtime`, the report sender takes still timers, and the only page
 * globals the claim path reads (`document`, `window`, `location`) are the three
 * lines `installPage` stubs. What a woken worker then sends back - the view, the
 * pin, the panel's home, the room's playback - is the background's connect path
 * (T215/T220/T223/T224c) and is covered by those tickets' own cases.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { connectRoom, DOCUMENT_TOKEN, type ChromeRuntime } from '../../extension/src/content.ts'
import { ReportSender, type VideoLike } from '../../extension/src/report.ts'
import {
  followRoomPage,
  handleTabRequest,
  type RoomControl,
  type TabDeps,
  type TabsLike,
} from '../../extension/src/background.ts'
import {
  JOINED_TAB_KEY,
  joinedTabOf,
  PENDING_JOIN_KEY,
  pendingJoinOf,
  type AddonStore,
  type Timers,
} from '../../extension/src/room.ts'
import { readJoinLink, type JoinTarget } from '../../src/ui/join.ts'

const ROOM = 'https://fixture.test/probe.html?playerFrame=rewrite'
const FILM = 'https://cdn.test/film.mp4'

/** A port the test can kill the way the engine kills one with its worker. */
class FakePort {
  readonly name: string
  readonly posted: unknown[] = []
  private readonly messages: Array<(message: unknown) => void> = []
  private readonly disconnects: Array<() => void> = []
  private dead = false

  constructor(name: string) {
    this.name = name
  }

  postMessage(message: unknown): void {
    // Chrome throws on a port whose other end is gone; the bridge must not read
    // that as an open port, so the stand-in throws the same way.
    if (this.dead) throw new Error('Attempting to use a disconnected port object')
    this.posted.push(message)
  }

  onMessage = {
    addListener: (listener: (message: unknown) => void): void => {
      this.messages.push(listener)
    },
  }

  onDisconnect = {
    addListener: (listener: () => void): void => {
      this.disconnects.push(listener)
    },
  }

  /** The worker was stopped (§10.2): the port dies and the page hears it. */
  kill(): void {
    if (this.dead) return
    this.dead = true
    for (const listener of this.disconnects) listener()
  }

  hear(message: unknown): void {
    for (const listener of this.messages) listener(message)
  }
}

/** A `chrome.runtime` that records every port opened, and nothing else. */
function fakeRuntime(): { runtime: ChromeRuntime; opened: FakePort[] } {
  const opened: FakePort[] = []
  const runtime: ChromeRuntime = {
    connect: (info: { name: string }): FakePort => {
      const port = new FakePort(info.name)
      opened.push(port)
      return port
    },
  }
  return { runtime, opened }
}

/** Still timers: the cadence is not what this file is measuring. */
function stillTimers(): Timers {
  return {
    every: (): unknown => 0,
    after: (): unknown => 0,
    cancel: (): void => {},
  }
}

/** A film that plays when the test says so. */
function film(): VideoLike {
  return {
    currentTime: 12,
    playbackRate: 1,
    readyState: 4,
    paused: false,
    buffered: { length: 1, end: (): number => 40 },
  }
}

/**
 * The three page globals `reportPanelHome` reads on the way to a claim
 * (`document.fullscreenElement`, `window.top`, `location.href`). Nothing here is
 * a rendered document: the claim is the only DOM-touching path in this file.
 */
function installPage(): void {
  const globals = globalThis as Record<string, unknown>
  globals.document = {
    fullscreenElement: null,
    documentElement: { dataset: {} },
    visibilityState: 'visible',
    addEventListener: (): void => {},
  }
  globals.location = { href: ROOM }
  const win: Record<string, unknown> = {}
  win.top = win
  globals.window = win
}

/** This document's fullscreen claim, as the background reads it (T223). */
function claimOf(port: FakePort): Record<string, unknown> {
  const claim = port.posted.find((message) => (message as { type?: string }).type === 'fullscreen')
  assert.notEqual(claim, undefined, 'the woken port is told this document again')
  return claim as Record<string, unknown>
}

test('a dead port stays dead until the page has something to send, then comes back once (T221b3)', () => {
  installPage()
  const { runtime, opened } = fakeRuntime()
  const video = film()
  const sender = new ReportSender({ find: (): VideoLike => video, timers: stillTimers() })
  connectRoom({ panel: () => null, sender, obey: null }, runtime)

  // A page that loads opens its port, and its claim goes with it (T223).
  assert.equal(opened.length, 1)
  assert.equal(claimOf(opened[0]).token, DOCUMENT_TOKEN)

  // The worker is stopped. Nothing opens on its own: no timer, no eager
  // reconnect - that is the poll the ticket refuses to add.
  opened[0].kill()
  assert.equal(opened.length, 1)

  // A paused film has nothing to report, so a beat sends nothing and the page
  // stays quiet. This is the tab nobody is looking at.
  video.paused = true
  sender.setRtt(12)
  sender.setFilm({ src: FILM })
  assert.equal(sender.tick(), null)
  assert.equal(opened.length, 1, 'nothing to say is not a reason to wake the worker')

  // The film plays: its next report is the reason. The re-open is once, the
  // report travels on the new port, and the claim comes again because a woken
  // worker has forgotten which document holds the fullscreen element.
  video.paused = false
  assert.equal(sender.tick()?.position, 12)
  assert.equal(opened.length, 2)
  const report = opened[1].posted.find((message) => (message as { type?: string }).type === 'report')
  assert.deepEqual(report, {
    type: 'report',
    frame: { type: 'report', position: 12, readyState: 4, buffered: 40, rate: 1, rtt: 12 },
  })
  assert.equal(claimOf(opened[1]).href, ROOM)
  assert.equal(claimOf(opened[1]).top, true, 'the top document is still the top document')
  // The dead port is not written to again.
  assert.equal(opened[0].posted.length, 1)

  // And the next beat finds a port already open: one re-open per wake, not a
  // reconnect on every beat.
  sender.tick()
  assert.equal(opened.length, 2)
})

test('a reason opens one port and only one, whatever asks (T221b3)', () => {
  installPage()
  const { runtime, opened } = fakeRuntime()
  const bridge = connectRoom({ panel: () => null, sender: null, obey: null }, runtime)
  assert.equal(opened.length, 1)

  // While a port is open, the page's own reasons cost nothing.
  bridge.wake()
  bridge.wake()
  assert.equal(opened.length, 1)

  // Coming back to a tab or a page's own fullscreen is a reason - and one port,
  // however many reasons arrive before the worker answers.
  opened[0].kill()
  bridge.wake()
  assert.equal(opened.length, 2)
  bridge.wake()
  assert.equal(opened.length, 2)
})

test('a browser that cannot open a port is not an error, and not a loop (T221b3)', () => {
  installPage()
  let attempts = 0
  const runtime: ChromeRuntime = {
    connect: (): never => {
      attempts += 1
      // What Chrome throws once the add-on has been reloaded under the page.
      throw new Error('Extension context invalidated.')
    },
  }
  const bridge = connectRoom({ panel: () => null, sender: null, obey: null }, runtime)
  assert.equal(attempts, 1)
  // Each reason tries once and gives up: nothing here retries itself.
  bridge.wake()
  bridge.wake()
  assert.equal(attempts, 3)
})

test('a bridge with no runtime is a page without the add-on: wake does nothing (T221b3)', () => {
  installPage()
  const bridge = connectRoom({ panel: () => null, sender: null, obey: null }, null)
  bridge.wake()
  assert.equal(typeof bridge.wake, 'function')
})

/**
 * T257 / D3: the background's side of a wake. A worker woken by a verb has no
 * port, no page and no memory - what it answers from is `chrome.storage.session`,
 * which is why the joined tab lives there and the room's address stays in `local`
 * (§10.2). The verb below arrives on `runtime.sendMessage`, which is the path a
 * sleeping worker comes back on (T215).
 */
function area(entries: Record<string, unknown> = {}): {
  data: Map<string, unknown>
  store: AddonStore
} {
  const data = new Map<string, unknown>(Object.entries(entries))
  return {
    data,
    store: {
      get: async (key: string): Promise<unknown> => data.get(key),
      set: async (key: string, value: unknown): Promise<void> => {
        data.set(key, value)
      },
      remove: async (key: string): Promise<void> => {
        data.delete(key)
      },
    },
  }
}

test('a woken worker knows the room\'s tab from storage, with no port open (T257)', async () => {
  const SITE = 'http://10.0.0.9:8123/*'
  const local = area()
  const session = area({ [JOINED_TAB_KEY]: { tabId: 7, sitePattern: SITE } })
  // Nothing else: no port, no room client, no `chrome.scripting` - a worker that
  // has just been started by the message it is answering.
  const deps: TabDeps = {
    local: local.store,
    session: session.store,
    scripting: null,
    permissions: null,
    family: 'chrome',
  }
  const untouched: RoomControl = {
    join: (): void => assert.fail('a question about the joined tab joins nothing'),
    leave: (): void => assert.fail('a question about the joined tab ends nothing'),
  }

  assert.deepEqual(await handleTabRequest({ type: 'isJoinedTab', tabId: 7 }, deps, untouched), {
    ok: true,
    joined: true,
  })
  assert.deepEqual(await handleTabRequest({ type: 'isJoinedTab', tabId: 8 }, deps, untouched), {
    ok: true,
    joined: false,
  })

  // And a Join pressed on that woken worker lands: the pending record is written
  // before the browser is asked, so a card the browser closes at its prompt would
  // leave a join the next event can still finish (D2).
  const room = { joins: 0, join: (): void => { room.joins += 1 }, leave: (): void => {} }
  const invitation = readJoinLink('http://10.0.0.9:8123/join?c=ABC234')
  assert.equal(invitation.kind, 'target')
  const target = invitation.kind === 'target' ? invitation.target : ({} as JoinTarget)
  assert.deepEqual(await handleTabRequest({ type: 'join', target, name: 'Ana', tabId: 9 }, deps, room), {
    ok: true,
  })
  assert.equal(room.joins, 1, 'the room is joined by the message alone')
  assert.deepEqual(pendingJoinOf(session.data.get(PENDING_JOIN_KEY)), {
    invitation: 'http://10.0.0.9:8123/join?c=ABC234',
    tabId: 9,
  })
  // No `chrome.permissions` here, so nothing is granted and nothing is completed:
  // the one joined tab is still the one this worker woke up with.
  assert.deepEqual(joinedTabOf(session.data.get(JOINED_TAB_KEY)), { tabId: 7, sitePattern: SITE })
})

/** `chrome.tabs`, as the wake path uses it: an address per tab, every move recorded (T261). */
class RecordingTabs implements TabsLike {
  readonly here: Record<number, string>
  readonly updated: Array<{ tabId: number; url: string }> = []

  constructor(here: Record<number, string>) {
    this.here = here
  }

  async get(tabId: number): Promise<{ url?: string } | undefined> {
    const url = this.here[tabId]
    return url === undefined ? undefined : { url }
  }

  async update(tabId: number, properties: { url: string }): Promise<unknown> {
    this.updated.push({ tabId, url: properties.url })
    this.here[tabId] = properties.url
    return undefined
  }
}

/**
 * T261 / D3: which tab the room's page follows. The record in
 * `chrome.storage.session` is the only answer, and it is read at the moment of
 * following (`followRoomPage`, which `applyRoomEvent`'s `page` case and
 * `restoreRoom`'s ending both use) - never the tabs this worker happens to have
 * ports in, which is what a woken worker has none of and an old site's leftover
 * tab would have supplied.
 */
test('a woken worker follows the stored joined tab, and no tab it only holds a port in (T261)', async () => {
  const SITE = 'http://10.0.0.9:8123/*'
  const PAGE = 'https://fixture.test/watch?v=1'
  const ELSEWHERE = 'https://fixture.test/elsewhere'
  // What a worker that went to sleep and woke up holds: storage, and no memory.
  const local = area()
  const session = area({ [JOINED_TAB_KEY]: { tabId: 7, sitePattern: SITE } })
  const deps: TabDeps = {
    local: local.store,
    session: session.store,
    scripting: null,
    permissions: null,
    family: 'chrome',
  }

  // Tab 7 is the room's, as the record says. Tab 8 is the tab the room's page
  // used to be followed to as well - a tab this add-on had a port in - and the
  // record names only one tab, so tab 8 is not moved.
  const tabs = new RecordingTabs({ 7: ELSEWHERE, 8: ELSEWHERE })
  await followRoomPage(PAGE, deps, tabs, new Map())
  assert.deepEqual(tabs.updated.map((one) => one.tabId), [7])
  assert.equal(tabs.here[8], ELSEWHERE, 'a tab that only holds a port is left alone')

  // A worker woken with no joined record follows nothing at all, whatever the tab
  // it lives in is showing.
  const blank = area()
  const nothing: TabDeps = { ...deps, session: blank.store }
  const none = new RecordingTabs({ 7: ELSEWHERE, 8: ELSEWHERE })
  await followRoomPage(PAGE, nothing, none, new Map())
  assert.deepEqual(none.updated, [])
})

/**
 * The add-on's background (T205, T208).
 *
 * D3: the background owns the room - the socket and the stored seat - because
 * the tab navigates and a page's own lifecycle must not take the room away. The
 * socket itself is `room.ts`; this file is the half that talks to pages and
 * keeps the one view they are painted from.
 *
 * The bridge is a long-lived `Port` per page (D3, `chrome.runtime.connect`),
 * carrying three verbs from the page - join, say something, report (T209) - and
 * the whole `RoomView` back on every change. A page that loads into a room
 * already joined is painted from that same view, which is what makes a reload
 * keep the room.
 *
 * The safety claim this ticket makes: the add-on dials only the address the
 * friend pasted (`isJoinTarget` refuses anything the parser would not build),
 * sends only `hello`, `ping`, `chat` and `report`, and stores the seat's four
 * values, the room's address and the clock's offset - nothing else leaves the
 * machine. A `report` is a measurement the sidecar cannot move the room with,
 * and the five numbers are copied out of the page's frame one by one
 * (`sanitiseReport`).
 *
 * T215 / D11: §10.2 says the worker is stopped after ~30 s of no events, so
 * this file may not hold the room only in memory. Two repairs:
 *
 *   - `restore()` rebuilds the room from storage alone when the worker wakes to a
 *     page (a port connects, a page loads) - the seat carries the address, and
 *     `seatTarget` is the dial instruction. That is what lets a reload, or 218's
 *     navigation, come back with nobody pressing anything.
 *   - A Join no longer depends on the long-lived port: it arrives as
 *     `runtime.sendMessage`, which starts a stopped worker, and the answer is
 *     sent back to the panel, so a press either works or says why not. The port
 *     still carries views and reports; the page reopens it when it needs it.
 */
import {
  chromeStore,
  memoryStore,
  RoomClient,
  SEAT_KEY,
  seatTarget,
  storedSeat,
  type AddonStore,
  type RoomEvent,
} from './room.ts'
import {
  emptyView,
  isJoinTarget,
  reportsMessage,
  roomFrameMessage,
  ROOM_PORT,
  VIEW_CHAT_MAX,
  viewMessage,
  type RoomRequest,
  type RoomView,
  type RoomViewMessage,
} from './bridge.ts'
import { sanitiseReport } from './report.ts'
import type { ChatMessage, WireMember } from '../../src/shared/protocol.ts'
import { emptyEstimate } from '../../src/shared/timing.ts'
import { UNREADABLE_LINK, type JoinTarget } from '../../src/ui/join.ts'

/** The bits of a `chrome.runtime.Port` this file uses. */
interface PortLike {
  name: string
  postMessage(message: unknown): void
  onMessage: { addListener(listener: (message: unknown) => void): void }
  onDisconnect: { addListener(listener: () => void): void }
}

/** The bits of `chrome.runtime` this file uses. */
interface RuntimeLike {
  onConnect: { addListener(listener: (port: PortLike) => void): void }
  /** T215: the wake path a Join takes when no port is open. */
  onMessage: {
    addListener(
      listener: (message: unknown, from: unknown, answer: (reply: unknown) => void) => boolean | void,
    ): void
  }
}

const runtime = (globalThis as { chrome?: { runtime?: RuntimeLike } }).chrome?.runtime ?? null

/** The one room this background holds, and the one view its pages are painted from. */
let client: RoomClient | null = null
let view: RoomView = emptyView()
const ports = new Set<PortLike>()

/** The add-on's own storage; a session without it keeps the seat while it runs. */
let store: AddonStore | null = null

function addonStore(): AddonStore {
  if (store === null) store = chromeStore() ?? memoryStore()
  return store
}

/**
 * One message as the panel's list shows it. A system line names no one - it is
 * one sentence about the room - so its `who` is empty and the sentence is the
 * whole line, exactly as the app's own log reads.
 */
export function viewForChat(message: ChatMessage): RoomViewMessage {
  return { who: message.kind === 'user' ? message.name : '', text: message.text }
}

/** Paint every page that is listening. One value, so no page can disagree. */
function publish(): void {
  sendToPorts(viewMessage(view))
}

/**
 * T209's second value: how many report frames went on the wire, and the clock's
 * last answer. The top document writes the first into
 * `dataset.wpAddonSent` (a read, not an argument) and the elected frame's
 * sender takes the second as its `rtt`.
 */
function publishReports(): void {
  sendToPorts(reportsMessage(client?.reportsSent ?? 0, client !== null && client.answered ? client.rtt : null))
}

function sendToPorts(message: unknown): void {
  for (const port of ports) {
    try {
      port.postMessage(message)
    } catch {
      // A page that went away mid-write: its own disconnect listener removes it.
      ports.delete(port)
    }
  }
}

/**
 * How many people the room shows as here: the same reading the app's own chat
 * heading shows (`present` in `src/ui/App.svelte` filters `offline`), so the
 * panel's number and the app's cannot disagree about the evening.
 */
export function presentCount(members: WireMember[]): number {
  return members.filter((member) => member.status !== 'offline').length
}

/** Fold one room event into the view and send it out. */
export function applyRoomEvent(event: RoomEvent): void {
  switch (event.type) {
    case 'seated':
      view = {
        joined: true,
        code: event.code,
        memberCount: presentCount(event.members),
        messages: event.chat.map(viewForChat).slice(-VIEW_CHAT_MAX),
        sentence: null,
      }
      break
    case 'members':
      view = { ...view, memberCount: presentCount(event.members) }
      break
    case 'chat':
      view = { ...view, messages: [...view.messages, viewForChat(event.message)].slice(-VIEW_CHAT_MAX) }
      break
    case 'clock':
      // Not a change to the view: the page's sender needs the round trip, and
      // nothing the panel shows depends on it.
      publishReports()
      return
    case 'state':
    case 'nudge':
      // 210: the room's decision goes to the pages untouched, with the clock
      // estimate it must be read against. Every frame of every page hears it and
      // only the one holding the elected film acts (`content.ts`), so the relay
      // needs no idea which frame that is.
      sendToPorts(roomFrameMessage(event.frame, client?.clock ?? emptyEstimate()))
      return
    case 'refused':
      // A bad_room is not a member: nothing is seated, and the panel keeps the
      // app's own sentence beside the join box it came from.
      view = event.code === 'bad_room'
        ? { ...view, joined: false, memberCount: 0, sentence: event.sentence }
        : { ...view, sentence: event.sentence }
      break
    case 'lost':
      view = { ...view, joined: false, memberCount: 0, sentence: event.sentence }
      break
  }
  publish()
}

/** Join a room, replacing whatever this background held before. */
export function joinRoom(target: JoinTarget, name: string): void {
  client?.stop()
  client = new RoomClient({
    target,
    name: name.trim() === '' ? null : name.trim(),
    store: addonStore(),
    onEvent: applyRoomEvent,
  })
  view = { ...emptyView(), code: target.code }
  publish()
  publishReports()
  void client.start()
}

/**
 * The room this add-on was last in, rebuilt from storage alone (T215). A woken
 * worker has no page, no port and no client - the seat is the whole memory. The
 * address is read back through the app's own parser (`seatTarget`), so nothing
 * here re-types what an address means. Null when there is no seat to dial.
 */
export async function storedRoom(
  store: AddonStore,
): Promise<{ target: JoinTarget; name: string | null; code: string } | null> {
  const seat = storedSeat(await store.get(SEAT_KEY))
  if (seat === null) return null
  const target = seatTarget(seat)
  if (target === null) return null
  return { target, name: seat.name, code: seat.code }
}

/** One restore at a time: a page loads with several frames, and each connects. */
let restoring: Promise<void> | null = null

/**
 * Rebuild the room from storage when the worker wakes with nothing in memory
 * (§10.2's "never hold state only in memory"). The view is painted from the
 * seat before the room answers, so a page that woke the worker shows the room it
 * is in rather than an empty join box - and the member count fills in with the
 * `welcome`.
 */
export async function restoreRoom(): Promise<void> {
  if (client !== null) return
  if (restoring !== null) return restoring
  restoring = (async (): Promise<void> => {
    try {
      const parked = await storedRoom(addonStore())
      if (parked === null || client !== null) return
      const restored = new RoomClient({
        target: parked.target,
        name: parked.name,
        store: addonStore(),
        onEvent: applyRoomEvent,
      })
      client = restored
      view = { joined: true, code: parked.code, memberCount: 0, messages: [], sentence: null }
      publish()
      publishReports()
      await restored.start()
      // A Join landed while this was dialling: the person's room wins.
      if (client !== restored) restored.stop()
    } finally {
      restoring = null
    }
  })()
  return restoring
}

/** What a Join answers: whether the worker took it, and why not when it did not. */
export interface RoomAnswer {
  ok: boolean
  sentence?: string
}

/**
 * What a page may ask for, and the answer when the ask was a Join. Anything
 * else is ignored, like an unknown frame.
 */
export function handleRequest(message: unknown): RoomAnswer | null {
  if (typeof message !== 'object' || message === null) return null
  const request = message as RoomRequest
  if (request.type === 'join') {
    if (!isJoinTarget(request.target)) return { ok: false, sentence: UNREADABLE_LINK }
    const name = typeof request.name === 'string' ? request.name : ''
    joinRoom(request.target, name)
    return { ok: true }
  }
  if (request.type === 'chat' && typeof request.text === 'string') client?.sendChat(request.text)
  if (request.type === 'report') {
    // The five numbers and nothing else: a page cannot reach the room through
    // this path with anything but a measurement (T209's Safety line).
    const frame = sanitiseReport(request.frame)
    if (frame === null) return null
    if (client?.sendReport(frame) === true) publishReports()
  }
  return null
}

// Registered at the top level so a woken service worker answers a connecting
// page in the same tick: the port itself is what starts a stopped worker
// (§10.2), and `restoreRoom` then builds the room from storage (T215).
runtime?.onConnect.addListener((port: PortLike) => {
  if (port.name !== ROOM_PORT) return
  ports.add(port)
  port.onDisconnect.addListener(() => {
    ports.delete(port)
  })
  // The answer a port request carries is not sent anywhere: the panel is painted
  // from the view, which one shape serves for every change.
  port.onMessage.addListener((message: unknown) => {
    handleRequest(message)
  })
  try {
    port.postMessage(viewMessage(view))
    port.postMessage(reportsMessage(client?.reportsSent ?? 0, client !== null && client.answered ? client.rtt : null))
  } catch {
    ports.delete(port)
  }
  // A page that just loaded is a page that was not in a room yet, as far as this
  // worker remembers: rebuild it, and paint the room before the room answers.
  void restoreRoom()
})

// T215: the Join path that does not depend on a live port. `sendMessage` starts
// a stopped worker, and the panel is told whether the worker took the press -
// a press that can do nothing must not look like one that worked (D11).
runtime?.onMessage.addListener((message: unknown, _from: unknown, answer: (reply: unknown) => void) => {
  const reply = handleRequest(message)
  if (reply === null) return false
  answer(reply)
  return false
})

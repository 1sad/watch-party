/**
 * The page-to-background vocabulary (T208).
 *
 * D3 splits the add-on in two: the background holds the room, the page holds
 * the panel. What crosses between them is here and nowhere else, so the page's
 * bundle never carries the socket code and the background never needs the panel.
 *
 * A page opens one long-lived `Port` named `ROOM_PORT`, sends three verbs - join,
 * say something, hand over a report - and receives the whole `RoomView` on every
 * change, the report count, (T210) the room's own `state`/`nudge` frames to
 * obey, and (T220) the snapshot a join carries. One view rather than a diff: a
 * page that has just loaded into a room and a page that has been in it for an
 * hour are painted from the same value.
 *
 * This module has no DOM and no `chrome` call, so `node --test` imports it (D2).
 */
import type {
  NudgeFrame,
  Playback,
  ReportFrame,
  StateFrame,
} from '../../src/shared/protocol.ts'
import { GATE_READY_STATE, type OffsetEstimate } from '../../src/shared/timing.ts'
import type { JoinTarget } from '../../src/ui/join.ts'
import type { SiteFamily } from './permission.ts'

/** The port the panel opens to the background. One name, both halves. */
export const ROOM_PORT = 'wpAddonRoom'

/** How many messages the background hands the panel. The panel keeps 50 too. */
export const VIEW_CHAT_MAX = 50

/** One message in the panel's list: who said it, and what. */
export interface RoomViewMessage {
  who: string
  text: string
}

/**
 * T265 / D2: the page the room is watching, as the background knows it.
 *
 * `url` is the room's own address in the form a tab is sent to, and `title` is
 * the browser's own name for it - which a browser gives only for a tab the
 * add-on holds that site's grant for (T259's report: a tab's address and its
 * title are hidden until then). So a card that has a title has a grant, and a
 * card that does not have the address and the site's name, which is what its
 * "Watch on <site>" row needs. The card cannot read a tab's address itself for
 * the same reason; this value is how it is told.
 */
export interface RoomPage {
  url: string
  title: string | null
}

/**
 * What the background knows, as the panel shows it: whether there is a room,
 * which one, how many are in it, its messages, the page it is watching, and the
 * last refusal in the app's own sentence.
 */
export interface RoomView {
  joined: boolean
  code: string | null
  memberCount: number
  messages: RoomViewMessage[]
  /** The page the room is watching (T265), or null - a file room, or none yet. */
  page: RoomPage | null
  sentence: string | null
}

/** Nothing joined, nothing shown. */
export function emptyView(): RoomView {
  return { joined: false, code: null, memberCount: 0, messages: [], page: null, sentence: null }
}

/** The one shape a view travels in, so the page can tell it from a stranger's message. */
export const VIEW_KIND = 'wpAddonRoom:view'

export interface ViewMessage {
  kind: typeof VIEW_KIND
  view: RoomView
}

export function viewMessage(view: RoomView): ViewMessage {
  return { kind: VIEW_KIND, view }
}

export function isViewMessage(message: unknown): message is ViewMessage {
  if (typeof message !== 'object' || message === null) return false
  const frame = message as { kind?: unknown; view?: unknown }
  if (frame.kind !== VIEW_KIND || typeof frame.view !== 'object' || frame.view === null) return false
  const view = frame.view as Partial<RoomView>
  return typeof view.joined === 'boolean' && Array.isArray(view.messages)
}

/**
 * What a page asks the background to do. Three verbs: join the room, say
 * something, and (T209) hand over one `report` frame the page's own sender
 * built. The report is a measurement - it cannot move the room - and the
 * background copies its five numbers and nothing else (`sanitiseReport`).
 *
 * T223 adds the fourth, which is not a room verb at all: one frame's word on
 * whether this document owns the fullscreen element, and (in the top document)
 * whether that element is a frame - so the background can name the one document
 * that draws the panel (ADR-059). T224c adds the fifth with the same shape: the
 * panel's pin, which is the session's rather than one document's. T233 adds the
 * sixth: the player's word on §6.5's gate, which is the only ack the room takes.
 */
export type RoomRequest =
  /**
   * T257 / D3: the card's join, and the tab the room belongs to. The tab id is
   * the card's own (`chrome.tabs.query`), because a popup has no page to read one
   * from - and the boundary this phase draws is that tab, not the origin (D3:
   * permissions are per origin, so the boundary has to be code).
   *
   * Optional only for the panel's old join box, which a content script sends and
   * which cannot name a tab; D4 removes it with the card (T259). Until then the
   * background refuses that join in words rather than guessing whose room it is.
   */
  | { type: 'join'; target: JoinTarget; name: string; tabId?: number }
  | { type: 'chat'; text: string }
  | { type: 'report'; frame: ReportFrame }
  /**
   * T233 / §6.5 step 3: this document's elected player is on the gate's seek and
   * can play it (`readyState >= GATE_READY_STATE`). The background turns it into
   * the one `readyAck` the socket sends for that gate; an offer for a gate that
   * is not open - or already answered - is dropped.
   */
  | { type: 'gateReady' }
  | {
    type: 'fullscreen'
    token: string
    /** This document's own address, so the top document's word can name it. */
    href: string
    /** Whether this claim comes from the top document, which is the only one that can name a frame. */
    top: boolean
    owns: boolean
    /** The address of the frame the fullscreen element is; the top document only. */
    frame: string | null
  }
  /**
   * T224c: the pin, as one document pressed it. ADR-059 says the toggle chooses
   * for **the session**, and the top document and a fullscreen frame cannot talk
   * to each other (D3), so the press travels here and the background answers
   * every document with one value (`PIN_KIND` below).
   */
  | { type: 'pin'; pinned: boolean }
  /**
   * T257 / D3: is the tab that asked the room's own? The answer is read from
   * storage every time (`chrome.storage.session`), so a worker that woke with
   * nothing in memory answers exactly as one that never slept, and a tab that is
   * not the joined tab is answered `false` - nothing else comes back to it.
   */
  | { type: 'isJoinedTab'; tabId: number }
  /**
   * T257 / R62: Leave, from the joined tab. It ends the room, forgets the joined
   * tab, unregisters the site's content script and drops the site's grant. A
   * Leave naming another tab does nothing at all: a verb naming a tab that is not
   * the room's gets nothing back (D3).
   */
  | { type: 'leave'; tabId: number }
  /**
   * T265 / D2: the card's **Watch on &lt;site&gt;** row. The card has already
   * asked the browser for that one origin (`permission.ts`, because only an
   * extension page may), so this verb is the half after the grant: switch the
   * add-on on for that site and take the **joined** tab to the page the room is
   * watching. `url` is the page as the card read it from this background's own
   * view; the background uses it only when a woken worker holds no room page.
   */
  | { type: 'switchSite'; tabId?: number; url: string }
  /**
   * T270 / ADR-065 (amended): the card's **short read of the room's own state**,
   * between the pending join and the browser's one prompt. A Join asks for the
   * invitation's origin and the origin of the page the room is watching in the same
   * call, and only the background knows that page - the room's `welcome` snapshot
   * carries it, and a card cannot read a tab's address before it holds the site.
   *
   * The answer is one `RoomPage` (`{ url, title }`), or `page: null` for a room
   * watching nothing and for a room that has not answered within the read's short
   * deadline. A read that finds nothing is not a failed Join: the press asks for the
   * invitation's origin alone, exactly as D2's first draft did.
   */
  | { type: 'roomPage'; tabId?: number }

/** The verbs that name a tab (T257, T265, T270), so a listener can tell them from the rest. */
export type TabRequest = Extract<
  RoomRequest,
  { type: 'join' | 'isJoinedTab' | 'leave' | 'switchSite' | 'roomPage' }
>

/**
 * Whether a message is one of the tab verbs. The two listeners in `background.ts`
 * need this before they know which of them answers: the tab verbs read and write
 * storage, so they answer later, and the port must stay open until they do.
 */
export function isTabRequest(message: unknown): message is TabRequest {
  if (typeof message !== 'object' || message === null) return false
  const type = (message as { type?: unknown }).type
  return (
    type === 'join' ||
    type === 'isJoinedTab' ||
    type === 'leave' ||
    type === 'switchSite' ||
    type === 'roomPage'
  )
}

/**
 * The one match pattern for a page's origin (T265 / D2), or null when the address
 * is not a site a browser can hold a grant for.
 *
 * It is the same grammar `permission.ts` builds for an invitation and it lives
 * here because the two take different things: that one reads the room's own
 * invitation (the app's parser's answer), and this one reads the page the room is
 * watching, which is a site's own address and no invitation at all. Chrome keeps
 * the port, Firefox drops it (bug 1362809 - `permission.ts` cites it), and
 * neither ever widens past the origin: one pattern, never `<all_urls>`.
 */
export function pageSite(
  url: string,
  family: SiteFamily,
): { pattern: string; origin: string; site: string } | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (parsed.hostname === '') return null
  // `host` keeps the port and `hostname` does not; that is the whole difference.
  const site = family === 'firefox' ? parsed.hostname : parsed.host
  const origin = `${parsed.protocol}//${site}`
  return { pattern: `${origin}/*`, origin, site }
}

/**
 * §6.5's gate, as the background asks the page and the page answers it (T233).
 *
 * The ack has to come from the player, and the module that owns the socket
 * (`room.ts`) has none - it has a socket and a clock (D3). So a `ready` frame
 * becomes this message on every page, and the one frame holding the elected
 * element answers through `GateAnswer` below. A page that cannot read a player
 * answers nothing, and the room's own 8 s deadline releases the gate.
 */
export const GATE_KIND = 'wpAddonRoom:gate'

export interface GateMessage {
  kind: typeof GATE_KIND
}

export function gateMessage(): GateMessage {
  return { kind: GATE_KIND }
}

export function isGateMessage(message: unknown): message is GateMessage {
  if (typeof message !== 'object' || message === null) return false
  return (message as { kind?: unknown }).kind === GATE_KIND
}

/**
 * The page's own answer to §6.5's gate (T233): one ack per gate, and none until
 * the elected player can play the seek. `GATE_READY_STATE` is the app's one
 * number for "can play it" (`src/shared/timing.ts`), imported rather than
 * re-typed, so the add-on and the app's two players cannot disagree.
 *
 * `asked()` on every `ready` frame the background relays, `answer()` with the
 * element's own `readyState` - `null` where this document cannot read the
 * elected element, which is the "no player" case: nothing is claimed. Once a
 * gate is answered, later beats of the same gate are silent however ready the
 * film has become, so the poll that catches a film reaching ready sends the
 * room exactly one ack.
 */
export class GateAnswer {
  /** The gate in question, and the one that was already answered. */
  private gate = 0
  private answered = 0

  /** A `ready` frame arrived: a new gate, which may be answered once. */
  asked(): void {
    this.gate += 1
  }

  /** Whether this reading is the one ack the open gate gets. */
  answer(readyState: number | null): boolean {
    if (this.gate === 0 || this.answered === this.gate) return false
    if (readyState === null || !(readyState >= GATE_READY_STATE)) return false
    this.answered = this.gate
    return true
  }
}

/**
 * What the background tells its pages about reports (T209): how many report
 * frames it has put on the wire, and the clock's last `rtt`. One value, so the
 * top document's `dataset.wpAddonSent` is a read and the sender's `rtt` is the
 * background's own - never a second clock in the page (D1).
 */
export const REPORTS_KIND = 'wpAddonRoom:reports'
export interface ReportsMessage {
  kind: typeof REPORTS_KIND
  /** Report frames sent since this room was joined. The clock's pings are not counted. */
  sent: number
  /** The last `pong`'s round trip in millis, or null before the first answer. */
  rtt: number | null
}

export function reportsMessage(sent: number, rtt: number | null): ReportsMessage {
  return { kind: REPORTS_KIND, sent, rtt }
}

export function isReportsMessage(message: unknown): message is ReportsMessage {
  if (typeof message !== 'object' || message === null) return false
  const frame = message as Partial<ReportsMessage>
  if (frame.kind !== REPORTS_KIND) return false
  if (typeof frame.sent !== 'number' || !Number.isFinite(frame.sent)) return false
  return frame.rtt === null || (typeof frame.rtt === 'number' && Number.isFinite(frame.rtt))
}

/**
 * Which document draws the panel (T223, ADR-059), as the background tells every
 * frame of every page. One token, one answer: `null` is the top document (D4's
 * default), anything else is the content script in the document that owns the
 * fullscreen element. Exactly one frame matches at a time, which is what keeps
 * exactly one panel rendered (ADR-059).
 */
export const PANEL_HOME_KIND = 'wpAddonRoom:panelHome'

export interface PanelHomeMessage {
  kind: typeof PANEL_HOME_KIND
  /** The winning document's token, or null for the top document. */
  home: string | null
}

export function panelHomeMessage(home: string | null): PanelHomeMessage {
  return { kind: PANEL_HOME_KIND, home }
}

export function isPanelHomeMessage(message: unknown): message is PanelHomeMessage {
  if (typeof message !== 'object' || message === null) return false
  const frame = message as { kind?: unknown; home?: unknown }
  if (frame.kind !== PANEL_HOME_KIND) return false
  return frame.home === null || typeof frame.home === 'string'
}

/**
 * The session's pin (T224c, ADR-059): one value, held by the background and sent
 * to every frame of every page, so the document that draws the panel obeys the
 * press whether it was made in the top document or in the fullscreen frame.
 *
 * It lives beside the panel-home message because it is the same kind of fact:
 * the two documents cannot reach each other (D3), so the worker is where their
 * one shared answer lives. It is not stored (215's storage holds the seat, not
 * the panel): a reload is a fresh session, as ADR-059's "for the session" says.
 */
export const PIN_KIND = 'wpAddonRoom:pin'

export interface PinMessage {
  kind: typeof PIN_KIND
  /** Whether the panel stays on screen for the rest of the session. */
  pinned: boolean
}

export function pinMessage(pinned: boolean): PinMessage {
  return { kind: PIN_KIND, pinned }
}

export function isPinMessage(message: unknown): message is PinMessage {
  if (typeof message !== 'object' || message === null) return false
  const frame = message as { kind?: unknown; pinned?: unknown }
  if (frame.kind !== PIN_KIND) return false
  return typeof frame.pinned === 'boolean'
}

/**
 * What the background relays of the room itself (T210): a `state` or a `nudge`,
 * exactly as the sidecar sent it, with the clock estimate it must be read
 * against. The frame is not rewritten - the page's obeying half is the one that
 * knows what a playhead is - but it is checked, so a page cannot be told to obey
 * something the room never said, and `untilAuthorityMs`/`updatedAt` are read on
 * the background's clock rather than one invented in the page (D1, D3).
 */
export const ROOM_FRAME_KIND = 'wpAddonRoom:frame'

export interface RoomFrameMessage {
  kind: typeof ROOM_FRAME_KIND
  frame: StateFrame | NudgeFrame
  /** The background's clock estimate: `authorityNow()`'s input, not a second clock. */
  estimate: OffsetEstimate
}

export function roomFrameMessage(
  frame: StateFrame | NudgeFrame,
  estimate: OffsetEstimate,
): RoomFrameMessage {
  return { kind: ROOM_FRAME_KIND, frame, estimate }
}

/** Whether a value is the estimate a position may be read against. */
function isEstimate(value: unknown): value is OffsetEstimate {
  if (typeof value !== 'object' || value === null) return false
  const estimate = value as Partial<OffsetEstimate>
  return (
    typeof estimate.offset === 'number' &&
    Number.isFinite(estimate.offset) &&
    typeof estimate.rtt === 'number' &&
    Number.isFinite(estimate.rtt)
  )
}

/**
 * The room's playback as the join found it (T220, D13), so a friend who arrives
 * mid-film is aligned once instead of being walked in by §6.3's ladder.
 *
 * It is `welcome.room.playback` - the snapshot the app's own page treats as the
 * command that puts it where the room is (`Player.svelte`'s `applyState`) - or
 * the last `state` since, because a page that loaded after the welcome (218's
 * navigation, a player frame that arrives late) never saw that welcome at all.
 * The playback is handed over untouched: where the playhead is now is
 * `expected()`'s to say, on the background's clock, and a guest applies it once
 * and reports nothing of it (D1a).
 */
export const SNAPSHOT_KIND = 'wpAddonRoom:snapshot'

export interface SnapshotMessage {
  kind: typeof SNAPSHOT_KIND
  /** `null` is a room with no film yet (§4.2): there is nothing to place. */
  playback: Playback | null
  /** The background's clock estimate: `authorityNow()`'s input, not a second clock. */
  estimate: OffsetEstimate
}

export function snapshotMessage(playback: Playback | null, estimate: OffsetEstimate): SnapshotMessage {
  return { kind: SNAPSHOT_KIND, playback, estimate }
}

export function isSnapshotMessage(message: unknown): message is SnapshotMessage {
  if (typeof message !== 'object' || message === null) return false
  const carried = message as Partial<SnapshotMessage>
  if (carried.kind !== SNAPSHOT_KIND) return false
  if (carried.playback !== null && playbackOf(carried.playback) === null) return false
  return isEstimate(carried.estimate)
}

/**
 * §4.1's `Playback`, or null when a value is not one. Both the room's own frames
 * and the snapshot a `welcome` carries go through this: it is the one reading of
 * what a playback is, so the bridge and `room.ts` cannot disagree about it.
 */
export function playbackOf(value: unknown): Playback | null {
  if (typeof value !== 'object' || value === null) return null
  const playback = value as Partial<Playback>
  if (typeof playback.playing !== 'boolean') return null
  if (typeof playback.position !== 'number' || !Number.isFinite(playback.position)) return null
  if (typeof playback.updatedAt !== 'number' || !Number.isFinite(playback.updatedAt)) return null
  if (typeof playback.rate !== 'number' || !Number.isFinite(playback.rate)) return null
  return playback as Playback
}

/** Whether a value is one of the two frames a page may be asked to obey. */
function isRoomFrame(value: unknown): value is StateFrame | NudgeFrame {
  if (typeof value !== 'object' || value === null) return false
  const frame = value as { type?: unknown }
  if (frame.type === 'nudge') {
    const nudge = value as Partial<NudgeFrame>
    return (
      typeof nudge.rate === 'number' &&
      typeof nudge.untilAuthorityMs === 'number' &&
      Number.isFinite(nudge.untilAuthorityMs)
    )
  }
  if (frame.type !== 'state') return false
  const state = value as Partial<StateFrame>
  return playbackOf(state.playback) !== null
}

export function isRoomFrameMessage(message: unknown): message is RoomFrameMessage {
  if (typeof message !== 'object' || message === null) return false
  const carried = message as Partial<RoomFrameMessage>
  if (carried.kind !== ROOM_FRAME_KIND) return false
  return isRoomFrame(carried.frame) && isEstimate(carried.estimate)
}

/**
 * Whether a `JoinTarget` is the one the app's parser builds: the address and
 * the socket agree. It is the safety line made mechanical - the add-on dials
 * the address the friend pasted and nothing else - so a hand-typed port message
 * cannot point it somewhere the parser never would.
 */
export function isJoinTarget(value: unknown): value is JoinTarget {
  if (typeof value !== 'object' || value === null) return false
  const target = value as Partial<JoinTarget>
  if (typeof target.host !== 'string' || target.host === '') return false
  if (typeof target.port !== 'number' || !Number.isInteger(target.port)) return false
  if (target.port < 1 || target.port > 65_535) return false
  if (typeof target.code !== 'string' || target.code === '') return false
  if (typeof target.socketUrl !== 'string') return false
  // `src/ui/join.ts` is the one builder: `ws://<host>:<port>/`, nothing after it.
  return target.socketUrl === `ws://${target.host}:${target.port}/`
}

/**
 * Where the panel sits (T207).
 *
 * The panel is dragged by its header, so its position has to survive a reload
 * and has to stay on the screen. Both are arithmetic, and the arithmetic is
 * here: `extension/src/content.ts` owns the elements and calls these, a unit
 * case covers the numbers without a browser (D2: tests import `extension/src/*.ts`
 * directly through `node --test`).
 *
 * The position is kept **per origin** and never in the page's own `localStorage`
 * (the ticket's rule): a page's storage is the page's, and a site that clears it
 * would take the panel's place with it. It is stored in the add-on's own
 * storage, under `storageKey(origin)`, and the record carries the origin so a
 * stale key from another site cannot be mistaken for this one's.
 *
 * A position is the panel's top-left corner in CSS pixels, relative to the
 * viewport, which is what `:host { position: fixed }` makes it.
 *
 * T223 adds the other question a panel has: **which document draws it** (ADR-059).
 * When a site fullscreens the player's cross-origin iframe, the document that
 * owns the fullscreen element is the iframe's own document - the top document's
 * `document.fullscreenElement` is then an `<iframe>`, which paints none of its
 * children, so a panel in the top document is in the DOM and invisible. The
 * frame and the top document cannot talk to each other (D3), so the background
 * worker names the one home and tells every frame which it is; the arithmetic of
 * that - who is the home, whether this frame draws - is here, and the DOM half
 * is `content.ts` (`applyPanelHome`).
 */

/** A viewport in CSS pixels - `window.innerWidth`/`innerHeight`. */
export interface Viewport {
  width: number
  height: number
}

/** The panel's own box in CSS pixels - its `getBoundingClientRect()` size. */
export interface PanelSize {
  width: number
  height: number
}

/** The panel's top-left corner, in CSS pixels from the viewport's top-left. */
export interface PanelPosition {
  x: number
  y: number
}

/** What one origin's storage holds. The origin is in the record as a check. */
export interface StoredPosition extends PanelPosition {
  origin: string
}

/** The gap between the panel and the window's edge when it has not been moved. */
export const DEFAULT_MARGIN = 16

/** The panel's width and height before it has been measured: only a fallback. */
export const FALLBACK_SIZE: PanelSize = { width: 300, height: 380 }

/**
 * The panel's one line where its join box used to be (T258, D4; T273).
 *
 * A content script cannot call `chrome.permissions.request` - that is an
 * extension page's to call - so a join cannot start in the page at all. The
 * toolbar card is the one door, and this is how the panel says so. The words live
 * here rather than in `content.ts` for the panel's usual reason (D2): a sentence
 * is a value a unit case can read without a browser.
 *
 * T273: the line is read in both states - a panel with a room, and one whose
 * worker went quiet - so it is true of both. The icon is where Leave lives too,
 * and "Joining is ..." told a person already in the room to join something
 * (ADR-065: "the card's sentences are part of the product").
 */
export const JOIN_FROM_ICON = 'Join or leave a room from the watch-party icon in your browser toolbar.'

/** The one key this add-on puts in its own storage, per origin. */
export function storageKey(origin: string): string {
  return `wpPanelPosition:${origin}`
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Bottom-right, with a margin: where the panel is before anyone drags it. A
 * window narrower or shorter than the panel itself gives 0, never a negative
 * coordinate - the panel's top-left is the most that can be shown.
 */
export function defaultPosition(
  viewport: Viewport,
  size: PanelSize = FALLBACK_SIZE,
  margin: number = DEFAULT_MARGIN,
): PanelPosition {
  return {
    x: Math.max(0, Math.round(viewport.width - size.width - margin)),
    y: Math.max(0, Math.round(viewport.height - size.height - margin)),
  }
}

/**
 * The nearest position that is fully on the screen: the panel cannot be dragged
 * off it, and a stored position from a larger window comes back inside this one.
 * A coordinate that is not a finite number is treated as "not stored".
 */
export function clampPosition(
  position: PanelPosition,
  viewport: Viewport,
  size: PanelSize = FALLBACK_SIZE,
): PanelPosition {
  const furthestX = Math.max(0, viewport.width - size.width)
  const furthestY = Math.max(0, viewport.height - size.height)
  const x = finite(position.x) ? position.x : 0
  const y = finite(position.y) ? position.y : 0
  return {
    x: Math.round(Math.min(Math.max(x, 0), furthestX)),
    y: Math.round(Math.min(Math.max(y, 0), furthestY)),
  }
}

/**
 * The record this origin stored, or null when there is none for this origin or
 * the record is not a position. Storage is data from another day: an older
 * build's shape, a hand-edited value or a record for a different site all read
 * as "nothing stored".
 */
export function parseStoredPosition(stored: unknown, origin: string): PanelPosition | null {
  if (typeof stored !== 'object' || stored === null) return null
  const record = stored as Partial<StoredPosition>
  if (record.origin !== origin) return null
  if (!finite(record.x) || !finite(record.y)) return null
  return { x: record.x, y: record.y }
}

/**
 * What the panel should do with a position it read back: the stored one when it
 * is this origin's and still on the screen, otherwise the default. A stored
 * position that is merely off screen is clamped rather than thrown away, so a
 * window that shrank and came back keeps the place the person chose.
 */
export function resolvePosition(
  stored: unknown,
  origin: string,
  viewport: Viewport,
  size: PanelSize = FALLBACK_SIZE,
): PanelPosition {
  const remembered = parseStoredPosition(stored, origin)
  if (remembered === null) return defaultPosition(viewport, size)
  return clampPosition(remembered, viewport, size)
}

/** The record to store for one origin. Field order is stable so a diff reads. */
export function storedPosition(origin: string, position: PanelPosition): StoredPosition {
  return { origin, x: Math.round(position.x), y: Math.round(position.y) }
}

/**
 * The two things the host check asks of a document element (T219): whether it
 * still holds a node, and the append that puts one back. `HTMLElement` answers
 * both, and so does a stub, which is why the check lives here rather than in
 * `content.ts` (D2: the half a unit case can cover without a browser).
 */
export interface HostHome {
  contains(node: Node | null): boolean
  append(node: Node): void
}

/** What the host check did: nothing, or one move of the panel's own element. */
export type HostPlacement = 'attached' | 'reattached'

/**
 * Keep the panel's host in the document (T219, `§10.6`'s "self-healing" item).
 *
 * A page that replaces the document element's children takes the host with it
 * and the panel vanishes with no error. `append` **moves** the node it is given,
 * so a host put back this way is the same panel - same shadow root, same typed
 * message, same remembered position (the position is the host's own transform) -
 * and never a second one: however often this runs, the document holds exactly
 * one host.
 *
 * A body swap does not reach this at all: the host is a child of
 * `document.documentElement`, not of `document.body`, so the panel is already
 * detached from the page's body by design (T214 measured it).
 */
export function ensureHostHome(host: Node, home: HostHome): HostPlacement {
  if (home.contains(host)) return 'attached'
  home.append(host)
  return 'reattached'
}

/**
 * Which element the host belongs in (T224b): the element this document has
 * fullscreened, when it paints children, and `documentElement` otherwise.
 *
 * ADR-059 names the document that owns the fullscreen element; the ticket adds
 * the element itself to that sentence. On the owner's site the owning document's
 * fullscreen element is the player's own `MEDIA-CONTAINER`, not `<html>`: a host
 * that is the document element's child is outside the fullscreen element, so the
 * fullscreen picture paints it not at all. T219's repair therefore asks this on
 * every tick instead of assuming `documentElement` - otherwise the half-second
 * check would carry the host back out of the element T211 had just put it in.
 *
 * `fullscreen` arrives already narrowed by `content.ts`'s `overlayParent` (a
 * replaced element - `<video>`, `<iframe>` - paints no child, so it is not a
 * home either), which leaves this one comparison.
 */
export function hostHomeOf<F extends HostHome, D extends HostHome>(fullscreen: F | null, documentElement: D): F | D {
  return fullscreen ?? documentElement
}

/**
 * One frame's word on the fullscreen element (T223, ADR-059): whether the element
 * this document owns paints children, which document instance is asking, and the
 * address of the frame the fullscreen element is when it is one.
 *
 * `token` is the content script's own `DOCUMENT_TOKEN`, so the background can
 * name one home without knowing anything about frames - a reloaded document is a
 * new claim, not the old one continued. `frame` is only ever set by the top
 * document: a frame asked to fullscreen an element by the page around it owns
 * nothing itself (measured 2026-11-28: `document.fullscreenElement` is `null`
 * inside the player's frame), so the top document is the only one that can say
 * "the picture is that frame", by its address.
 */
export interface FullscreenClaim {
  token: string
  owns: boolean
  /** The address of the frame the fullscreen element is; the top document only. */
  frame?: string | null
}

/** What the background knows about the fullscreen state of one page (T223). */
export interface PanelHomeFacts {
  /** The document that owns a fullscreen element which paints children. */
  owner: string | null
  /** The address of the frame the top document names as holding the fullscreen element. */
  frame: string | null
  /** The token of the document whose address is `frame`, once one has reported it. */
  frameToken: string | null
}

/**
 * The background's one decision (T223): which document draws the panel.
 *
 * `null` means the top document - D4's default - so a page with nothing
 * fullscreen and a frame that never claimed both read the same way. A document
 * that owns a fullscreen element painting children wins; a top document that
 * says the fullscreen element is a *frame* hands the panel to the document at
 * that address, as soon as one has reported it. The two never both hold: the
 * background clears one when the other arrives, so exactly one document is
 * named.
 */
export function panelHomeOf(facts: PanelHomeFacts): string | null {
  if (facts.frame !== null && facts.frameToken !== null) return facts.frameToken
  return facts.owner
}

/**
 * Whether **this** document draws the panel (T223). Exactly one answer is `true`
 * per page at any moment: the named home, or the top document when none is
 * named.
 */
export function drawsPanel(home: string | null, token: string, top: boolean): boolean {
  if (home === null) return top
  return home === token
}

/**
 * How many messages are new since the list the panel last painted (T223).
 *
 * While another document holds the panel the top document's copy is out of the
 * page, so the messages that arrive are counted rather than lost (ADR-059: "a
 * message that arrived while the frame held the panel is counted"). A whole view
 * arrives on every change, so the count is the tail of the new list after the
 * last message already painted; when that message is gone (the list rolled over,
 * or a new document's history replaced it) the growth in length is the only
 * honest reading, and a shorter or equal list is nothing new.
 *
 * The first paint is the baseline: a panel built into a room that already has a
 * history counts none of it.
 */
export function newMessagesSince(
  painted: readonly { who: string; text: string }[],
  next: readonly { who: string; text: string }[],
): number {
  if (painted.length === 0) return 0
  // The longest end of the old list that still appears, as a run, in the new
  // one: a repeated line ("lol", "lol") is matched as the run it is, so the
  // second one counts as new.
  const span = Math.min(painted.length, next.length)
  for (let length = span; length > 0; length -= 1) {
    const tail = painted.slice(painted.length - length)
    for (let end = next.length; end >= length; end -= 1) {
      if (sameRun(next.slice(end - length, end), tail)) return next.length - end
    }
  }
  return Math.max(0, next.length - painted.length)
}

function sameRun(a: readonly { who: string; text: string }[], b: readonly { who: string; text: string }[]): boolean {
  return a.every((message, index) => message.who === b[index].who && message.text === b[index].text)
}

/**
 * How long the panel stays whole without interaction before it steps back
 * (T224, ADR-059: "after about two seconds"). It is a number rather than a
 * constant buried in `content.ts` because the live check takes it as an option:
 * a two-second wait is two seconds of nothing to see, and the same arithmetic
 * proved with half a second proves the same rule (the ticket's instrument).
 */
export const STEP_BACK_MS = 2000

/** How many of the messages that arrived while stepped back the overlay shows. */
export const MINIMAL_MAX = 3

/** The panel's two shapes: whole, and the minimal overlay it steps back to. */
export type PanelMode = 'full' | 'minimal'

/** What keeps the panel from stepping back, and how long it has been still (T224). */
export interface StepBackFacts {
  /** The pin is on: the panel stays on screen for the session. */
  pinned: boolean
  /** The pointer is over the panel. */
  pointer: boolean
  /** The entry field has focus. */
  focused: boolean
  /** The entry field has text in it: stepping back would eat what was typed. */
  typed: boolean
  /** Milliseconds since the last interaction. */
  idleMs: number
}

/**
 * Whether the panel steps back now (T224).
 *
 * The pin wins, and so does anything the person is doing with the panel: a
 * pointer over it, the entry field focused, or text in the field. The last one
 * is the ticket's own rule - a step-back mid-message would eat what was typed -
 * and it is checked on every tick rather than once, because a field keeps its
 * text after it loses focus.
 */
export function shouldStepBack(facts: StepBackFacts, delayMs: number = STEP_BACK_MS): boolean {
  if (facts.pinned || facts.pointer || facts.focused || facts.typed) return false
  return facts.idleMs >= delayMs
}

/**
 * Whether `focused` is the entry field (T224c).
 *
 * The step-back's "focused" fact is **the entry field's** focus and nothing
 * else: that is what 224's rule says ("while the entry field has focus or text
 * in it"), and what the person's typing is in. Asking "is anything focused in
 * the panel's shadow root" instead was the live fault (224c, found in the phase
 * review): Chrome leaves a pressed button focused, so after one Pin or Send
 * every idle tick read focused and re-armed, and the panel never stepped back
 * again for the session - which also made unpinning unable to let it step back.
 *
 * `active` is `shadowRoot.activeElement` (null when nothing in the panel has
 * focus); `entry` is the panel's own input.
 */
export function entryFocused(active: Element | null | undefined, entry: Element): boolean {
  return active === entry
}

/**
 * What the minimal overlay shows when a whole list arrives (T224): only the
 * messages that are new since the panel last painted, capped at `MINIMAL_MAX`.
 *
 * The count is `newMessagesSince`'s (a whole view arrives on every change, so the
 * tail after the last painted message is what arrived), and the cap keeps the
 * overlay minimal: a burst of ten messages shows the newest three rather than
 * growing a full layout. Nothing new means nothing shown, and the panel is its
 * empty pill.
 */
export function minimalMessages(
  painted: readonly { who: string; text: string }[],
  next: readonly { who: string; text: string }[],
  max: number = MINIMAL_MAX,
): { who: string; text: string }[] {
  const fresh = newMessagesSince(painted, next)
  if (fresh === 0) return []
  return next.slice(Math.max(0, next.length - Math.min(fresh, max)))
}

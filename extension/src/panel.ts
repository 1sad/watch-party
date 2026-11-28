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

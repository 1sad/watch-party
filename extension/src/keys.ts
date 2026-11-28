/**
 * The panel's keyboard, kept off the page (T207's hole, closed by T211b).
 *
 * T207 stopped `keydown`/`keyup`/`keypress` on the shadow container and the
 * input, in the capture phase. That covers a site whose shortcuts sit on
 * `document` in the bubble phase - the fixture's listener - but not a capture
 * listener on an ancestor of the panel: a page's `window`/`document` capture
 * listener runs *before* anything on the host or inside the shadow root, so
 * T207's guard could not stop it.
 *
 * `window` is the first node on a key event's path, so a capture listener there
 * runs before `document`, `html`, `body`, the host and the input. This module
 * owns that one listener per key type: when the event is the panel's own - its
 * target is the host or anything in the panel's shadow root - it is stopped with
 * `stopImmediatePropagation()` so nothing later on the path (a page's capture or
 * bubble listener on `document`, the page's body, a global handler) sees it.
 *
 * At that listener the event's `target` is retargeted to the panel's host, which
 * is why {@link innerTarget} exists: the join box and the message input are one
 * target there, and Enter has to go to the one the person was typing in (T213).
 *
 * The trap the ticket names: a stop at `window` also stops the panel's own
 * handlers *below* it, so the keys the panel acts on (Enter sends, Escape
 * collapses) are handled by `onPanelKey` **before** the stop, and only then is
 * the event stopped. The default action is left alone unless the panel claims
 * the key: a typed letter still reaches the input, because text insertion is the
 * browser's default action, not a listener on the input.
 *
 * The listener is a DOM-free seam on purpose (D2): `keys.ts` is covered by a
 * unit case with a fake target, and `content.ts` supplies the real `window` and
 * the real "is this the panel" predicate.
 */

/** The three key event types the panel keeps for itself. */
export const PANEL_KEY_EVENTS: readonly string[] = ['keydown', 'keyup', 'keypress']

/** The part of `window` this module uses: one listener per key type, capture. */
export interface KeyTarget {
  addEventListener(type: string, listener: (event: Event) => void, capture: boolean): void
  removeEventListener(type: string, listener: (event: Event) => void, capture: boolean): void
}

/** What the guard is told by the panel that installed it. */
export interface KeyGuardOptions {
  /** Whether this event belongs to the panel: its target is the host or inside its shadow root. */
  isPanelEvent(event: Event): boolean
  /**
   * The panel's own keys, handled **before** the event is stopped. Returning
   * `true` means the panel took the key and the browser's default action is
   * cancelled; returning `false` leaves the default (a typed character, the
   * form's own Enter) to the browser.
   */
  onPanelKey?(event: Event): boolean
}

/**
 * Install the guard and return the function that removes it (the panel's
 * `destroy`). Only panel events are stopped; a page's own keys are untouched.
 */
export function installKeyGuard(target: KeyTarget, options: KeyGuardOptions): () => void {
  const listener = (event: Event): void => {
    if (!options.isPanelEvent(event)) return
    // The panel's own keys first: the stop below would shut its handlers out.
    const claimed = options.onPanelKey?.(event) === true
    if (claimed) event.preventDefault()
    event.stopImmediatePropagation()
  }
  for (const type of PANEL_KEY_EVENTS) target.addEventListener(type, listener, true)
  return (): void => {
    for (const type of PANEL_KEY_EVENTS) target.removeEventListener(type, listener, true)
  }
}

/**
 * Whether a key event's path goes through the panel's host element. A key event
 * inside a shadow root is composed, so `composedPath()` carries the host; the
 * page's own keys have a path that never contains it.
 */
export function pathHasHost(event: Event, host: Node): boolean {
  if (typeof event.composedPath !== 'function') return event.target === host
  return event.composedPath().includes(host)
}

/**
 * The node the person's key was actually typed in (T213).
 *
 * A key event out of a shadow root is composed, so at a listener on `window` its
 * `target` has been **retargeted** to the panel's host: the join box, the
 * message input and the Send button are one indistinguishable target there. The
 * composed path is not retargeted - its first entry is the element inside the
 * shadow root - so that is what a handler which has to tell them apart reads.
 * Elsewhere on the path (a page's own keys) `path[0]` is the page's target, so
 * this is the plain `target` for everything that is not the panel.
 */
export function innerTarget(event: Event): EventTarget | null {
  if (typeof event.composedPath !== 'function') return event.target
  const path = event.composedPath()
  return path.length > 0 ? path[0] : event.target
}

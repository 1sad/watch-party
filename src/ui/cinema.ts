/**
 * T235 / R28: the two ways to watch, and the fade (ADR-059's shape, this build's
 * arithmetic).
 *
 * The choice is **the column** or **cinema** - spec §1 lines 81-85 - and in
 * cinema the chat is a translucent panel floated over the picture, which fades
 * after ~3 s without pointer movement and comes back on any movement, on a
 * keypress, or briefly when a message arrives (R28). The fade is arithmetic
 * with an injected clock, so a unit case can hold every branch without a
 * browser; `App.svelte` owns the elements, the timers and the events and calls
 * these.
 *
 * The choice never reaches the room (R34): it is kept per member, in a cookie
 * on the app's own host (ADR-062) - `wp_layout`, beside ADR-053's seat cookie.
 * Nothing here touches `document`: the page passes `document.cookie` in and
 * writes the string back, so the parse and the record are testable.
 */

/** The two ways to watch (R28). `column` is the default, and the fallback. */
export type Layout = 'column' | 'cinema'

/** The cookie ADR-062 puts this member's choice in. */
export const LAYOUT_COOKIE = 'wp_layout'

/** The default when nothing has been chosen, or the cookie cannot be read. */
export const DEFAULT_LAYOUT: Layout = 'column'

/** A year, as ADR-053's seat cookie: a choice outlives an evening. */
export const LAYOUT_MAX_AGE_S = 31_536_000

/**
 * How long cinema's panel stays on screen without pointer movement or a
 * keypress. R28 says "~3 s"; it is one number, read by the page and by the
 * test, and the live check takes it as it is.
 */
export const IDLE_MS = 3000

/**
 * How long a new message keeps the panel on screen (R28: "briefly when a
 * message arrives"). Its own short stretch, so a message is readable without
 * pinning the panel over the picture for the rest of the idle period.
 */
export const MESSAGE_MS = 2500

/** What the fade reads at one instant. */
export interface CinemaFacts {
  /** The pin is on: the panel never fades. */
  pinned: boolean
  /** When the pointer last moved or a key was last pressed, in ms. */
  lastActivity: number
  /** When the newest message arrived, in ms, or `null` for none this session. */
  lastMessage: number | null
}

/** The page's starting facts: unpinned, and the clock starts the panel whole. */
export function initialFacts(now: number): CinemaFacts {
  return { pinned: false, lastActivity: now, lastMessage: null }
}

/** The other way to watch. The toggle in both directions is this one line. */
export function otherLayout(layout: Layout): Layout {
  return layout === 'cinema' ? 'column' : 'cinema'
}

/**
 * A `document.cookie` string read as a layout. Storage is data from another
 * day: a missing cookie, another site's value or a hand-edited one all read as
 * the column, which is R28's default.
 */
export function layoutFromCookie(cookie: string | null | undefined): Layout {
  if (typeof cookie !== 'string') return DEFAULT_LAYOUT
  for (const part of cookie.split(';')) {
    const equals = part.indexOf('=')
    if (equals === -1) continue
    if (part.slice(0, equals).trim() !== LAYOUT_COOKIE) continue
    const value = part.slice(equals + 1).trim()
    return value === 'cinema' ? 'cinema' : DEFAULT_LAYOUT
  }
  return DEFAULT_LAYOUT
}

/**
 * The record to write back for a choice: the string the page assigns to
 * `document.cookie`. Plain `column`/`cinema` is already a valid cookie value,
 * so ADR-053's encoding is not needed here.
 */
export function layoutCookie(layout: Layout): string {
  return `${LAYOUT_COOKIE}=${layout}; Path=/; Max-Age=${LAYOUT_MAX_AGE_S}; SameSite=Lax`
}

/**
 * The one wake: a pointer movement and a keypress are the same fact (R28 says
 * the panel comes back on either). The page calls this from its own two
 * handlers, and the callers after it read `lastActivity`.
 */
export function woke(facts: CinemaFacts, now: number): CinemaFacts {
  return { ...facts, lastActivity: now }
}

/** A new message arrived: it holds the panel for its own short stretch. */
export function arrived(facts: CinemaFacts, now: number): CinemaFacts {
  return { ...facts, lastMessage: now }
}

/**
 * Whether the panel is on screen at `now`.
 *
 * The pin wins and nothing else is read; then a message keeps it up for
 * `MESSAGE_MS`; then the pointer's (or a keypress's) last wake keeps it up for
 * `IDLE_MS`. Both windows are half-open, as ADR-059's step-back is: at exactly
 * the end of the stretch the panel has gone, which is what makes "3 s of no
 * movement" a test rather than a race.
 */
export function panelVisible(facts: CinemaFacts, now: number): boolean {
  if (facts.pinned) return true
  if (facts.lastMessage !== null && now - facts.lastMessage < MESSAGE_MS) return true
  return now - facts.lastActivity < IDLE_MS
}

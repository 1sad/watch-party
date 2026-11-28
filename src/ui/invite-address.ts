/**
 * T185 / R51 as amended, ADR-056: one invitation, on every screen.
 *
 * The address a screen shows is always the **room's** plain
 * `http://<address>:<port>/join?c=<code>` address - never the window's own
 * connection. A guest's page is served from its own loopback sidecar, so
 * `location.origin` there names the guest's port and not the room's; the
 * address it joined by is the one that reaches the room (ticket 183's evidence
 * picture shows a joined guest printing 56313 while the room ran on 51390, and
 * a friend sent that address would reach the guest's empty room).
 *
 * Three screens carry the invitation (ADR-056), and they learn the room's
 * address from three places:
 *
 *   front-door     the owner's own `/discovery` answer, already composed
 *   app-guest      the origin this window dialled (`connect`'s host and port)
 *   browser-guest  the page's own origin - the room's port, because the sidecar
 *                  that served this page is the room's own (`app.ts`)
 *
 * Pure, like `join.ts` and the timing maths: no DOM, no socket, so `node --test`
 * can hold the three screens to one address for one room.
 */

/** The three screens a person can read the invitation on. */
export type InviteSurface = 'front-door' | 'app-guest' | 'browser-guest'

export interface InviteAddressInput {
  surface: InviteSurface
  /** The room's code, as this window last heard it. */
  code: string | null
  /** The owner's plain address from its own `/discovery` answer (`InviteLinks.raw`). */
  ownAddress: string | null
  /** The origin this window dialled: the address an app guest joined by. */
  roomOrigin: string | null
  /** The page's own origin, for a browser guest the room's sidecar served. */
  pageOrigin: string | null
  /**
   * T03 / `spec.md` §4.4: the origin of the node that holds the room now, when
   * that is not the address this screen would otherwise print. After a transfer
   * the app a guest dialled is gone, so its bar must name the app that has the
   * room - otherwise the invitation leads to a dead port.
   */
  authorityOrigin?: string | null
}

/** The room's one invitation for this screen, or `null` while there is no address to print. */
export function invitationAddress(input: InviteAddressInput): string | null {
  const code = (input.code ?? '').trim().toUpperCase()
  const joinOf = (origin: string | null | undefined): string | null => {
    if (origin === null || origin === undefined || origin.length === 0) return null
    if (code.length === 0) return null
    return `${origin.replace(/\/+$/, '')}/join?c=${code}`
  }

  // T03: the room's current host outranks every screen's own answer, because
  // after a transfer the address a guest dialled is the one that died.
  const current = joinOf(input.authorityOrigin)
  if (current !== null) return current

  // The owner's address is composed by the sidecar from its own discovery
  // verdict (`invite.ts`), so it is printed exactly as built: re-deriving it
  // here from `location` would print the owner's loopback port instead.
  if (input.surface === 'front-door') return input.ownAddress

  const origin = input.surface === 'app-guest' ? input.roomOrigin : input.pageOrigin
  return joinOf(origin)
}

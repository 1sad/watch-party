/**
 * The add-on's background (T205).
 *
 * Nothing runs here yet. D3 says the background owns the room - the socket and
 * the stored seat - because the tab navigates and a page's own lifecycle must
 * not take the room away; that socket arrives in ticket 208. This file exists
 * now so both manifests have a background to load and the build has two entries
 * to produce.
 *
 * The safety claim this ticket makes is about what is *not* here: no
 * `WebSocket`, no request of any kind. The add-on asks for `<all_urls>` and
 * `storage` because later tickets need them, and sends nothing until 208.
 */
export function boot(): void {
  // The socket, the seat and the room's messages land here in 208.
}

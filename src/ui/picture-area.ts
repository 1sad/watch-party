/**
 * T178 / R54, ADR-054: what the picture area shows, decided by what the room is
 * on and who is looking.
 *
 * A room can be on a file (§4.2), on a YouTube video, or on an ordinary website,
 * and the page can be driven by the app's window host (ADR-034) or opened by a
 * plain browser that has none (`App.svelte`'s `host` is null there). Those two
 * facts pick one of four outcomes:
 *
 * - a file room is the player's picture, in the app and in a browser alike: the
 *   guest's own `<video>` is fed the owner's media address with the code
 *   (`shared/media.ts`, R53 - ticket 182 proves the picture itself);
 * - a YouTube room in the app's window is the window host's site view, which
 *   carries the app-owned embed (ADR-051);
 * - a YouTube room in a plain browser is the same embed, carried in the page's
 *   picture area and driven through the player's own API (ticket 179,
 *   `shared/embed-site.ts`, ADR-006 as amended);
 * - a website room is one plain sentence naming the app, because a page cannot
 *   script a cross-origin frame and the app's window works only because the
 *   window host injects the bridge into its site view (ADR-006 as amended,
 *   ADR-054). It is never "Waiting for the host to pick something" (R54).
 *
 * The decision lives here so a unit test can hold it: this project has no DOM
 * test, so a rule kept only inside the component is a rule nothing checks (the
 * same arrangement `ui/room-view.ts` keeps).
 */

import { youtubeVideoId } from '../shared/youtube.ts'
import type { Media } from '../shared/protocol.ts'

/** The three facts of a room and a page that decide the picture area. */
export interface PictureFields {
  /** The room's committed page (§4.1), or `null` when the room is on nothing. */
  page: string | null
  /** §4.2's file, or `null`. */
  media: Media | null
  /** A window host is driving this page, so the app's own site view is the picture (ADR-034). */
  host: boolean
}

/**
 * What the picture area holds:
 *
 * - `player` - the page's own player. `Player.svelte` draws the room's file when
 *   there is one and its own empty line when there is not, which is the room
 *   that is on nothing at all;
 * - `site` - the window host's site view, which is the app's embed for a YouTube
 *   page; the page's picture area is not where that picture is drawn;
 * - `youtube` - a YouTube room with no window host: the page's picture area
 *   carries the app-owned embed itself (ticket 179, ADR-054);
 * - `words` - one plain sentence in the picture area, ASCII (R54).
 */
export type PictureArea =
  | { kind: 'player' }
  | { kind: 'site' }
  | { kind: 'youtube' }
  | { kind: 'words'; text: string }

/**
 * R54's sentence for a room on an ordinary website, seen by a viewer with no
 * window host. One sentence, ASCII, naming the app as the way to watch the room
 * (ADR-054: the browser cannot be shown the site, ADR-006's cross-origin frame).
 */
export const BROWSER_SITE_SENTENCE =
  'Watch this room in the Watch Party app - a browser cannot play the website it is on.'

/**
 * T145's one line, and its button (tickets 182 and 187): the picture says why a
 * play did not start, instead of a silent centred play button. It is written here
 * once because two pictures now show it - the file room's player and a browser
 * guest's YouTube embed (`shared/embed-site.ts`'s `needsPress`) - and because the
 * subject is the autoplay rule that refused: Windows' in the app's window (T145's
 * original words, unchanged) and the browser's own in a plain browser, where
 * nothing about the refusal is Windows (ticket 182's `NOT TESTED`).
 */
export function pressPlaySentence(host: boolean): string {
  return host
    ? 'Windows did not let the film start on its own.'
    : 'The browser did not let the film start on its own.'
}

/** The button beside that line: the press the browser's rule will answer. */
export const PRESS_PLAY_BUTTON = 'Click to join playback'

/**
 * T199: one sentence for a picture that has not started because its page was
 * hidden. Measured on a real Chrome guest (ticket 199): a picture whose page is
 * hidden can stay unloaded for good - `readyState` 0, no request to the room's
 * sidecar, no error raised, and neither an explicit `load()` nor a muted `play()`
 * changes it - so the page cannot promise the film is being fetched behind a
 * hidden tab. What it can do is say so instead of staying silent, and put itself
 * back on the room the moment it is shown again.
 */
export const HIDDEN_PICTURE_SENTENCE =
  'The film waits while this tab is hidden - it starts as soon as the tab is shown.'

/** The three facts of a page whose visibility just changed, for `hiddenPicture`. */
export interface HiddenPictureFields {
  /** `document.visibilityState === 'hidden'`: the page is not being looked at. */
  hidden: boolean
  /** The picture's own `readyState >= 1`: the file's metadata is in. */
  loaded: boolean
  /** The room says the film is playing (§4.3). */
  roomPlaying: boolean
}

/** What a page that has just changed visibility says, and whether it resumes. */
export interface HiddenPicture {
  /** One sentence for the picture, or `null` when there is nothing to explain. */
  saying: string | null
  /** Whether the page must put itself back on the room now that it is shown. */
  resume: boolean
}

/**
 * The rule, in one place. It is read when the page's visibility changes, not on
 * every frame: a guest that is visible the whole time therefore never sees the
 * sentence, and ticket 187's press-once line stays the only one it reads.
 *
 * The sentence outlives the show, because the load only begins then: it stays
 * until the file's metadata is in, so a person reaching the tab sees why the
 * picture is still dark. The resume runs on the show, for a picture that never
 * loaded and for one that loaded but was left paused - the same
 * `forceAlign()` (`Player.svelte`) both need.
 */
export function hiddenPicture(fields: HiddenPictureFields): HiddenPicture {
  const saying = fields.roomPlaying && !fields.loaded ? HIDDEN_PICTURE_SENTENCE : null
  return { saying, resume: !fields.hidden && fields.roomPlaying }
}

/**
 * T227 / R8 and §6.5 step 3: the two halves of §5's `ready` frame, as the picture
 * area's waiting line reads them. Both are the member ids the authority named —
 * `ready` are the windows that have answered for the seek's target, `waiting` the
 * ones it still owes — so the line's count is the room's, not a window's guess,
 * and two windows cannot disagree about it (the same reason `targetFor` carries
 * the offset sign, §4.5).
 */
export interface GateWaiting {
  ready: readonly string[]
  waiting: readonly string[]
}

/**
 * T227: one plain line while the gate is open — "waiting for 2 of 5" — or `null`
 * when there is nothing to say. The line is drawn for every window, the ones in
 * `waiting[]` included: a member whose own picture is not ready yet is waiting
 * for themselves too, and the room's own count is what it reads.
 *
 * The count out of which the missing ones are counted is the frame's own length,
 * `ready[] + waiting[]`, because that is the set the authority called online when
 * it opened the gate; §5 says a member who joins while the gate is open is in
 * neither list, so the total never invents a member the room is not waiting for.
 *
 * An empty `waiting[]` is not drawn at all: §6.5 step 4 releases the gate at that
 * point, so no window ever shows a state that says "waiting for 0 of 5". A
 * closed gate (`null`) says nothing for the same reason — a `state` is how the
 * room starts, and it takes the line away with it.
 */
export function gateWaitingLine(gate: GateWaiting | null): string | null {
  if (gate === null || gate.waiting.length === 0) return null
  return `waiting for ${gate.waiting.length} of ${gate.ready.length + gate.waiting.length}`
}

/**
 * The rule, in one place. A file wins: `setMedia` clears the page when it takes a
 * file (§4.2), and a room that somehow carried both is read as the file, which is
 * what the picture really is (`pageSide`'s rule in `ui/room-view.ts`).
 */
export function pictureFor(fields: PictureFields): PictureArea {
  if (fields.media !== null) return { kind: 'player' }
  // A room that is on nothing yet (no file, no page): the player's own empty
  // line - "Pick a page or a file to start." / "Waiting for the host to pick
  // something." (T150) - is the picture area's words, in either role.
  if (fields.page === null) return { kind: 'player' }
  if (fields.host) return { kind: 'site' }
  if (youtubeVideoId(fields.page) !== null) return { kind: 'youtube' }
  return { kind: 'words', text: BROWSER_SITE_SENTENCE }
}

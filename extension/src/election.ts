/**
 * Choosing the one film on a page that has several (T206, spec section 10.1).
 *
 * A page carries ads, hidden preloads and parked mirrors, and on the owner's
 * named site the real film is not in the top document at all but in a
 * cross-origin player frame (D4). So every frame describes what it can see and
 * one function - this one - picks the winner, with no DOM in sight: it is the
 * half that can be tested without a browser, as `src/shared/player.ts` is.
 *
 * The scoring is not repeated here. `scoreCandidate` in `src/shared/player.ts`
 * owns the numbers (AGENTS.md's one-copy rule: "if one of its numbers appears
 * twice, one copy is wrong"), so this module only names the fields the add-on's
 * page half can read off a `<video>` element and maps them onto it.
 */
import { scoreCandidate } from '../../src/shared/player.ts'

/** One `<video>` as its own frame can describe it. */
export interface FrameVideo {
  /** `currentSrc || src`: a blob: or MSE player still has a source. Empty for a placeholder. */
  src: string
  /** Seconds; 0 when the element has no duration yet, or a live stream's Infinity. */
  duration: number
  /** `HTMLMediaElement.readyState`, 0-4. */
  readyState: number
  muted: boolean
  /** The element's visible box in CSS pixels: 0 on either axis is the hidden-preload case. */
  width: number
  height: number
  /** What is actually playing, not merely loaded. */
  playing: boolean
}

/** One frame's candidates. `frameHref` is that frame's own `location.href`. */
export interface FrameVideos {
  frameHref: string
  candidates: readonly FrameVideo[]
}

/**
 * The film the page is watching: the four fields the live check reads, and
 * nothing that moves every second (no `currentTime`) so the attribute it is
 * written to changes only when the election does.
 */
export interface ElectedFilm {
  src: string
  frameHref: string
  duration: number
  readyState: number
}

/**
 * One candidate's score, through the shared function. A hidden candidate (0 on
 * either axis) scores 0 and can never be elected, which is section 10.1's
 * hidden-preload case.
 */
export function scoreVideo(candidate: FrameVideo): number {
  return scoreCandidate({
    w: candidate.width,
    h: candidate.height,
    readyState: candidate.readyState,
    hasSrc: candidate.src.length > 0,
    playing: candidate.playing,
  })
}

/**
 * The one winner across every frame, or `null` when nothing on the page is a
 * player.
 *
 * Order (spec section 10.1): the highest score wins; ties break on the larger
 * visible area, then on the shallower frame - the caller passes frames
 * shallowest first, so the top document's own list comes before a child's and
 * index is depth. Two equal candidates in one frame keep the first in DOM order,
 * because a later equal one is never "better".
 */
export function electFilm(frames: readonly FrameVideos[]): ElectedFilm | null {
  let winner: ElectedFilm | null = null
  let winnerScore = 0
  let winnerArea = 0
  let winnerDepth = Number.POSITIVE_INFINITY

  frames.forEach((frame, depth) => {
    for (const candidate of frame.candidates) {
      const score = scoreVideo(candidate)
      // 0 means it cannot be a player at all (hidden, or no box): not a winner.
      if (score === 0) continue
      const area = candidate.width * candidate.height
      const better = winner === null
        || score > winnerScore
        || (score === winnerScore && area > winnerArea)
        || (score === winnerScore && area === winnerArea && depth < winnerDepth)
      if (!better) continue
      winner = {
        src: candidate.src,
        frameHref: frame.frameHref,
        duration: candidate.duration,
        readyState: candidate.readyState,
      }
      winnerScore = score
      winnerArea = area
      winnerDepth = depth
    }
  })

  return winner
}

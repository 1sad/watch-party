import { randomInt } from 'node:crypto'

import { ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH } from './room-code.ts'

// The shape lives in room-code.ts, which the page can import: generating a code
// needs `node:crypto`, and nothing in the browser does (the page only reads one).
export { ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH, isRoomCode } from './room-code.ts'

/**
 * `spec.md` §4.5: Syncplay's `DIFFERENT_DURATION_THRESHOLD`. A member whose own
 * copy is more than this many seconds away from the room's canonical
 * `timelineDuration` is watching a different copy and is flagged (§5's
 * `sourceInfo`). It is a *length* test only: §4.5 is explicit that the duration
 * delta can never tell a front logo from a tail credit roll, so this number
 * flags and never aligns (ticket 229; the alignment is ticket 230's).
 */
export const DIFFERENT_DURATION_THRESHOLD = 2.5

/**
 * §4.5's comparison, in one place because three readers need the same answer -
 * the authority's flagged list, the roster's badge and their tests. `null` means
 * "cannot say": a page whose player reports no duration is never flagged, so an
 * unknown on either side is not a difference.
 */
export function durationDifference(
  duration: number | undefined,
  timelineDuration: number | undefined,
): number | null {
  if (duration === undefined || timelineDuration === undefined) return null
  if (!Number.isFinite(duration) || !Number.isFinite(timelineDuration)) return null
  return Math.abs(duration - timelineDuration)
}

export function newRoomCode(pick: (max: number) => number = randomInt): string {
  let code = ''
  for (let index = 0; index < ROOM_CODE_LENGTH; index += 1) {
    code += ROOM_CODE_ALPHABET[pick(ROOM_CODE_ALPHABET.length)]
  }
  return code
}

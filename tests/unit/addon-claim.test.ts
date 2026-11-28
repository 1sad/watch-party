/**
 * Ticket 223b: the frame's claim survives the player's own URL rewrite.
 *
 * The panel's home is named by matching the address the top document reads off
 * the fullscreen `<iframe>` (`element.src`, the address the site first gave it)
 * against each frame's own claim (`location.href`, as it was when the claim was
 * sent). Measured on the owner's site, 2026-11-28 (ticket 221, session 3): the
 * player rewrites its own URL, so on a first load the two addresses differed in
 * their query and no home was named; a reload matched and the panel appeared.
 *
 * `frameTokenAt` in `extension/src/background.ts` is that match, taken out of
 * `tokenAt` so a test can ask it with a list instead of a worker's map. The first
 * case below is the fault and states the old rule (whole-string equality) next to
 * the new one; the rest are the edges that keep it from naming the wrong document.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { frameAddressKey, frameTokenAt, type DocumentClaim } from '../../extension/src/background.ts'

const FRAME = 'doc-frame'
const OTHER = 'doc-other'

/** The addresses the real site showed: the `<iframe>`'s, then the frame's own. */
const NAMED = 'https://plyr.animex.one/e/dan-da-dan-season-2-od6gt/1'
const CLAIMED = 'https://plyr.animex.one/e/dan-da-dan-season-2-od6gt/1?lang=sub&autoplay=1&t=0&hasPrev=0&hasNext=1'

test('a frame that rewrote its own query is still the frame the top document named', () => {
  const claims: DocumentClaim[] = [{ token: FRAME, href: CLAIMED }]
  // The old rule, and the fault: the whole address had to be equal, and after the
  // player's rewrite it never was on a first load - the home stayed null.
  assert.equal(claims.some((claim) => claim.href === NAMED), false)
  assert.equal(frameTokenAt(NAMED, claims), FRAME)
  // The rewrite is the query's and the fragment's; the origin and path are not.
  assert.equal(frameAddressKey(CLAIMED), frameAddressKey(NAMED))
})

test('an exact address still wins over a neighbour on the same path', () => {
  const claims: DocumentClaim[] = [
    { token: OTHER, href: `${NAMED}?t=12` },
    { token: FRAME, href: NAMED },
  ]
  assert.equal(frameTokenAt(NAMED, claims), FRAME)
})

test('two claimants on one path and no exact match name nobody', () => {
  // Ignoring the query is only safe while one document owns the path: with two,
  // the query is the only thing telling them apart, so the panel stays in the
  // top document rather than moving to a guess.
  const claims: DocumentClaim[] = [
    { token: FRAME, href: `${NAMED}?ep=1` },
    { token: OTHER, href: `${NAMED}?ep=2` },
  ]
  assert.equal(frameTokenAt(NAMED, claims), null)
  assert.equal(frameTokenAt(`${NAMED}?ep=2`, claims), OTHER)
})

test('another path or another origin is another document', () => {
  const claims: DocumentClaim[] = [{ token: FRAME, href: CLAIMED }]
  assert.equal(frameTokenAt('https://plyr.animex.one/e/dan-da-dan-season-2-od6gt', claims), null)
  assert.equal(frameTokenAt('https://plyr.animex.one/other?lang=sub', claims), null)
  assert.equal(frameTokenAt('https://animex.one/e/dan-da-dan-season-2-od6gt/1?lang=sub', claims), null)
})

test('a document with no address to speak of claims nothing', () => {
  // A port whose sender had no address leaves the href empty, and an empty
  // address is not the name of any frame.
  const claims: DocumentClaim[] = [{ token: FRAME, href: '' }]
  assert.equal(frameTokenAt(NAMED, claims), null)
  assert.equal(frameTokenAt('', claims), null)
  // An address that will not parse has no origin or path to compare either, so
  // it is no one's name - but it is not an error.
  assert.equal(frameAddressKey('not an address'), null)
  assert.equal(frameTokenAt('not an address', claims), null)
})

test('nothing claimed means no home, whatever was named', () => {
  assert.equal(frameTokenAt(NAMED, []), null)
  assert.equal(frameTokenAt(NAMED, [{ token: OTHER, href: '' }]), null)
})

/**
 * Ticket 235: the panel and its fade (R28, spec §1 lines 81-85).
 *
 * `src/ui/cinema.ts` is the arithmetic half of cinema mode - the choice, the
 * cookie ADR-062 keeps it in, and the fade read at an injected instant - so the
 * number and every branch are held here without a browser. The DOM half (the
 * floating translucent panel over a file's picture) is the live check's: three
 * photographs, one per state.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_LAYOUT,
  IDLE_MS,
  initialFacts,
  LAYOUT_COOKIE,
  layoutCookie,
  layoutFromCookie,
  MESSAGE_MS,
  otherLayout,
  arrived,
  panelVisible,
  woke,
  type CinemaFacts,
} from '../../src/ui/cinema.ts'

/** Facts whose pointer's last wake is long ago: the panel has faded. */
const IDLE: CinemaFacts = { pinned: false, lastActivity: 0, lastMessage: null }

test('the idle period is about three seconds', () => {
  // R28 says "~3 s"; the number lives in one place, read by the page and here.
  assert.equal(IDLE_MS, 3000)
})

test('the panel is up when nothing has happened yet', () => {
  assert.equal(panelVisible(initialFacts(0), 0), true)
  assert.equal(panelVisible(initialFacts(9_000), 9_000), true)
})

test('the panel fades after the idle period of no movement', () => {
  assert.equal(panelVisible(initialFacts(0), IDLE_MS - 1), true)
  // The half-open window ADR-059's step-back has: at exactly 3 s it has gone.
  assert.equal(panelVisible(initialFacts(0), IDLE_MS), false)
  assert.equal(panelVisible(initialFacts(0), IDLE_MS + 1), false)
})

test('a pointer movement wakes the panel and re-arms the whole period', () => {
  assert.equal(panelVisible(IDLE, 10_000), false)
  const moved = woke(IDLE, 10_000)
  assert.equal(moved.lastActivity, 10_000)
  assert.equal(panelVisible(moved, 10_000), true)
  assert.equal(panelVisible(moved, 10_000 + IDLE_MS - 1), true)
  assert.equal(panelVisible(moved, 10_000 + IDLE_MS), false)
})

test('a keypress wakes it the same way', () => {
  // R28: "comes back on any pointer movement, on a keypress". The page's
  // `keydown` handler calls the same one wake, so the same number holds.
  const pressed = woke(IDLE, 4_000)
  assert.equal(panelVisible(pressed, 4_000), true)
  assert.equal(panelVisible(pressed, 4_000 + IDLE_MS), false)
})

test('a new message brings the faded panel back for its own short stretch', () => {
  assert.equal(panelVisible(IDLE, 5_000), false)
  const fresh = arrived(IDLE, 5_000)
  assert.equal(panelVisible(fresh, 5_000), true)
  assert.equal(panelVisible(fresh, 5_000 + MESSAGE_MS - 1), true)
  // The message's stretch is its own: once it is over the panel fades again
  // rather than waiting out a pointer's idle period the person never spent.
  assert.equal(panelVisible(fresh, 5_000 + MESSAGE_MS), false)
})

test('a message does not shorten the pointer idle period it lands inside', () => {
  const moved = woke(IDLE, 0)
  const fresh = arrived(moved, 0)
  assert.equal(panelVisible(fresh, IDLE_MS - 1), true)
})

test('the pin never fades', () => {
  const pinned: CinemaFacts = { ...IDLE, pinned: true }
  assert.equal(panelVisible(pinned, 0), true)
  assert.equal(panelVisible(pinned, 60_000), true)
  // Pinning a faded panel brings it back at once.
  assert.equal(panelVisible({ ...IDLE, pinned: true }, 60_000), true)
})

test('the toggle goes both ways', () => {
  assert.equal(DEFAULT_LAYOUT, 'column')
  assert.equal(otherLayout('column'), 'cinema')
  assert.equal(otherLayout('cinema'), 'column')
  assert.equal(otherLayout(otherLayout('column')), 'column')
})

test('the choice comes back from the cookie on the app host (ADR-062)', () => {
  assert.equal(LAYOUT_COOKIE, 'wp_layout')
  // Nothing stored, or another site's cookie: the default, which is the column.
  assert.equal(layoutFromCookie(null), 'column')
  assert.equal(layoutFromCookie(''), 'column')
  assert.equal(layoutFromCookie('wp_member=abc'), 'column')
  assert.equal(layoutFromCookie('wp_member=abc; wp_layout=cinema'), 'cinema')
  // Storage is data from another day: anything unexpected reads as the default.
  assert.equal(layoutFromCookie('wp_layout=sideways'), 'column')
  assert.equal(layoutFromCookie('wp_layout=cinema; wp_layout=column'), 'cinema')
})

test('a choice written is a choice read back', () => {
  for (const layout of ['column', 'cinema'] as const) {
    const record = layoutCookie(layout)
    assert.match(record, /^wp_layout=(column|cinema); Path=\/; Max-Age=\d+; SameSite=Lax$/)
    assert.equal(layoutFromCookie(record), layout)
  }
})

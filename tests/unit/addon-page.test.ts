/**
 * Ticket 218 / `spec.md` §10.3: the room tells the add-on where to go.
 *
 * Two halves, both without a browser: the decision (`pageTarget` and `tabFollow`
 * in `extension/src/room.ts`) and the one place that acts on it (`followTabs` in
 * `extension/src/background.ts`, whose `chrome.tabs` is an argument here). D2 lets
 * a test import the add-on's own files; D3 is why the decision is in the module
 * the background owns and not inside a callback.
 *
 * The rule under all of this is the app's, not the add-on's: the form of an
 * address is `canonicalPage` (`src/shared/page.ts`), imported and never re-typed,
 * so ADR-052's kept query and fragment and ADR-051's one YouTube form are the
 * same answers the window gives. What is new here is the loop: a tab must not be
 * sent to a page it is on, nor to a page it was already sent to and left.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { pageTarget, tabFollow, UNFOLLOWABLE_PAGE } from '../../extension/src/room.ts'
import { followTabs, type TabsLike } from '../../extension/src/background.ts'

/** A YouTube share link, and the one form ADR-051 reduces it to. */
const SHARE = 'https://youtu.be/dQw4w9WgXcQ?t=30'
const YOUTUBE = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'

/** The canonical target of an address the room sent, or a failed assertion. */
function target(page: string): string {
  const found = pageTarget(page)
  assert.notEqual(found, null, `${page} must be an address the room can follow`)
  return found ?? ''
}

/**
 * `chrome.tabs`, as this file's tests use it: every call is recorded, and each
 * tab's address is whatever the map says - which is how a test says "this tab is
 * already there" or "the site has since rewritten its own address".
 */
class FakeTabs implements TabsLike {
  readonly addresses = new Map<number, string | null>()
  readonly updates: Array<{ tabId: number; url: string }> = []
  readonly sent = new Map<number, string>()

  async get(tabId: number): Promise<{ url?: string } | undefined> {
    const address = this.addresses.get(tabId) ?? null
    return address === null ? {} : { url: address }
  }

  async update(tabId: number, properties: { url: string }): Promise<unknown> {
    this.updates.push({ tabId, url: properties.url })
    // A browser that took the navigation loads the page it was given.
    this.addresses.set(tabId, properties.url)
    return {}
  }

  /** Follow one room page, the way the background does when a `page` event arrives. */
  async follow(page: string, tabIds: number[]): Promise<void> {
    await followTabs(page, tabIds, this, this.sent)
  }
}

test('a room.page produces the canonical tab target', () => {
  // The app's own form: the host lowercased, the path and the query as pasted
  // (ADR-052), a trailing `#` dropped because it names nothing.
  assert.equal(target('Example.COM/watch?ep=2'), 'https://example.com/watch?ep=2')
  assert.equal(target('https://example.com/film#'), 'https://example.com/film')
  assert.equal(
    target('https://example.com/film?ep=2#t=30'),
    'https://example.com/film?ep=2#t=30',
    'the query and the fragment are the page and travel with it',
  )
  // A room page that cannot be shared at all is not a tab target: the panel says
  // so instead (`UNFOLLOWABLE_PAGE`), and no tab moves anywhere.
  assert.equal(pageTarget('not a url'), null)
  assert.equal(pageTarget('javascript:alert(1)'), null)
  assert.equal(pageTarget(''), null)
  assert.equal(pageTarget(null), null)
  assert.equal(pageTarget(42), null)
  assert.equal(UNFOLLOWABLE_PAGE.includes('tab stayed'), true)
})

test('a YouTube share link becomes one watch form', () => {
  // ADR-051: one video id, one watch form - so a share link, a `?t=` start and a
  // typed watch address are one page for the room, and one navigation.
  for (const link of [
    SHARE,
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL0&index=4',
    'https://youtube.com/watch?v=dQw4w9WgXcQ',
  ]) {
    assert.equal(target(link), YOUTUBE)
  }
  // Already on the film, in any of its forms: no second navigation.
  assert.equal(tabFollow(YOUTUBE, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=90s', null), null)
  assert.equal(tabFollow(YOUTUBE, SHARE, null), null)
})

test('a query-or-fragment-only change is followed only when the canonical page differs', () => {
  // ADR-052: the query is part of the page, so another episode is another page.
  const episode = target('https://example.com/film?ep=2')
  assert.equal(tabFollow(episode, 'https://example.com/film?ep=1', null), episode)
  assert.equal(tabFollow(episode, 'https://example.com/film?ep=2', null), null)
  assert.equal(tabFollow(episode, 'https://example.com/film', null), episode)

  // And so is the fragment: a scene is a page, and the same scene is not a move.
  const scene = target('https://example.com/film#scene2')
  assert.equal(tabFollow(scene, 'https://example.com/film#scene1', null), scene)
  assert.equal(tabFollow(scene, 'https://example.com/film#scene2', null), null)
})

test('a page already open is not navigated again', () => {
  const target_ = target('https://example.com/film')
  // The comparison is canonical: a host's case and an empty fragment are the
  // same page, so neither is a navigation - and neither is a loop.
  assert.equal(tabFollow(target_, 'https://EXAMPLE.com/film', null), null)
  assert.equal(tabFollow(target_, 'https://example.com/film#', null), null)
  assert.equal(tabFollow(target_, 'https://example.com/film?', null), null)
  assert.equal(tabFollow(target_, null, null), target_, 'a tab with no readable address has nowhere to be')
  assert.equal(tabFollow(target_, 'https://example.com/other', null), target_)
})

test('a site that rewrites its own address is not sent back to it', () => {
  // §10.3's loop: the room's page is the film's address, the site writes its own
  // playhead into it, and the tab is not sent back to the address the room holds.
  const film = target('https://example.com/film')
  const rewritten = 'https://example.com/film#t=30'
  assert.equal(tabFollow(film, rewritten, null), film, 'the first time, the tab is fetched back')
  assert.equal(tabFollow(film, rewritten, film), null, 'the second is the loop, and it does not happen')
  // A different page is a different send.
  const other = target('https://example.com/other')
  assert.equal(tabFollow(other, rewritten, film), other)
})

test('the background sends the tab to the room page in the app\'s canonical form', async () => {
  const tabs = new FakeTabs()
  tabs.addresses.set(1, 'https://example.com/somewhere-else')

  await tabs.follow(SHARE, [1])

  assert.deepEqual(tabs.updates, [{ tabId: 1, url: YOUTUBE }], 'one update, the canonical address')
  assert.equal(tabs.sent.get(1), YOUTUBE)

  // No `chrome.tabs` at all (a bare test, a page export): nothing throws, nothing moves.
  await followTabs(SHARE, [1], null, new Map())
})

test('a tab already on the room\'s page is not navigated, and a tab is sent once', async () => {
  const film = target('https://example.com/film')
  const tabs = new FakeTabs()
  tabs.addresses.set(1, film)
  tabs.addresses.set(2, 'https://example.com/elsewhere')

  await tabs.follow(film, [1, 2])
  assert.deepEqual(tabs.updates, [{ tabId: 2, url: film }], 'only the tab that was not there moved')

  // The site writes its own playhead into the address the tab was sent to, and
  // the same room page arrives again (`pageCommitted`, or a worker restart's
  // `welcome`): the tab is not sent back, and the loop stops here.
  tabs.addresses.set(2, `${film}#t=30`)
  await tabs.follow(film, [1, 2])
  assert.equal(tabs.updates.length, 1, 'the second send is the loop, and it does not happen')

  // A tab that has never been sent there is fetched over, whatever it shows.
  tabs.addresses.set(3, 'https://example.com/yet-another')
  await tabs.follow(film, [3])
  assert.deepEqual(tabs.updates.at(-1), { tabId: 3, url: film })
})

test('a room page that cannot be shared sends no tab anywhere', async () => {
  const tabs = new FakeTabs()
  tabs.addresses.set(1, 'https://example.com/whatever')

  await tabs.follow('not a url', [1])
  await tabs.follow('', [1])

  assert.deepEqual(tabs.updates, [], 'an unshareable page is the panel\'s sentence, never a navigation')
  assert.equal(tabs.sent.size, 0)
})

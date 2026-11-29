/**
 * T259 / D2, D3: the card's presses, their order, and its three refusals.
 *
 * `extension/src/popup.ts` splits in two on purpose: the presses are pure
 * functions over a `CardState` and a `CardApis`, and only the last block touches
 * `document`. So the whole card can be driven here against a fake `chrome` with
 * no DOM framework and no browser - which is what this ticket's Accept line asks
 * for.
 *
 * The three refusals the ticket names are the three below:
 *
 *   a refused grant      `permissions.request` answered no  -> SITE_NOT_GRANTED
 *   an unreachable room  the background's view says why     -> the app's own line
 *   a dead worker        `sendMessage` rejected             -> NO_ANSWER
 *
 * The order is the one D2 cannot lose: the fake worker answers **after a turn**
 * (`setTimeout 0`), so a card that asked for the site before (or beside) the
 * pending join would be recorded with `request` first, and the test would fail.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ASKING_STATUS,
  INVITE_STATUS,
  JOINED_STATUS,
  LEFT_STATUS,
  NO_ANSWER,
  NO_PAGE_SITE,
  NO_TAB,
  TAB_IS_ROOMS,
  WAITING_MEMBERS,
  WATCH_STATUS,
  cardFromView,
  cardOnOpen,
  initialCard,
  memberLine,
  pressJoin,
  pressLeave,
  pressWatch,
  setInvitation,
  settleWatching,
  showsWatchRow,
  version,
  versionLine,
  type CardApis,
  type CardState,
} from '../../extension/src/popup.ts'
import { emptyView, type RoomView } from '../../extension/src/bridge.ts'
import {
  ASK_FAILED,
  NO_PERMISSIONS_API,
  SITE_NOT_GRANTED,
  type PermissionsLike,
} from '../../extension/src/permission.ts'
import { UNREADABLE_LINK, UNREACHABLE_ROOM } from '../../src/ui/join.ts'

/** A real invitation: the app's own HTTP form, one room code, on the LAN. */
const INVITATION = 'http://192.168.1.5:8123/join?c=ABCD23'
/** What Chrome keeps: the port is part of a match pattern (D2). */
const CHROME_PATTERN = 'http://192.168.1.5:8123/*'

/** One fake `chrome.permissions`: records every ask, keeps what it granted. */
class FakePermissions implements PermissionsLike {
  readonly held = new Set<string>()
  /** Every origin asked for, in the order the card asked - beside the card's log. */
  readonly asked: string[] = []
  /** What `request` answers: the person's press at the browser's own prompt. */
  grant: 'yes' | 'no' | 'throw' = 'yes'
  /** What `remove` answers. */
  drop: 'yes' | 'no' | 'throw' = 'yes'
  /** The card's one log, so the prompt and the verbs are in the same order. */
  private readonly log: string[]

  constructor(log: string[] = []) {
    this.log = log
  }

  async request({ origins }: { origins: string[] }): Promise<boolean> {
    this.asked.push(...origins)
    for (const origin of origins) this.log.push(`request:${origin}`)
    if (this.grant === 'throw') throw new Error('This function must be called during a user gesture')
    if (this.grant === 'no') return false
    for (const origin of origins) this.held.add(origin)
    return true
  }

  async remove({ origins }: { origins: string[] }): Promise<boolean> {
    if (this.drop === 'throw') throw new Error('remove failed')
    if (this.drop === 'no') return false
    let dropped = false
    for (const origin of origins) dropped = this.held.delete(origin) || dropped
    return dropped
  }

  async contains({ origins }: { origins: string[] }): Promise<boolean> {
    return origins.every((origin) => this.held.has(origin))
  }
}

/**
 * One fake background, as the card meets it: three verbs, one answer each, and a
 * log of every call in the order the card made it - the card's own calls and the
 * browser's prompt in one list, which is what "before" means.
 */
class FakeCard {
  readonly log: string[] = []
  readonly sent: Array<Record<string, unknown>> = []
  readonly permissions = new FakePermissions(this.log)
  /** The tab this card belongs to, as `chrome.tabs.query` answers. */
  tab: { id?: unknown } | null = { id: 7 }
  /** Whether the background says this tab already holds the room (`isJoinedTab`). */
  isJoined = false
  /** What `join` answers: refused, or a throw from a worker that is not there. */
  joinOk = true
  joinSentence: string | null = null
  /** What `switchSite` answers (T265): the registration or the move went wrong. */
  switchOk = true
  switchSentence: string | null = null
  leaveOk = true
  leaveSentence: string | null = null
  /** `sendMessage` rejects: no worker at the other end (T215's lesson, D11). */
  dead = false
  family: CardApis['family'] = 'chrome'
  /** No `chrome.permissions` at all: not an extension page. */
  noPermissions = false

  /** The deps the presses take: one object, read freshly so a field set above is seen. */
  get apis(): CardApis {
    return {
      send: (message: unknown) => this.send(message),
      permissions: this.noPermissions ? null : this.permissions,
      activeTab: async () => this.tab,
      family: this.family,
    }
  }

  private async send(message: unknown): Promise<unknown> {
    const verb = (message as { type?: unknown }).type
    this.sent.push(message as Record<string, unknown>)
    this.log.push(`send:${String(verb)}`)
    // A worker answers after a turn, never in the same tick: the card must await.
    await new Promise((resolve) => setTimeout(resolve, 0))
    if (this.dead) throw new Error('Could not establish connection. Receiving end does not exist.')
    if (verb === 'isJoinedTab') return { ok: true, joined: this.isJoined }
    if (verb === 'switchSite') {
      return this.switchOk
        ? { ok: true, joined: true }
        : { ok: false, sentence: this.switchSentence ?? NO_ANSWER }
    }
    if (verb === 'leave') {
      return this.leaveOk
        ? { ok: true, joined: false, ...(this.leaveSentence === null ? {} : { sentence: this.leaveSentence }) }
        : { ok: false, joined: false, sentence: this.leaveSentence ?? NO_ANSWER }
    }
    return this.joinOk
      ? { ok: true }
      : { ok: false, sentence: this.joinSentence ?? NO_ANSWER }
  }
}

/** A card with the invitation typed in, as the person leaves it. */
function ready(invitation = INVITATION): CardState {
  return setInvitation(initialCard(), invitation)
}

/** A card that has joined the room, as the press's own answer leaves it. */
function joined(): CardState {
  return {
    ...ready(),
    face: 'joined',
    code: 'ABCD23',
    memberCount: 2,
    joinedTab: true,
    watching: null,
    status: JOINED_STATUS,
    tabId: 7,
  }
}

/** One view, as the background publishes it (T257's port). */
function view(over: Partial<RoomView> = {}): RoomView {
  return { ...emptyView(), ...over }
}

test('the card opens on its invitation, with nothing said yet', () => {
  const state = initialCard()
  assert.equal(state.face, 'invite')
  assert.equal(state.code, null)
  assert.equal(state.status, INVITE_STATUS)
  assert.equal(state.sentence, null)
  assert.equal(state.joinedTab, false)
  assert.equal(state.tabId, null)
})

test('the version line is the one number the manifests and the app carry', () => {
  assert.equal(versionLine('0.8.0'), 'Watch Party 0.8.0')
  // Outside the build there is no define, and the card must still say a number.
  assert.equal(version, '0.0.0')
})

test('Join writes the pending join before it asks for the site', async () => {
  const card = new FakeCard()
  const state = await pressJoin(ready(), card.apis)

  // The order D2 cannot lose: the background has the pending join (written by
  // its `join`) before the browser is asked for anything.
  assert.deepEqual(card.log, ['send:join', `request:${CHROME_PATTERN}`])

  // The pending join names this tab - the boundary is the tab (D3) - and the
  // room's own address, read by the app's parser.
  assert.equal(card.sent.length, 1)
  assert.equal(card.sent[0]?.type, 'join')
  assert.equal(card.sent[0]?.tabId, 7)
  const target = card.sent[0]?.target as { host: string; port: number; code: string }
  assert.equal(target.host, '192.168.1.5')
  assert.equal(target.port, 8123)
  assert.equal(target.code, 'ABCD23')

  // Then the card shows the room it pressed for.
  assert.equal(state.face, 'joined')
  assert.equal(state.code, 'ABCD23')
  assert.equal(state.joinedTab, true)
  assert.equal(state.sentence, null)
})

test('the prompt is the room\'s own site and never all sites', async () => {
  const chrome = new FakeCard()
  await pressJoin(ready(), chrome.apis)
  assert.deepEqual(chrome.permissions.asked, [CHROME_PATTERN])
  assert.equal(chrome.permissions.asked.length, 1)

  // Firefox 121 drops the port (bug 1362809) and its grant lives in the other
  // manifest key; the origin is still the room's own and nothing wider.
  const firefox = new FakeCard()
  firefox.family = 'firefox'
  await pressJoin(ready(), firefox.apis)
  assert.deepEqual(firefox.permissions.asked, ['http://192.168.1.5/*'])

  for (const asked of [...chrome.permissions.asked, ...firefox.permissions.asked]) {
    assert.equal(asked.includes('<all_urls>'), false)
    assert.equal(asked.includes('*://'), false)
    assert.equal(asked.includes('*.192.168.1.5'), false)
    assert.equal(asked.startsWith('http://192.168.1.5'), true)
  }
})

test('a refused grant is one sentence, and nothing half-joined is left behind', async () => {
  const card = new FakeCard()
  card.permissions.grant = 'no'
  const state = await pressJoin(ready(), card.apis)

  assert.equal(state.face, 'invite')
  assert.equal(state.joinedTab, false)
  assert.equal(state.code, null)
  assert.equal(state.sentence, SITE_NOT_GRANTED)
  // The room the press started ends with the same press: one `leave`, same tab.
  assert.deepEqual(card.log, ['send:join', `request:${CHROME_PATTERN}`, 'send:leave'])
  assert.equal(card.sent[1]?.type, 'leave')
  assert.equal(card.sent[1]?.tabId, 7)
})

test('a browser with no permissions API says so rather than prompting', async () => {
  const card = new FakeCard()
  card.noPermissions = true
  const state = await pressJoin(ready(), card.apis)
  assert.equal(state.sentence, NO_PERMISSIONS_API)
  assert.equal(state.face, 'invite')
})

test('an ask that throws is one sentence too', async () => {
  const card = new FakeCard()
  card.permissions.grant = 'throw'
  const state = await pressJoin(ready(), card.apis)
  assert.equal(state.sentence, ASK_FAILED)
  assert.equal(state.face, 'invite')
})

test('a dead worker is one sentence, and nothing is asked of the browser', async () => {
  const card = new FakeCard()
  card.dead = true
  const state = await pressJoin(ready(), card.apis)
  assert.equal(state.sentence, NO_ANSWER)
  assert.equal(state.face, 'invite')
  assert.deepEqual(card.permissions.asked, [])
})

test('the room\'s own refusal is the card\'s sentence, not a second one', async () => {
  const card = new FakeCard()
  card.joinOk = false
  card.joinSentence = UNREACHABLE_ROOM
  const state = await pressJoin(ready(), card.apis)
  assert.equal(state.sentence, UNREACHABLE_ROOM)
  assert.deepEqual(card.permissions.asked, [])
})

test('an unreadable invitation is the app\'s own sentence, and nothing is sent', async () => {
  const card = new FakeCard()
  const state = await pressJoin(ready('not a watch party link'), card.apis)
  assert.equal(state.sentence, UNREADABLE_LINK)
  assert.deepEqual(card.log, [])
})

test('a card that cannot name its tab presses nothing', async () => {
  const card = new FakeCard()
  card.tab = null
  const state = await pressJoin(ready(), card.apis)
  assert.equal(state.sentence, NO_TAB)
  assert.deepEqual(card.log, [])
})

test('the room that is gone says why, and the card is back at its invitation', () => {
  const state = cardFromView(joined(), view({ joined: false, code: null, sentence: UNREACHABLE_ROOM }))
  assert.equal(state.face, 'invite')
  assert.equal(state.joinedTab, false)
  assert.equal(state.code, null)
  assert.equal(state.sentence, UNREACHABLE_ROOM)
})

test('the view between the press and the first seat does not take the room away', () => {
  // `joinRoom` publishes a view with a code and `joined: false` before the room
  // answers; the person who just pressed Join still has their room.
  const state = cardFromView(joined(), view({ joined: false, code: 'ABCD23' }))
  assert.equal(state.face, 'joined')
  assert.equal(state.code, 'ABCD23')
})

test('the room\'s code and its count come from the background', () => {
  const state = cardFromView(initialCard(), view({ joined: true, code: 'ABCD23', memberCount: 3 }))
  assert.equal(state.face, 'joined')
  assert.equal(state.code, 'ABCD23')
  assert.equal(state.memberCount, 3)
  assert.equal(state.status, JOINED_STATUS)
})

test('Join is not offered twice for the same room', async () => {
  const card = new FakeCard()
  const state = await pressJoin(joined(), card.apis)
  assert.deepEqual(card.log, [])
  assert.equal(state.face, 'joined')
})

test('Leave ends it and the card returns to its invitation', async () => {
  const card = new FakeCard()
  const state = await pressLeave(joined(), card.apis)
  assert.deepEqual(card.log, ['send:leave'])
  assert.equal(card.sent[0]?.tabId, 7)
  assert.equal(state.face, 'invite')
  assert.equal(state.code, null)
  assert.equal(state.memberCount, 0)
  assert.equal(state.joinedTab, false)
  assert.equal(state.status, LEFT_STATUS)
  // The words are kept: a person who leaves may join the same room again.
  assert.equal(state.invitation, INVITATION)
})

test('a Leave that leaves the site granted is said in words', async () => {
  const card = new FakeCard()
  card.leaveSentence = 'The room has ended, but this browser still holds that site.'
  const state = await pressLeave(joined(), card.apis)
  assert.equal(state.face, 'invite')
  assert.equal(state.sentence, card.leaveSentence)
})

test('a Leave the worker did not answer keeps the room, and says so', async () => {
  const card = new FakeCard()
  card.dead = true
  const state = await pressLeave(joined(), card.apis)
  assert.equal(state.face, 'joined')
  assert.equal(state.code, 'ABCD23')
  assert.equal(state.sentence, NO_ANSWER)
})

test('opening on the room\'s tab shows the room; opening elsewhere shows the invitation', async () => {
  const mine = new FakeCard()
  mine.isJoined = true
  const here = await cardOnOpen(initialCard(), mine.apis)
  assert.equal(here.face, 'joined')
  assert.equal(here.joinedTab, true)
  assert.equal(here.tabId, 7)
  assert.equal(mine.sent[0]?.type, 'isJoinedTab')

  const other = new FakeCard()
  const there = await cardOnOpen(initialCard(), other.apis)
  assert.equal(there.face, 'invite')
  assert.equal(there.joinedTab, false)
  assert.equal(there.sentence, null)
})

test('a worker that does not answer at open is one sentence', async () => {
  const card = new FakeCard()
  card.dead = true
  const state = await cardOnOpen(initialCard(), card.apis)
  assert.equal(state.sentence, NO_ANSWER)
  assert.equal(state.face, 'invite')
})

test('who is in the room, in the card\'s own words', () => {
  assert.equal(memberLine(0), WAITING_MEMBERS)
  assert.equal(memberLine(1), '1 person in the room')
  assert.equal(memberLine(5), '5 people in the room')
  assert.equal(TAB_IS_ROOMS, 'This tab holds the room.')
  assert.equal(ASKING_STATUS, 'Asking this browser for the room\'s site...')
})

/* -------------------------------------------------------------------------- *
 * T265 / D2: the card names the site the room is watching, and a press grants
 * it.
 *
 * The page arrives in the background's view, because a card cannot read a tab's
 * address itself: a browser hides it until the add-on holds that origin's grant,
 * which is exactly the state the row exists for. So the view is the source, the
 * browser's `contains` decides whether the row is offered, and a press asks for
 * one pattern and then tells the background to switch and move.
 * -------------------------------------------------------------------------- */

/** The page the room moved to: a site the add-on was never switched on for. */
const PAGE = 'https://player.test:8443/watch?v=7'
/** What Chrome asks for it - the port is part of the pattern (D2). */
const PAGE_PATTERN = 'https://player.test:8443/*'

/** A joined card whose room is on `PAGE`, as the port's view leaves it. */
function onPage(over: Partial<RoomView> = {}, family: CardApis['family'] = 'chrome'): CardState {
  return cardFromView(joined(), view({ joined: true, code: 'ABCD23', page: { url: PAGE, title: null }, ...over }), family)
}

test('the view carries the room\'s page, and the card paints its address and title', () => {
  const state = cardFromView(
    joined(),
    view({ joined: true, code: 'ABCD23', page: { url: PAGE, title: 'Episode 7' } }),
    'chrome',
  )
  assert.equal(state.watching?.url, PAGE)
  assert.equal(state.watching?.title, 'Episode 7')
  assert.equal(state.watching?.site, 'player.test:8443', 'the site the row names')
  assert.equal(state.watching?.pattern, PAGE_PATTERN, 'and the one origin it asks for')
  assert.equal(state.watching?.covered, null, 'until the browser is asked')

  // A room with no page (a file room) has nothing to paint and no row.
  const none = cardFromView(joined(), view({ joined: true, code: 'ABCD23', page: null }), 'chrome')
  assert.equal(none.watching, null)
  assert.equal(showsWatchRow(none), false)
})

test('the row appears only for a site the held grant does not cover (T265)', async () => {
  const card = new FakeCard()
  // The browser holds the room's own invitation site and nothing else.
  card.permissions.held.add(CHROME_PATTERN)
  const offered = await settleWatching(onPage(), card.apis)
  assert.equal(showsWatchRow(offered), true)
  // Asking whether the browser held a site is not a question to the worker.
  assert.deepEqual(card.log, [])
  assert.deepEqual(card.permissions.asked, [])

  // A page its grant already covers offers nothing at all.
  const covering = new FakeCard()
  covering.permissions.held.add(PAGE_PATTERN)
  const covered = await settleWatching(onPage(), covering.apis)
  assert.equal(covered.watching?.covered, true)
  assert.equal(showsWatchRow(covered), false)

  // And a view that arrives again for the same page keeps the answer: views come
  // on every chat line, and the row must not flicker.
  const again = cardFromView(covered, view({ joined: true, code: 'ABCD23', page: { url: PAGE, title: null } }), 'chrome')
  assert.equal(again.watching?.covered, true)
})

test('the row asks for that one origin, then switches and moves the joined tab (T265)', async () => {
  const card = new FakeCard()
  const state = await settleWatching(onPage(), card.apis)
  assert.equal(showsWatchRow(state), true)

  const after = await pressWatch(state, card.apis)

  // The order D2 cannot lose: the browser is asked for exactly that page's origin
  // (one pattern, never all sites), and only then does the worker hear about it.
  assert.deepEqual(card.log, [`request:${PAGE_PATTERN}`, 'send:switchSite'])
  assert.deepEqual(card.permissions.asked, [PAGE_PATTERN])
  for (const asked of card.permissions.asked) {
    assert.equal(asked.includes('<all_urls>'), false)
    assert.equal(asked, PAGE_PATTERN)
  }

  // The verb names this card's tab and the page the room is on - the background
  // registers that site and takes that tab, and no other, there.
  assert.equal(card.sent.length, 1)
  assert.equal(card.sent[0]?.type, 'switchSite')
  assert.equal(card.sent[0]?.tabId, 7)
  assert.equal(card.sent[0]?.url, PAGE)

  // The site is the browser's now, so the row is gone and nothing failed.
  assert.equal(showsWatchRow(after), false)
  assert.equal(after.sentence, null)
  assert.equal(after.face, 'joined')
})

test('the row\'s ask is the page\'s own site in each browser\'s grammar (T265)', async () => {
  const firefox = new FakeCard()
  firefox.family = 'firefox'
  const state = await settleWatching(onPage({}, 'firefox'), firefox.apis)
  // Firefox 121 drops the port (bug 1362809); the origin is still that site's.
  assert.equal(state.watching?.pattern, 'https://player.test/*')
  assert.equal(state.watching?.site, 'player.test')
  await pressWatch(state, firefox.apis)
  assert.deepEqual(firefox.permissions.asked, ['https://player.test/*'])
})

test('a refused grant is one sentence, and the row is still offered (T265)', async () => {
  const card = new FakeCard()
  card.permissions.grant = 'no'
  const state = await pressWatch(await settleWatching(onPage(), card.apis), card.apis)
  assert.equal(state.sentence, SITE_NOT_GRANTED)
  assert.equal(state.face, 'joined', 'the room is not this press\'s to end')
  assert.equal(showsWatchRow(state), true, 'the site can be asked for again')
  assert.deepEqual(card.sent, [], 'and the worker is told nothing')
})

test('a browser with no permissions API says so rather than switching (T265)', async () => {
  const card = new FakeCard()
  card.noPermissions = true
  const state = await pressWatch(await settleWatching(onPage(), card.apis), card.apis)
  assert.equal(state.sentence, NO_PERMISSIONS_API)
  assert.deepEqual(card.sent, [])
})

test('a registration the background refused is its own sentence (T265)', async () => {
  const card = new FakeCard()
  card.switchOk = false
  card.switchSentence = 'That site was granted, but the add-on could not switch itself on for it. Press Join again.'
  const state = await pressWatch(await settleWatching(onPage(), card.apis), card.apis)
  assert.equal(state.sentence, card.switchSentence)
  assert.equal(state.face, 'joined')
  // The site was granted, so the row goes: the failure is the registration's, and
  // the sentence says which.
  assert.equal(showsWatchRow(state), false)
})

test('a tab the background cannot find is one sentence too, and the card is never blank (T265)', async () => {
  const card = new FakeCard()
  card.switchOk = false
  card.switchSentence = 'The add-on could not find that tab; it may have been closed.'
  const state = await pressWatch(await settleWatching(onPage(), card.apis), card.apis)
  assert.equal(state.sentence, card.switchSentence)
  assert.notEqual(state.status, '')

  // An answer with no sentence at all is still said, never swallowed.
  const quiet = new FakeCard()
  quiet.switchOk = false
  const silent = await pressWatch(await settleWatching(onPage(), quiet.apis), quiet.apis)
  assert.equal(silent.sentence, NO_ANSWER)

  // A dead worker is the same rule.
  const dead = new FakeCard()
  dead.dead = true
  const lost = await pressWatch(await settleWatching(onPage(), dead.apis), dead.apis)
  assert.equal(lost.sentence, NO_ANSWER)
})

test('a card with no page to name says so and asks nothing (T265)', async () => {
  const card = new FakeCard()
  const state = await pressWatch(joined(), card.apis)
  assert.equal(state.sentence, NO_PAGE_SITE)
  assert.deepEqual(card.log, [])
  assert.equal(WATCH_STATUS, 'Asking this browser for that site...')
})

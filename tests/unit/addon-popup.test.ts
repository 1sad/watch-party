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
  NOT_ROOMS_TAB,
  TAB_IS_ROOMS,
  WAITING_MEMBERS,
  WATCH_STATUS,
  cardFromView,
  cardOnOpen,
  initialCard,
  memberLine,
  paintCard,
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
  /** Each `request` call's own origins: a Join makes exactly one (T270). */
  readonly calls: string[][] = []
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
    this.calls.push([...origins])
    // One line per call, so the card's log says how many prompts it made (T270).
    this.log.push(`request:${origins.join(',')}`)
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
  /**
   * What the background's `roomPage` read answers (T270): the page the room is
   * watching, or null for a room watching nothing and for a read that ran out.
   */
  roomPage: { url: string; title: string | null } | null = null
  /** Whether that read answers `ok` at all: false is the read that named nothing. */
  roomPageOk = true
  /** What `switchSite` answers (T265): the registration or the move went wrong. */
  switchOk = true
  switchSentence: string | null = null
  leaveOk = true
  /**
   * The one sentence `leave` adds, when it has one. A refusal has none of its own:
   * the background answers a tab that is not the room's with `{ ok: false }` alone
   * (D3, T267), so this fake does the same rather than inventing `NO_ANSWER`.
   */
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
    if (verb === 'roomPage') return { ok: this.roomPageOk, page: this.roomPage }
    if (verb === 'switchSite') {
      return this.switchOk
        ? { ok: true, joined: true }
        : { ok: false, sentence: this.switchSentence ?? NO_ANSWER }
    }
    if (verb === 'leave') {
      // The shape `handleTabRequest` really answers in: no sentence unless the
      // background has one to give (T262's two are `leaveSentence` here).
      const sentence = this.leaveSentence === null ? {} : { sentence: this.leaveSentence }
      return { ok: this.leaveOk, joined: false, ...sentence }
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
  // its `join`) before the browser is asked for anything - and (T270) the room's
  // own state is read between them, so the one prompt can name both origins.
  assert.deepEqual(card.log, ['send:join', 'send:roomPage', `request:${CHROME_PATTERN}`])

  // The pending join names this tab - the boundary is the tab (D3) - and the
  // room's own address, read by the app's parser.
  assert.equal(card.sent.length, 2)
  assert.equal(card.sent[0]?.type, 'join')
  assert.equal(card.sent[0]?.tabId, 7)
  const target = card.sent[0]?.target as { host: string; port: number; code: string }
  assert.equal(target.host, '192.168.1.5')
  assert.equal(target.port, 8123)
  assert.equal(target.code, 'ABCD23')
  assert.equal(card.sent[1]?.type, 'roomPage', 'and the read names the same tab')
  assert.equal(card.sent[1]?.tabId, 7)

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
  assert.deepEqual(card.log, ['send:join', 'send:roomPage', `request:${CHROME_PATTERN}`, 'send:leave'])
  assert.equal(card.sent[2]?.type, 'leave')
  assert.equal(card.sent[2]?.tabId, 7)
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
  // T267: a view is painted only into the room's own tab (D3), and `joinedTab` is
  // what being that tab means - so the card that reads the room is the joined one.
  const here: CardState = { ...initialCard(), joinedTab: true, tabId: 7 }
  const state = cardFromView(here, view({ joined: true, code: 'ABCD23', memberCount: 3 }))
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

/* -------------------------------------------------------------------------- *
 * T270 / ADR-065 (amended by the owner's 2026-11-29 answer): Join asks once, for
 * both origins.
 *
 * A room whose film sits on another site used to need two presses - Join, then
 * `Watch on <site>` - because the first prompt named the invitation's origin
 * alone. Now the press reads the room's own state between the pending join and
 * the prompt, and asks for both in one call: the tab still moves and the panel
 * still opens from `permissions.onAdded`, so the person presses nothing twice.
 * `Watch on <site>` keeps the one case it was for: a room that moves to a third
 * site *after* this press.
 * -------------------------------------------------------------------------- */

test('Join asks for the room\'s site and its film site in one prompt (T270)', async () => {
  const card = new FakeCard()
  card.roomPage = { url: PAGE, title: 'Episode 7' }
  const state = await pressJoin(ready(), card.apis)

  // Exactly one `permissions.request`, carrying both origins: the invitation's
  // own (Chrome keeps the port) and the page the room is watching (D2, amended).
  assert.deepEqual(card.permissions.calls, [[CHROME_PATTERN, PAGE_PATTERN]])
  assert.deepEqual(card.log, ['send:join', 'send:roomPage', `request:${CHROME_PATTERN},${PAGE_PATTERN}`])

  // The press still lands the room, with no second press behind it.
  assert.equal(state.face, 'joined')
  assert.equal(state.code, 'ABCD23')
  assert.equal(state.sentence, null)

  // Both sites are the browser's now, which is what makes one Leave able to give
  // both back and `Watch on <site>` unnecessary for either (below).
  assert.deepEqual([...card.permissions.held], [CHROME_PATTERN, PAGE_PATTERN])
  for (const asked of card.permissions.asked) {
    assert.equal(asked.includes('<all_urls>'), false, 'two origins are two patterns, never all sites')
  }
})

test('the second origin is written in this browser\'s grammar (T270)', async () => {
  const firefox = new FakeCard()
  firefox.family = 'firefox'
  firefox.roomPage = { url: PAGE, title: null }
  await pressJoin(ready(), firefox.apis)
  // Firefox 121 drops the port in both patterns (bug 1362809); the origins are
  // still those two sites and nothing wider.
  assert.deepEqual(firefox.permissions.calls, [['http://192.168.1.5/*', 'https://player.test/*']])
})

test('a room watching nothing asks for the invitation\'s origin alone (T270)', async () => {
  // `roomPage` is null: the room has no page, and the read finds nothing to add.
  const card = new FakeCard()
  const state = await pressJoin(ready(), card.apis)
  assert.deepEqual(card.permissions.calls, [[CHROME_PATTERN]])
  assert.deepEqual(card.log, ['send:join', 'send:roomPage', `request:${CHROME_PATTERN}`])
  assert.equal(state.face, 'joined', 'the join still lands: the read is not the press')
})

test('a read that names no site is the invitation\'s origin alone, never a dead Join (T270)', async () => {
  // The background answers but names no page: a room that did not answer in time.
  const quiet = new FakeCard()
  quiet.roomPageOk = false
  const state = await pressJoin(ready(), quiet.apis)
  assert.deepEqual(quiet.permissions.calls, [[CHROME_PATTERN]])
  assert.equal(state.face, 'joined')

  // And a page the browser cannot hold a grant for (a file room) is the same
  // single origin: `pageSite` is the one grammar, and it refuses this address.
  const local = new FakeCard()
  local.roomPage = { url: 'file:///C:/films/a.mkv', title: null }
  await pressJoin(ready(), local.apis)
  assert.deepEqual(local.permissions.calls, [[CHROME_PATTERN]])
})

test('a film on the room\'s own server is one origin, not two (T270)', async () => {
  const card = new FakeCard()
  card.roomPage = { url: 'http://192.168.1.5:8123/film.html', title: null }
  await pressJoin(ready(), card.apis)
  assert.deepEqual(card.permissions.calls, [[CHROME_PATTERN]], 'the same pattern twice is one site')
})

test('after the one press, `Watch on <site>` is offered for neither origin (T270)', async () => {
  const card = new FakeCard()
  card.roomPage = { url: PAGE, title: null }
  await pressJoin(ready(), card.apis)

  // The room's film page: its grant is one this press took, so the row is not
  // offered - the room lands with its chat already on it.
  const onFilm = await settleWatching(onPage(), card.apis)
  assert.equal(onFilm.watching?.covered, true)
  assert.equal(showsWatchRow(onFilm), false)

  // The room's own server, when the room is on a page there: the same answer, for
  // the other origin this press granted.
  const serverPage = cardFromView(
    joined(),
    view({ joined: true, code: 'ABCD23', page: { url: 'http://192.168.1.5:8123/film.html', title: null } }),
    'chrome',
  )
  const onServer = await settleWatching(serverPage, card.apis)
  assert.equal(onServer.watching?.pattern, CHROME_PATTERN)
  assert.equal(onServer.watching?.covered, true)
  assert.equal(showsWatchRow(onServer), false)

  // Both origins are in the one list Leave releases (T266's list).
  assert.deepEqual([...card.permissions.held].sort(), [CHROME_PATTERN, PAGE_PATTERN].sort())
})


/* -------------------------------------------------------------------------- *
 * T267 / D2, D3: the card never claims a room it cannot show.
 *
 * Two truths the card used to break. A join whose one injection the page refused
 * (`SCRIPT_NOT_INJECTED`) is a room that is joined with no panel on the page, and
 * the sentence saying so must outlive the card being closed and opened again -
 * otherwise the card reads "You are in the room" over an empty page. And the room
 * is the joined tab's (D3), so a card open in any other tab is a stranger to it:
 * one chat line there must not put a room, a roster and a Leave on it.
 * -------------------------------------------------------------------------- */

/**
 * The words the background gives a join whose one injection the tab refused
 * (`background.ts`'s `SCRIPT_NOT_INJECTED`), written out rather than imported:
 * this file drives the card alone, and importing the worker would register its
 * listeners in this process.
 */
const INJECTION_REFUSED =
  'The room is joined, but this tab would not take the add-on\'s panel; reload the page to see the room.'

/**
 * The card's markup, as far as `paintCard` reads it: every id it names, with the
 * three things it sets. Leave lives inside `#room` in `extension/popup.html`, so a
 * hidden room is a card with no Leave on it.
 */
function painted(state: CardState): Map<string, { hidden: boolean; text: string }> {
  const elements = new Map<
    string,
    { hidden: boolean; textContent: string; disabled: boolean; value: string }
  >()
  const doc = {
    getElementById: (id: string) => {
      const found = elements.get(id) ?? { hidden: false, textContent: '', disabled: false, value: '' }
      elements.set(id, found)
      return found
    },
  } as unknown as Document
  paintCard(doc, state)
  const shown = new Map<string, { hidden: boolean; text: string }>()
  for (const [id, element] of elements) shown.set(id, { hidden: element.hidden, text: element.textContent })
  return shown
}

test('a join whose panel never appeared is still said when the card is reopened (T267)', async () => {
  // The room joined, the tab moved, the page refused the one injection: the view
  // carries the sentence, and the page the room is on with it (T261, T265).
  const refused = cardFromView(
    joined(),
    view({ joined: true, code: 'ABCD23', page: { url: PAGE, title: null }, sentence: INJECTION_REFUSED }),
  )
  assert.equal(refused.sentence, INJECTION_REFUSED)
  assert.equal(refused.watching?.url, PAGE)

  // The card is closed, and opened again on the same tab: the background still says
  // this tab is the room's, and that answer is not the sentence's to wipe.
  const card = new FakeCard()
  card.isJoined = true
  const reopened = await cardOnOpen(refused, card.apis)
  assert.equal(reopened.face, 'joined')
  assert.equal(reopened.sentence, INJECTION_REFUSED, 'never "you are in the room" over an empty page')
  assert.notEqual(reopened.sentence, NO_ANSWER)
  assert.equal(reopened.watching?.url, PAGE, 'and the page it is about survives with it')

  // The row the sentence is about is offered beside it: the page's origin is not one
  // the add-on holds, so Watch on <site> is the press that fixes the page.
  const settled = await settleWatching(reopened, card.apis)
  assert.equal(showsWatchRow(settled), true)
  const markup = painted(settled)
  assert.equal(markup.get('error')?.hidden, false)
  assert.equal(markup.get('error')?.text, INJECTION_REFUSED)
  assert.equal(markup.get('watch-site')?.hidden, false)
  assert.equal(markup.get('watch-site')?.text, 'Watch on player.test:8443')
})

test('a card in a tab that is not the room\'s shows no room, no roster and no Leave (T267)', async () => {
  // This tab is not the room's: the background says so, and the card is the
  // invitation (D3).
  const card = new FakeCard()
  const opened = await cardOnOpen(initialCard(), card.apis)
  assert.equal(opened.face, 'invite')
  assert.equal(opened.joinedTab, false)

  // One chat line arrives on the same port every card in the room would open - and
  // it changes nothing about a card that is not the room's.
  const after = cardFromView(
    opened,
    view({ joined: true, code: 'ABCD23', memberCount: 4, page: { url: PAGE, title: 'Episode 7' } }),
  )
  assert.equal(after.face, 'invite', 'no room face')
  assert.equal(after.code, null, 'no room')
  assert.equal(after.memberCount, 0, 'no roster')
  assert.equal(after.watching, null, 'and no page to offer')
  assert.equal(after.sentence, null)

  const markup = painted(after)
  assert.equal(markup.get('room')?.hidden, true, 'the room section, and the Leave inside it, stay hidden')
  assert.equal(markup.get('watch-site')?.hidden, true)
  assert.equal(markup.get('room-members')?.text, '')

  // A view that says the room is gone is not this card's either: a stranger learns
  // nothing about the room, in either direction.
  const ended = cardFromView(opened, view({ joined: false, code: null, sentence: UNREACHABLE_ROOM }))
  assert.equal(ended.sentence, null)
  assert.equal(ended.face, 'invite')
})

test('a Leave the background refuses reads as a refusal, and the card stays painted (T267)', async () => {
  const card = new FakeCard()
  // The background's own answer for a tab that is not the room's (D3): no, and no
  // sentence with it - the card used to print NO_ANSWER over this.
  card.leaveOk = false
  const state = await pressLeave(joined(), card.apis)

  assert.equal(state.sentence, NOT_ROOMS_TAB)
  assert.notEqual(state.sentence, NO_ANSWER, 'the add-on answered, and said no')
  assert.equal(NOT_ROOMS_TAB, 'That tab is not the one the room belongs to.')

  // Painted, not blank: the room it was showing stays, with the refusal beside it.
  assert.equal(state.face, 'joined')
  assert.equal(state.code, 'ABCD23')
  assert.notEqual(state.status, '')
  const markup = painted(state)
  assert.equal(markup.get('error')?.hidden, false)
  assert.equal(markup.get('error')?.text, NOT_ROOMS_TAB)
  assert.equal(markup.get('room')?.hidden, false)
})

test('a card in the room\'s tab with its panel is unchanged (T267)', () => {
  // The rule T267 adds is about other tabs: the joined tab still takes the view's
  // room - its code, its count, its page, and no sentence when nothing failed.
  const state = cardFromView(
    joined(),
    view({ joined: true, code: 'ABCD23', memberCount: 3, page: { url: PAGE, title: 'Episode 7' } }),
  )
  assert.equal(state.face, 'joined')
  assert.equal(state.code, 'ABCD23')
  assert.equal(state.memberCount, 3)
  assert.equal(state.sentence, null)
  assert.equal(state.watching?.url, PAGE)

  const markup = painted(state)
  assert.equal(markup.get('room')?.hidden, false)
  assert.equal(markup.get('room-code')?.text, 'Room ABCD23')
  assert.equal(markup.get('room-members')?.text, '3 people in the room')
  assert.equal(markup.get('room-tab')?.text, TAB_IS_ROOMS)
  assert.equal(markup.get('error')?.hidden, true)
  assert.equal(markup.get('room-title')?.text, 'Episode 7')
})

test('the "would not take the panel" sentence goes once the view says the panel is there (T274)', () => {
  // The join completed while the tab was still navigating: the background's view
  // carried the sentence, and the card painted it (T261).
  const refused = cardFromView(
    joined(),
    view({ joined: true, code: 'ABCD23', page: { url: PAGE, title: null }, sentence: INJECTION_REFUSED }),
  )
  assert.equal(refused.sentence, INJECTION_REFUSED)

  // The panel arrives (the background's re-check/repair saw it, or a content
  // script connected) and the view no longer carries the sentence. The card
  // repaints the room without it: the claim was about the panel, and the panel
  // is there.
  const present = cardFromView(
    refused,
    view({ joined: true, code: 'ABCD23', page: { url: PAGE, title: null } }),
  )
  assert.equal(present.face, 'joined')
  assert.equal(present.joinedTab, true)
  assert.equal(present.sentence, null)
  const markup = painted(present)
  assert.equal(markup.get('error')?.hidden, true, 'the error line is gone')
  assert.equal(markup.get('room')?.hidden, false, 'and the room is still the card\'s')
})

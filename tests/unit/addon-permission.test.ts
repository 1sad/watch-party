/**
 * T256 / D2: one site at a time, the room's own origin, and every refusal a value.
 *
 * `extension/src/permission.ts` is the only place the pattern arithmetic lives
 * (the card, T259, calls it; nothing else builds an `http://...` string), so the
 * cases below are the whole proof of what the browser is asked for.
 *
 * A fake `chrome.permissions` stands in for the browser: it records every ask,
 * holds the sites it granted, and can answer yes, no, or throw - the three ways
 * a real prompt comes back. Chrome and Firefox are both checked for the same
 * invitation, because only they know their own match-pattern grammar (bug
 * 1362809 drops Firefox's port).
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ASK_FAILED,
  NO_PERMISSIONS_API,
  SITE_NOT_GRANTED,
  dropSite,
  hasSite,
  permissionsApi,
  requestSite,
  sitePattern,
  type PermissionsLike,
  type SiteFamily,
  type SiteReading,
} from '../../extension/src/permission.ts'
import { UNREADABLE_LINK } from '../../src/ui/join.ts'

/** One fake `chrome.permissions`: records the asks, keeps what it granted. */
class FakePermissions implements PermissionsLike {
  /** The sites this browser currently grants. */
  readonly held = new Set<string>()
  /** Every origin passed to `request`, in order. */
  readonly asked: string[] = []
  /** Each `request` call's own origins, so a test can count the calls (T270). */
  readonly calls: string[][] = []
  /** Every origin passed to `remove`. */
  readonly removed: string[] = []
  /** Every origin passed to `contains`. */
  readonly checked: string[] = []
  /** What the next `request` answers: the person's press, granted or not. */
  grant: 'yes' | 'no' | 'throw' = 'yes'
  /** What the next `remove` answers. */
  drop: 'yes' | 'no' | 'throw' = 'yes'
  /** What the next `contains` answers: the truth, or a throw. */
  containsMode: 'truth' | 'throw' = 'truth'

  async request({ origins }: { origins: string[] }): Promise<boolean> {
    this.asked.push(...origins)
    this.calls.push([...origins])
    if (this.grant === 'throw') throw new Error('This function must be called during a user gesture')
    if (this.grant === 'no') return false
    for (const origin of origins) this.held.add(origin)
    return true
  }

  async remove({ origins }: { origins: string[] }): Promise<boolean> {
    this.removed.push(...origins)
    if (this.drop === 'throw') throw new Error('remove failed')
    if (this.drop === 'no') return false
    let dropped = false
    for (const origin of origins) dropped = this.held.delete(origin) || dropped
    return dropped
  }

  async contains({ origins }: { origins: string[] }): Promise<boolean> {
    this.checked.push(...origins)
    if (this.containsMode === 'throw') throw new Error('contains failed')
    return origins.every((origin) => this.held.has(origin))
  }
}

/** What the card does: read the invitation, and ask only if it is a site (T259's order). */
async function pressJoin(
  api: PermissionsLike | null,
  invitation: string,
  family: SiteFamily,
): Promise<{ reading: SiteReading; answer: Awaited<ReturnType<typeof requestSite>> | null }> {
  const reading = sitePattern(invitation, family)
  if (reading.kind === 'refused') return { reading, answer: null }
  return { reading, answer: await requestSite(api, [reading.pattern]) }
}

const FULL_ADDRESS = 'http://192.168.1.5:8123/join?c=ABCDEF'
const CUSTOM_LINK = 'watchparty://join?h=192.168.1.5&p=8123&c=ABCDEF'
const CHROME_PATTERN = 'http://192.168.1.5:8123/*'
const FIREFOX_PATTERN = 'http://192.168.1.5/*'

test('the invitation on screen is one origin, and Chrome keeps the port (Accept)', async () => {
  const reading = sitePattern(FULL_ADDRESS, 'chrome')
  assert.deepEqual(reading, {
    kind: 'pattern',
    pattern: CHROME_PATTERN,
    origin: 'http://192.168.1.5:8123',
    target: {
      host: '192.168.1.5',
      port: 8123,
      code: 'ABCDEF',
      socketUrl: 'ws://192.168.1.5:8123/',
    },
  })
})

test('the same invitation under Firefox has no port in its pattern, and its origin still does', () => {
  const reading = sitePattern(FULL_ADDRESS, 'firefox')
  assert.equal(reading.kind, 'pattern')
  if (reading.kind !== 'pattern') return
  assert.equal(reading.pattern, FIREFOX_PATTERN, 'Firefox match patterns reject a port (bug 1362809)')
  assert.equal(reading.origin, 'http://192.168.1.5:8123', 'the site itself is the same origin in both browsers')
})

test('the app own watchparty:// link is the same site as the plain address', () => {
  for (const family of ['chrome', 'firefox'] as const) {
    const plain = sitePattern(FULL_ADDRESS, family)
    const custom = sitePattern(CUSTOM_LINK, family)
    assert.deepEqual(custom, plain, `${family}: one parser, so one reading for both shapes (ADR-054)`)
  }
})

test('a room on port 80 is still one origin, whichever family asks', () => {
  // The plain address cannot carry port 80 - `new URL` drops a default port, and
  // the app's parser refuses an invitation with no port - so this shape is the
  // one that reaches the arithmetic with 80 in it.
  const reading = sitePattern('watchparty://join?h=10.0.0.7&p=80&c=ZZZZZZ', 'chrome')
  assert.equal(reading.kind, 'pattern')
  if (reading.kind !== 'pattern') return
  assert.equal(reading.pattern, 'http://10.0.0.7:80/*')
  assert.equal(reading.origin, 'http://10.0.0.7:80')

  const firefox = sitePattern('watchparty://join?h=10.0.0.7&p=80&c=ZZZZZZ', 'firefox')
  assert.equal(firefox.kind, 'pattern')
  if (firefox.kind !== 'pattern') return
  assert.equal(firefox.pattern, 'http://10.0.0.7/*')
})

test('a malformed invitation is a refusal naming why, and the browser is asked nothing', async () => {
  const api = new FakePermissions()
  const { reading, answer } = await pressJoin(api, 'not a link at all', 'chrome')

  assert.deepEqual(reading, { kind: 'refused', reason: 'unreadable', sentence: UNREADABLE_LINK })
  assert.equal(answer, null, 'nothing is asked when the invitation cannot be read')
  assert.deepEqual(api.asked, [], 'permissions.request was never called')
  assert.deepEqual(api.checked, [])
  assert.deepEqual(api.removed, [])
})

test('the ticket example c=ABCD is not an invitation the app can read: a room code is six characters', async () => {
  // D2 says the card reads the invitation with the app's own parser, and that
  // parser wants §4.1's six characters (`ROOM_CODE_LENGTH`). So the ticket's
  // literal example is a refusal here, not a site, and the browser is not asked.
  const api = new FakePermissions()
  const { reading, answer } = await pressJoin(api, 'http://192.168.1.5:8123/join?c=ABCD', 'chrome')
  assert.deepEqual(reading, { kind: 'refused', reason: 'unreadable', sentence: UNREADABLE_LINK })
  assert.equal(answer, null)
  assert.deepEqual(api.asked, [])
})

test('a foreign invitation is refused too: the add-on never asks for a site the app cannot serve', async () => {
  const api = new FakePermissions()
  for (const invitation of ['https://example.com/join?c=ABCDEF', 'ftp://192.168.1.5:8123/join?c=ABCDEF']) {
    const { reading, answer } = await pressJoin(api, invitation, 'chrome')
    assert.deepEqual(reading, { kind: 'refused', reason: 'unreadable', sentence: UNREADABLE_LINK })
    assert.equal(answer, null)
  }
  assert.deepEqual(api.asked, [], 'a foreign scheme asks the browser nothing')
})

test('granted: the press asks for the one origin and the browser keeps it', async () => {
  const api = new FakePermissions()
  const { reading, answer } = await pressJoin(api, FULL_ADDRESS, 'chrome')
  assert.equal(reading.kind, 'pattern')
  assert.deepEqual(answer, { kind: 'granted', pattern: CHROME_PATTERN })
  assert.deepEqual(api.asked, [CHROME_PATTERN], 'exactly one origin, with the port Chrome needs')
  assert.ok(api.held.has(CHROME_PATTERN))
})

test('one press asks for both of a join\'s origins in one call (T270, ADR-065 amended)', async () => {
  const api = new FakePermissions()
  const film = 'https://player.test/*'
  const answer = await requestSite(api, [CHROME_PATTERN, film])

  // One call, both origins in it: the person answers one prompt, and the answer
  // is named for the first origin it was asked - the room's own.
  assert.deepEqual(api.calls, [[CHROME_PATTERN, film]])
  assert.deepEqual(answer, { kind: 'granted', pattern: CHROME_PATTERN })
  assert.ok(api.held.has(CHROME_PATTERN) && api.held.has(film), 'both sites are the browser\'s now')
  for (const asked of api.asked) {
    assert.equal(asked.includes('<all_urls>'), false, 'two origins are two patterns, not all sites')
  }

  // A refused prompt is one refusal for the whole call, named for the room's own
  // origin: nothing is half-granted.
  const refused = new FakePermissions()
  refused.grant = 'no'
  assert.deepEqual(await requestSite(refused, [CHROME_PATTERN, film]), {
    kind: 'denied',
    pattern: CHROME_PATTERN,
    sentence: SITE_NOT_GRANTED,
  })
  assert.equal(refused.held.size, 0)
})

test('refused: a browser that answers no is a value, and the site is not granted', async () => {
  const api = new FakePermissions()
  api.grant = 'no'
  const answer = await requestSite(api, [CHROME_PATTERN])
  assert.deepEqual(answer, { kind: 'denied', pattern: CHROME_PATTERN, sentence: SITE_NOT_GRANTED })
  assert.ok(!api.held.has(CHROME_PATTERN), 'a refused prompt grants nothing')
  assert.deepEqual(await hasSite(api, CHROME_PATTERN), { kind: 'absent', pattern: CHROME_PATTERN })
})

test('a call that throws is a refusal value, not an exception', async () => {
  const api = new FakePermissions()
  api.grant = 'throw'
  const answer = await requestSite(api, [CHROME_PATTERN])
  assert.deepEqual(answer, { kind: 'refused', pattern: CHROME_PATTERN, reason: 'failed', sentence: ASK_FAILED })

  api.containsMode = 'throw'
  assert.deepEqual(await hasSite(api, CHROME_PATTERN), {
    kind: 'refused',
    pattern: CHROME_PATTERN,
    reason: 'failed',
    sentence: ASK_FAILED,
  })
})

test('no permissions API at all is a refusal value naming why', async () => {
  assert.equal(permissionsApi(), null, 'a unit test is not an extension page, so there is no chrome.permissions')
  for (const method of [
    () => requestSite(null, [CHROME_PATTERN]),
    () => dropSite(null, CHROME_PATTERN),
    () => hasSite(null, CHROME_PATTERN),
  ]) {
    assert.deepEqual(await method(), {
      kind: 'refused',
      pattern: CHROME_PATTERN,
      reason: 'unavailable',
      sentence: NO_PERMISSIONS_API,
    })
  }
})

test('hasSite reads the browser: held when it is granted, absent when it is not', async () => {
  const api = new FakePermissions()
  assert.deepEqual(await hasSite(api, CHROME_PATTERN), { kind: 'absent', pattern: CHROME_PATTERN })
  assert.deepEqual(api.checked, [CHROME_PATTERN])

  await requestSite(api, [CHROME_PATTERN])
  assert.deepEqual(await hasSite(api, CHROME_PATTERN), { kind: 'held', pattern: CHROME_PATTERN })
})

test('Leave drops one site and leaves a second granted site alone (D2)', async () => {
  const api = new FakePermissions()
  const one = sitePattern('http://192.168.1.5:8123/join?c=ABCDEF', 'chrome')
  const two = sitePattern('http://192.168.1.9:9000/join?c=WXYZAB', 'chrome')
  assert.ok(one.kind === 'pattern' && two.kind === 'pattern')
  if (one.kind !== 'pattern' || two.kind !== 'pattern') return

  await requestSite(api, [one.pattern])
  await requestSite(api, [two.pattern])
  assert.deepEqual([...api.held].sort(), [one.pattern, two.pattern].sort())

  assert.deepEqual(await dropSite(api, one.pattern), { kind: 'dropped', pattern: one.pattern })
  assert.deepEqual(api.removed, [one.pattern], 'only the site being left is removed')
  assert.ok(!api.held.has(one.pattern), 'the left site is gone')
  assert.ok(api.held.has(two.pattern), 'the other room is untouched')
  assert.deepEqual(await hasSite(api, two.pattern), { kind: 'held', pattern: two.pattern })
})

test('a drop the browser does not make is kept, and a throwing drop is a refusal', async () => {
  const api = new FakePermissions()
  api.drop = 'no'
  assert.deepEqual(await dropSite(api, CHROME_PATTERN), { kind: 'kept', pattern: CHROME_PATTERN })

  api.drop = 'throw'
  assert.deepEqual(await dropSite(api, CHROME_PATTERN), {
    kind: 'refused',
    pattern: CHROME_PATTERN,
    reason: 'failed',
    sentence: ASK_FAILED,
  })
})

test('no pattern this module builds is ever <all_urls>, a wildcard host, or a path (Accept)', () => {
  const oneOrigin = /^http:\/\/[A-Za-z0-9.-]+(:\d{1,5})?\/\*$/
  const invitations = [
    FULL_ADDRESS,
    CUSTOM_LINK,
    'http://localhost:8123/join?c=ABCDEF',
    'http://host.example.com:65535/join?c=ABCDEF',
    'watchparty://join?h=10.0.0.7&p=80&c=ZZZZZZ',
    'http://192.168.1.5:8123/join?c=ABCDEF&extra=1#frag',
  ]

  for (const invitation of invitations) {
    for (const family of ['chrome', 'firefox'] as const) {
      const reading = sitePattern(invitation, family)
      assert.equal(reading.kind, 'pattern', `${invitation} is a site`)
      if (reading.kind !== 'pattern') continue
      assert.notEqual(reading.pattern, '<all_urls>')
      assert.ok(!reading.pattern.includes('<all_urls>'), `${family}: ${reading.pattern} names no site set`)
      assert.match(reading.pattern, oneOrigin, `${family}: ${reading.pattern} is one origin and a /*`)
      assert.ok(!reading.pattern.includes('*.'), `${family}: ${reading.pattern} does not widen the host`)
    }
  }
})

/**
 * T256 / D2: one site at a time, and it is the room's own origin.
 *
 * This is the only place that turns an invitation into the site to ask for, and
 * the only place that asks. The invitation is read by the app's own parser
 * (`src/ui/join.ts`, never a copy - D2), so there is still one parser for both
 * surfaces, and what comes out of it is one origin: no path pattern, no wildcard
 * host, and never `<all_urls>`. A site's grant is one origin's grant (D3), so the
 * match pattern is that origin plus `/*` and nothing else.
 *
 * The two families spell the same origin differently, because Firefox match
 * patterns reject a port:
 *
 *   the invitation   http://192.168.1.5:8123/join?c=ABCD
 *   Chrome           http://192.168.1.5:8123/*    a port is part of a match pattern
 *   Firefox          http://192.168.1.5/*         port dropped: bug 1362809,
 *                                                 https://bugzilla.mozilla.org/show_bug.cgi?id=1362809
 *                                                 (MDN, Match patterns: "Chrome: <scheme>://<host>:<port>/<path>")
 *
 * Firefox also carries its optional grant in `optional_permissions` rather than
 * Chrome's `optional_host_permissions` (it has no such key before 128+); that is
 * the manifests' half (T255), not this file's.
 *
 * Every refusal is a value, never an exception (T256): a malformed or foreign
 * invitation, a browser that offers no `permissions` API, and a call that throws
 * all come back as one of the branches below, each naming why. The card shows
 * the sentence and the background reads the rest.
 *
 * Log lines stay ASCII (AGENTS.md rule 10).
 */
import { readJoinLink, type JoinTarget } from '../../src/ui/join.ts'

/** Which browser's match-pattern grammar this ask is written for (D2). */
export type SiteFamily = 'chrome' | 'firefox'

/**
 * What `sitePattern` read: the one pattern to ask for, or the one refusal.
 *
 * `refused` means the invitation is not one the app can read at all - malformed,
 * a foreign scheme, no room code - and the app's own parser already has the one
 * refusal and the one sentence for all of those (`UNREADABLE_LINK`, T3b), so no
 * second sentence is invented here. Nothing is asked of the browser then.
 */
export type SiteReading =
  | {
      kind: 'pattern'
      /** What `permissions.request` is given: this origin, and nothing wider. */
      pattern: string
      /** The room's own origin, e.g. `http://192.168.1.5:8123` - the site the card names. */
      origin: string
      /** The same reading for both families: host, port, code, and the socket's address. */
      target: JoinTarget
    }
  | { kind: 'refused'; reason: 'unreadable'; sentence: string }

/** Why the browser did not answer an ask at all - a value, not a throw (T256). */
export type RefusalReason = 'unavailable' | 'failed'

/**
 * One answer from the browser about one site.
 *
 * `granted` / `denied` are `permissions.request`: the person pressed something
 * and the browser (or the person, at the prompt) said yes or no. `held` /
 * `absent` are `permissions.contains`. `dropped` / `kept` are
 * `permissions.remove`: the browser either took the site away or said it is
 * still there. `refused` is the ask that could not be made or answered - no API,
 * or a call that threw - and carries the reason and the one sentence to show.
 */
export type SiteAnswer =
  | { kind: 'granted'; pattern: string }
  | { kind: 'denied'; pattern: string; sentence: string }
  | { kind: 'held'; pattern: string }
  | { kind: 'absent'; pattern: string }
  | { kind: 'dropped'; pattern: string }
  | { kind: 'kept'; pattern: string }
  | { kind: 'refused'; pattern: string; reason: RefusalReason; sentence: string }

/** The browser was asked and answered no (Chrome's and Firefox's own prompt). */
export const SITE_NOT_GRANTED = 'That site was not granted.'

/** There is no `chrome.permissions` here: not an extension page, or a unit test. */
export const NO_PERMISSIONS_API = 'This browser will not let the add-on ask for a site.'

/** The call threw - Chrome does, when no press is behind the ask. */
export const ASK_FAILED = 'The browser did not answer about that site.'

/** The bits of `chrome.permissions` this file uses, never the whole API. */
export interface PermissionsLike {
  request(options: { origins: string[] }): Promise<boolean> | boolean
  remove(options: { origins: string[] }): Promise<boolean> | boolean
  contains(options: { origins: string[] }): Promise<boolean> | boolean
}

/**
 * `chrome.permissions`, or null outside an extension (a unit test, a plain page),
 * so a caller can pass `permissionsApi()` straight in and get a refusal value
 * rather than a crash.
 */
export function permissionsApi(): PermissionsLike | null {
  const api = (globalThis as { chrome?: { permissions?: Partial<PermissionsLike> } }).chrome?.permissions
  return typeof api?.request === 'function' ? (api as PermissionsLike) : null
}

/** One ASCII line per refusal or failure; the card's sentence is the other half. */
function note(line: string): void {
  console.warn(`wp-permission: ${line}`)
}

/**
 * The invitation read once, for the site the browser is asked about (D2).
 *
 * Chrome keeps the port, Firefox drops it (bug 1362809, above). The host comes
 * from the app's parser, which accepts only letters, digits, dots and dashes, so
 * `<all_urls>` and a wildcard host cannot come out of here - `tests/unit/
 * addon-permission.test.ts` asserts that on every pattern this function builds.
 */
export function sitePattern(invitation: string, family: SiteFamily): SiteReading {
  const reading = readJoinLink(invitation)
  if (reading.kind === 'refused') {
    note(`refused: the invitation is not one the app can read`)
    return { kind: 'refused', reason: 'unreadable', sentence: reading.sentence }
  }

  const { host, port } = reading.target
  const origin = `http://${host}:${port}`
  const pattern = family === 'firefox' ? `http://${host}/*` : `http://${host}:${port}/*`
  return { kind: 'pattern', pattern, origin, target: reading.target }
}

/**
 * Ask the browser for one site: `permissions.request`, wrapped so a denied ask,
 * a missing API and a throw are all answers (T256).
 */
export async function requestSite(api: PermissionsLike | null, pattern: string): Promise<SiteAnswer> {
  const answer = await ask(api, 'request', pattern)
  if (answer.kind === 'refused') return { kind: 'refused', pattern, reason: answer.reason, sentence: answer.sentence }
  return answer.kind === 'yes'
    ? { kind: 'granted', pattern }
    : { kind: 'denied', pattern, sentence: SITE_NOT_GRANTED }
}

/** Take one site away again: `permissions.remove` (D2's Leave). */
export async function dropSite(api: PermissionsLike | null, pattern: string): Promise<SiteAnswer> {
  const answer = await ask(api, 'remove', pattern)
  if (answer.kind === 'refused') return { kind: 'refused', pattern, reason: answer.reason, sentence: answer.sentence }
  // `false` here is not a refusal: the browser says the site is still granted.
  return answer.kind === 'yes' ? { kind: 'dropped', pattern } : { kind: 'kept', pattern }
}

/** Is this one site already granted? `permissions.contains`. */
export async function hasSite(api: PermissionsLike | null, pattern: string): Promise<SiteAnswer> {
  const answer = await ask(api, 'contains', pattern)
  if (answer.kind === 'refused') return { kind: 'refused', pattern, reason: answer.reason, sentence: answer.sentence }
  return answer.kind === 'yes' ? { kind: 'held', pattern } : { kind: 'absent', pattern }
}

/**
 * The three asks are one shape - ask, read yes or no - so the browser's answer
 * has one reader. Each public function names the two outcomes its own question
 * has, and every other ending (no API, a throw, an answer that is neither true
 * nor false) arrives here as the refusal value those functions pass on.
 */
async function ask(
  api: PermissionsLike | null,
  method: 'request' | 'remove' | 'contains',
  pattern: string,
): Promise<{ kind: 'yes' } | { kind: 'no' } | { kind: 'refused'; reason: RefusalReason; sentence: string }> {
  if (api === null || typeof api[method] !== 'function') {
    note(`refused: no permissions.${method} in this browser`)
    return { kind: 'refused', reason: 'unavailable', sentence: NO_PERMISSIONS_API }
  }
  try {
    const yes = await api[method]({ origins: [pattern] })
    if (yes === true) return { kind: 'yes' }
    if (yes === false) return { kind: 'no' }
    note(`refused: permissions.${method} answered neither true nor false`)
    return { kind: 'refused', reason: 'failed', sentence: ASK_FAILED }
  } catch {
    note(`refused: permissions.${method} threw`)
    return { kind: 'refused', reason: 'failed', sentence: ASK_FAILED }
  }
}

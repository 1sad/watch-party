/**
 * Ticket 255: both manifests ask for nothing until a person grants a site.
 *
 * T205 wrote the first version of these checks, when the add-on declared
 * `<all_urls>` and a `document_start` content script on every page. ADR-065 and
 * the phase's D1 reverse that: the manifests declare no host permission and no
 * content script, so a fresh install touches no page at all, and the one site
 * access is the optional grant the toolbar card asks for when a person presses
 * Join (D2).
 *
 * The two manifests are still meant to be identical except three things - the
 * background block, the Gecko keys and the optional-grant key - and this file is
 * where that difference is named rather than assumed, because the Firefox half
 * is unit-checked only (phase 8's D8) and a key that browser rejects would first
 * show up at the owner's gate.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'

type Manifest = {
  manifest_version: number
  name: string
  version: string
  description?: string
  permissions?: string[]
  optional_host_permissions?: string[]
  optional_permissions?: string[]
  host_permissions?: string[]
  content_scripts?: unknown[]
  action?: { default_popup?: string; default_title?: string }
  background?: { service_worker?: string; scripts?: string[] }
  browser_specific_settings?: { gecko?: { id?: string; strict_min_version?: string } }
}

function read(name: string): Manifest {
  return JSON.parse(readFileSync(new URL(`../../extension/${name}`, import.meta.url), 'utf8')) as Manifest
}

const chrome = read('manifest.chrome.json')
const firefox = read('manifest.firefox.json')

test('both manifests are Manifest V3', () => {
  assert.equal(chrome.manifest_version, 3, 'the Chrome manifest must be manifest_version 3')
  assert.equal(firefox.manifest_version, 3, 'the Firefox manifest must be manifest_version 3')
})

test('the two manifests describe the same add-on', () => {
  assert.equal(firefox.name, chrome.name, 'the two manifests must carry the same name')
  assert.equal(firefox.version, chrome.version, 'the two manifests must carry the same version')
  assert.deepEqual(
    firefox.permissions,
    chrome.permissions,
    'the two manifests must ask for the same permissions',
  )
})

test('the safety line: no host permission and no content script, in either manifest', () => {
  // D1 and Accept's first box: a fresh install touches no page. `host_permissions`
  // (static host access) and `content_scripts` (declarative injection) are the two
  // keys that would make it read pages nobody asked about, so their absence - the
  // key itself, not an empty value - is the assertion. Dropping it and adding it
  // back empty is not a way round this.
  for (const [which, manifest] of [['Chrome', chrome], ['Firefox', firefox]] as const) {
    assert.equal('host_permissions' in manifest, false, `${which} must declare no host_permissions`)
    assert.equal('content_scripts' in manifest, false, `${which} must declare no content_scripts`)
  }
})

test('permissions are storage and scripting, and nothing else', () => {
  // `storage` is the seat's one home (section 10.2); `scripting` is what registers
  // the joined tab's script after the person grants that site (D2, D3). A third
  // entry is a decision, and it belongs to a ticket that argues for it.
  assert.deepEqual(chrome.permissions, ['storage', 'scripting'], 'permissions must be exactly ["storage", "scripting"]')
  assert.deepEqual(firefox.permissions, ['storage', 'scripting'], 'permissions must be exactly ["storage", "scripting"]')
})

test("the optional grant is each browser's own key: optional_host_permissions vs optional_permissions", () => {
  // Chrome: this is the key a site is asked for in, one press at a time.
  // https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/optional_host_permissions
  assert.deepEqual(
    chrome.optional_host_permissions,
    ['<all_urls>'],
    'Chrome must offer <all_urls> as the optional host grant',
  )
  assert.equal(
    'optional_permissions' in chrome,
    false,
    'Chrome must not carry the Firefox key - it has optional_host_permissions',
  )

  // Firefox 121 has no `optional_host_permissions` (that key arrived in 128), so
  // its grant lives in `optional_permissions`, which still accepts host patterns
  // in MV3. Same permission, different key: the two manifests are not identical.
  // https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/optional_permissions
  assert.deepEqual(
    firefox.optional_permissions,
    ['<all_urls>'],
    'Firefox must offer <all_urls> as the optional host grant',
  )
  assert.equal(
    'optional_host_permissions' in firefox,
    false,
    'Firefox 121 has no optional_host_permissions key - it arrived in 128',
  )
})

test('the two manifests are identical except the background block, the Gecko keys and the optional-grant key', () => {
  // The three known differences, removed here so anything else that drifts apart
  // shows up as a failure instead of a puzzle at the gate.
  function shared(manifest: Manifest): Manifest {
    const copy: Manifest = { ...manifest }
    delete copy.optional_host_permissions
    delete copy.optional_permissions
    delete copy.background
    delete copy.browser_specific_settings
    return copy
  }

  assert.deepEqual(
    shared(firefox),
    shared(chrome),
    'the two manifests must differ only in background, the Gecko keys and the optional-grant key',
  )
})

test("the toolbar card's page is a file the build writes", () => {
  // T254: `npm run addon` copies the card's page beside the bundles and refuses
  // the build when it is missing (scripts/build-addon.mjs's CARD). Pointing
  // `default_popup` at that same name is the whole of the card's address, so a
  // renamed page would otherwise be a popup that opens nothing.
  const page = 'popup.html'
  assert.match(
    readFileSync(new URL('../../scripts/build-addon.mjs', import.meta.url), 'utf8'),
    /CARD = 'popup\.html'/,
    `scripts/build-addon.mjs must build ${page}`,
  )
  assert.equal(
    existsSync(new URL(`../../extension/${page}`, import.meta.url)),
    true,
    `extension/${page} must exist - it is the page the build copies`,
  )
  for (const [which, manifest] of [['Chrome', chrome], ['Firefox', firefox]] as const) {
    assert.equal(manifest.action?.default_popup, page, `${which}'s toolbar button must open ${page}`)
    assert.equal(
      typeof manifest.action?.default_title,
      'string',
      `${which}'s action must carry a default_title for the toolbar button`,
    )
    assert.notEqual(manifest.action?.default_title, '', `${which}'s default_title must not be empty`)
  }
})

test('Chrome loads background.js as a service worker', () => {
  assert.equal(
    chrome.background?.service_worker,
    'background.js',
    'the Chrome manifest must load background.js as a service_worker',
  )
  assert.equal('scripts' in (chrome.background ?? {}), false, 'the Chrome manifest must not list background.scripts')
})

test('Firefox loads background.js as a background script', () => {
  // D3 puts the room in the background; Firefox's MV3 loads it as a script,
  // not a service worker, so this is the half the gate would otherwise find.
  assert.deepEqual(
    firefox.background?.scripts,
    ['background.js'],
    "the Firefox manifest must load background.scripts ['background.js']",
  )
  assert.equal(
    'service_worker' in (firefox.background ?? {}),
    false,
    'the Firefox manifest must not carry a service_worker',
  )
})

test('only Firefox carries the Gecko id', () => {
  assert.deepEqual(
    firefox.browser_specific_settings?.gecko,
    { id: 'watchparty@example.invalid', strict_min_version: '121.0' },
    'the Firefox manifest must carry the Gecko id and its minimum version',
  )
  assert.equal(
    'browser_specific_settings' in chrome,
    false,
    'the Chrome manifest must carry no browser_specific_settings',
  )
})

/**
 * The code a browser would run, from one add-on source file: comments stripped,
 * so this reads the code rather than the prose that explains it.
 */
function addonCode(name: string): string {
  const source = readFileSync(new URL(`../../extension/src/${name}`, import.meta.url), 'utf8')
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
}

test('the add-on dials the pasted room and fetches nothing else', () => {
  // T208 supersedes 205's "sends nothing yet": the socket is now the ticket.
  // The safety line is narrower and still a check - the add-on asks for no
  // request of any kind, and it carries no host of its own to dial, so the one
  // address it opens is the one the friend pasted.
  for (const file of ['background.ts', 'content.ts', 'room.ts', 'bridge.ts']) {
    const code = addonCode(file)
    assert.equal(/\bfetch\(/.test(code), false, `${file} must send no request`)
    assert.equal(/XMLHttpRequest/.test(code), false, `${file} must send no XHR`)
    assert.equal(/https?:\/\//.test(code), false, `${file} must carry no http(s) address`)
    assert.equal(/wss?:\/\/(?!\$\{)/.test(code), false, `${file} must carry no ws address literal`)
  }

  // The address is the app's own parser's answer, called where the link is read...
  // D4 removed the panel's join box, so content.ts reads no invitation any more;
  // room.ts still parses the seat's one (T263), and it is that file this guards.
  assert.match(
    addonCode('room.ts'),
    /from '\.\.\/\.\.\/src\/ui\/join\.ts'/,
    "room.ts must read the invitation with the app's own parser (src/ui/join.ts): one parser, never a copy",
  )
  // ...and the one place a socket is made takes that URL as an argument (D3:
  // the background owns it), so nothing in the add-on invents a second one.
  assert.match(addonCode('room.ts'), /new WebSocket\(url\)/, 'room.ts must dial the address it was handed')
  assert.equal(/new WebSocket\(/.test(addonCode('background.ts')), false, 'background.ts dials through room.ts')
  assert.equal(/new WebSocket\(/.test(addonCode('content.ts')), false, 'content.ts holds no socket')
})

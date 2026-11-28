/**
 * Ticket 205: one body of code, two manifests.
 *
 * D8 is why this file exists at all: the Chrome half is loaded into a real
 * browser and proved there, but Firefox is only installed at the gate, because
 * a signed `.xpi` costs the owner's Mozilla account first. So in this session
 * the Firefox manifest's existence and shape are checked here and nowhere else.
 *
 * The two manifests are meant to be identical except the background block and
 * the Gecko id (spec section 10.5), and the safety claim is that the add-on
 * asks for `<all_urls>` and `storage` and nothing else, and sends no request in
 * this ticket. Each of those is an assertion below rather than a memory.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

type Manifest = {
  manifest_version: number
  name: string
  version: string
  permissions?: string[]
  host_permissions?: string[]
  content_scripts?: Array<{
    matches?: string[]
    js?: string[]
    all_frames?: boolean
    run_at?: string
    match_about_blank?: boolean
  }>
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
  assert.deepEqual(
    firefox.host_permissions,
    chrome.host_permissions,
    'the two manifests must ask for the same host permissions',
  )
})

test('the add-on asks for <all_urls> and storage and nothing else', () => {
  // The safety line in the ticket: two permissions, that is the whole list.
  // A third one is a decision, and it belongs to a ticket that argues for it.
  assert.deepEqual(chrome.permissions, ['storage'], 'permissions must be exactly ["storage"]')
  assert.deepEqual(chrome.host_permissions, ['<all_urls>'], 'host_permissions must be exactly ["<all_urls>"]')
})

test('the content script runs in every frame, at document_start, on every page', () => {
  for (const [which, manifest] of [['Chrome', chrome], ['Firefox', firefox]] as const) {
    const script = manifest.content_scripts?.[0]
    assert.ok(script, `${which} must carry one content_scripts entry`)
    assert.deepEqual(script.matches, ['<all_urls>'], `${which}'s content script must match <all_urls>`)
    assert.deepEqual(script.js, ['content.js'], `${which}'s content script must be content.js`)
    // D4: every frame runs the bridge, so a film inside an iframe is reachable.
    assert.equal(script.all_frames, true, `${which}'s content script must run in all frames`)
    // T211b: `document_start` is what puts the panel's window-capture key guard
    // ahead of the page's own window-capture shortcut listener. Listener order
    // within one target is registration order, so an idle script would be
    // second and the fixture's window-capture row would fill with the panel's
    // typing. The panel itself still waits for `documentElement`.
    assert.equal(script.run_at, 'document_start', `${which}'s content script must run at document_start`)
    // Deliberately absent (spec section 10's sketch still lists it): an
    // about:blank frame has no film, so injecting into one gains nothing.
    assert.equal(
      'match_about_blank' in script,
      false,
      `${which}'s content script must not ask for match_about_blank`,
    )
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
  assert.match(
    addonCode('content.ts'),
    /from '\.\.\/\.\.\/src\/ui\/join\.ts'/,
    "content.ts must read the pasted link with the app's parser (src/ui/join.ts)",
  )
  // ...and the one place a socket is made takes that URL as an argument (D3:
  // the background owns it), so nothing in the add-on invents a second one.
  assert.match(addonCode('room.ts'), /new WebSocket\(url\)/, 'room.ts must dial the address it was handed')
  assert.equal(/new WebSocket\(/.test(addonCode('background.ts')), false, 'background.ts dials through room.ts')
  assert.equal(/new WebSocket\(/.test(addonCode('content.ts')), false, 'content.ts holds no socket')
})


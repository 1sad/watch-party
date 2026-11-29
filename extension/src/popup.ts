/**
 * The toolbar card's own page - the shell (T254).
 *
 * This is an extension page, not a content script and not a worker, so it is the
 * one add-on entry that may be an ES module: its `<script type="module">` lives in
 * `extension/popup.html`, which `scripts/build-addon.mjs` copies beside this
 * bundle. It is the only place in the add-on that may call `chrome.permissions`
 * (D4: a content script cannot), which is why the card - not the panel - is the
 * way into a room from T259 on.
 *
 * What it does today is one line: it writes the build's version into the page, so
 * the file exists, loads, and shows the same number the two manifests and the two
 * bundles carry. There is no second number anywhere - the value comes from the
 * same `__WP_ADDON_VERSION__` define (T205, D2) that `scripts/build-addon.mjs`
 * stamps from `package.json`.
 */

declare const __WP_ADDON_VERSION__: string

/** `package.json`'s version, stamped into the bundle by the build. */
export const version: string = typeof __WP_ADDON_VERSION__ === 'string' ? __WP_ADDON_VERSION__ : '0.0.0'

/** The card's one line until T259: which build this is. */
export function versionLine(at: string): string {
  return `Watch Party ${at}`
}

const line = document.getElementById('version')
if (line !== null) {
  line.textContent = versionLine(version)
}

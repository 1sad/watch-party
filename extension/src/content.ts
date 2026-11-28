/**
 * The page half of the add-on (T205).
 *
 * D4: every frame runs the bridge and the top frame owns the panel, and the one
 * thing a tool can read without knowing what the add-on looks at is one
 * attribute on the top document - `document.documentElement.dataset.wpAddon`.
 * `scripts/cdp.mjs eval <id> "document.documentElement.dataset.wpAddon"` is how
 * the live check reads it, and it must print the version from `package.json`.
 *
 * The panel and the player bridge arrive in 206/207; this ticket only marks the
 * page, which is what proves the add-on was injected at all.
 */

// Stamped in by `scripts/build-addon.mjs` from package.json, so the marker and
// the manifest never carry two different versions.
declare const __WP_ADDON_VERSION__: string

/**
 * The version the build stamped in. The fallback keeps this module importable
 * by `node --test` and by a future unit test that runs no bundler (D2).
 */
export const version: string = typeof __WP_ADDON_VERSION__ === 'string' ? __WP_ADDON_VERSION__ : '0.0.0'

/** Set the attribute the live check reads. Idempotent: it writes one string. */
export function boot(addonVersion: string = version): void {
  document.documentElement.dataset.wpAddon = addonVersion
}

// A content script runs as soon as it is injected; the guard is only so that
// importing this module outside a page (a test) does not throw.
if (typeof document !== 'undefined') boot()

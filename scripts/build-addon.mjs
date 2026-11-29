#!/usr/bin/env node
/**
 * `npm run addon` - the add-on's one build command (T205, D2).
 *
 * One body of code, two manifests, two folders: `extension/dist/chrome/` and
 * `extension/dist/firefox/`, each with `content.js`, `background.js`, `popup.js`,
 * `popup.html` and the browser's own `manifest.json`. It uses the repo's own
 * Vite, so this adds no dependency; the shape of each bundle lives in
 * `extension/vite.config.ts`.
 *
 * `popup.html` is the toolbar card's own page (T254): an extension page, copied
 * rather than built, whose one script is `popup.js` - named there with a source,
 * never written inline, because an extension page's CSP refuses inline script
 * without saying so. `popup.js` is the add-on's one ES bundle (`type="module"`).
 *
 * The version is stamped from `package.json` into both the bundles and the
 * emitted manifests, so the marker a page carries, the manifest a browser
 * reads, the card the toolbar shows and the app's own version are one number,
 * not four. The html holds no number of its own for that reason: the card's one
 * line is written by `popup.js` from the same define.
 *
 * Three refusals, each one line and exit 1: a source file missing before
 * anything is built, and a file missing from either output afterwards.
 */
import { build } from 'vite'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { addonViteConfig } from '../extension/vite.config.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const ADDON = join(ROOT, 'extension')
const DIST = join(ADDON, 'dist')

/** One build per browser: the manifest is the only difference. */
const BROWSERS = [
  { name: 'chrome', manifest: 'manifest.chrome.json' },
  { name: 'firefox', manifest: 'manifest.firefox.json' },
]

/**
 * One build per entry: a classic script cannot carry a second module, and the
 * card's page loads its own script as a module.
 */
const ENTRIES = [
  { entry: 'content', file: 'content.js', global: 'wpAddonContent' },
  { entry: 'background', file: 'background.js', global: 'wpAddonBackground' },
  { entry: 'popup', file: 'popup.js', format: 'es' },
]

/** The page's own html: copied beside the bundles, not built. */
const CARD = 'popup.html'

/** The files the two folders must hold - eight of them - plus the script paths. */
const OUTPUT = [...ENTRIES.map((one) => one.file), CARD, 'manifest.json']

function fail(message) {
  process.stderr.write(`addon: ${message}\n`)
  process.exitCode = 1
}

function path(exact) {
  return relative(ROOT, exact).split('\\').join('/')
}

async function main() {
  const app = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
  const version = app.version

  // Before any build: a missing manifest or the card's page is refused in one
  // line, with nothing written, rather than leaving half a folder behind.
  const sources = new Map()
  for (const browser of BROWSERS) {
    const from = join(ADDON, browser.manifest)
    if (!existsSync(from)) {
      return fail(`${path(ADDON)} has no ${browser.manifest} - nothing built`)
    }
    try {
      sources.set(browser.name, JSON.parse(await readFile(from, 'utf8')))
    } catch (error) {
      return fail(`${path(from)} is not readable JSON: ${error.message}`)
    }
  }
  if (!existsSync(join(ADDON, CARD))) {
    return fail(`${path(join(ADDON, CARD))} is missing - nothing built`)
  }

  for (const browser of BROWSERS) {
    const outDir = join(DIST, browser.name)
    // Emptied here because two builds write into the same folder.
    await rm(outDir, { recursive: true, force: true })
    await mkdir(outDir, { recursive: true })

    for (const one of ENTRIES) {
      await build({
        // Not the page's `vite.config.ts`: this is the add-on's shape, and it
        // is handed to Vite directly rather than looked up from the root.
        configFile: false,
        ...addonViteConfig({
          entry: join(ADDON, 'src', `${one.entry}.ts`),
          outDir,
          fileName: one.file,
          name: one.global,
          format: one.format,
          version,
        }),
      })
    }

    // The card's page, copied as it is: it carries no version number, because
    // the one it shows is written by `popup.js` from the define above.
    await copyFile(join(ADDON, CARD), join(outDir, CARD))

    // The manifest is the source one with the version pinned to the app's.
    const manifest = { ...sources.get(browser.name), version }
    await writeFile(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  }

  // The eight files, or one line saying which is missing.
  for (const browser of BROWSERS) {
    for (const file of OUTPUT) {
      const expected = join(DIST, browser.name, file)
      if (!existsSync(expected)) {
        return fail(`${path(expected)} was not written`)
      }
    }
  }

  for (const browser of BROWSERS) {
    const outDir = join(DIST, browser.name)
    process.stdout.write(`${browser.name}: ${path(outDir)} ${(await readdir(outDir)).join(' ')}\n`)
  }
}

main().catch((error) => {
  fail(error && error.message ? error.message : String(error))
})

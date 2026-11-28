#!/usr/bin/env node
/**
 * `npm run addon` - the add-on's one build command (T205, D2).
 *
 * One body of code, two manifests, two folders: `extension/dist/chrome/` and
 * `extension/dist/firefox/`, each with `content.js`, `background.js` and the
 * browser's own `manifest.json`. It uses the repo's own Vite, so this adds no
 * dependency; the shape of each bundle lives in `extension/vite.config.ts`.
 *
 * The version is stamped from `package.json` into both the bundles and the
 * emitted manifests, so the marker a page carries, the manifest a browser
 * reads and the app's own version are one number, not three.
 *
 * Two refusals, each one line and exit 1: a source manifest missing before
 * anything is built, and a file missing from the output afterwards.
 */
import { build } from 'vite'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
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

/** One build per entry: a classic script cannot carry a second module. */
const ENTRIES = [
  { entry: 'content', file: 'content.js', global: 'wpAddonContent' },
  { entry: 'background', file: 'background.js', global: 'wpAddonBackground' },
]

/** The files the two folders must hold - six of them - plus the script path. */
const OUTPUT = [...ENTRIES.map((one) => one.file), 'manifest.json']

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

  // Before any build: a missing manifest is refused in one line, with nothing
  // written, rather than leaving half a folder behind.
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
          version,
        }),
      })
    }

    // The manifest is the source one with the version pinned to the app's.
    const manifest = { ...sources.get(browser.name), version }
    await writeFile(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  }

  // The six files, or one line saying which is missing.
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

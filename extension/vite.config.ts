/**
 * The add-on's build shape, in one place (T205, D2).
 *
 * `scripts/build-addon.mjs` is the only caller: it runs this config three times
 * per browser, once per entry, because the files are separate bundles rather
 * than one file with shared runtime imports. `content.js` and `background.js`
 * are IIFE because a content script and an MV3 worker are classic scripts -
 * neither loads a module graph - so the bundle must carry everything it uses
 * and must not leave an `import` behind. `popup.js` (T254) is an extension
 * page's own script, which the html names with `type="module"`, so it is the
 * one ES bundle: an extension page loads modules, a content script does not.
 *
 * `lib.name` is required by Vite for IIFE output, so it is passed for those
 * entries only. The global it names lives in the add-on's own isolated world,
 * never on the page's.
 */
import { defineConfig, type UserConfig } from 'vite'

export type AddonBuild = {
  /** Absolute path of the TypeScript entry, e.g. `extension/src/content.ts`. */
  entry: string
  /** Absolute folder the bundle is written to. */
  outDir: string
  /** The bundle's file name, exactly as the manifest or the html names it. */
  fileName: string
  /** The IIFE's global name (Vite requires one for that format, not for `es`). */
  name?: string
  /** `iife` for a content script or a worker; `es` for an extension page's own script. */
  format?: 'iife' | 'es'
  /** `package.json`'s version, stamped into the bundle and its manifest. */
  version: string
}

/**
 * Not every tool that reads a `vite.config.*` starts from `scripts/build-addon.mjs`:
 * `svelte-check` takes the nearest one as the folder's config (T217), and a module
 * with no default export fails to load as one. This default is deliberately empty -
 * the add-on is built only from the factory below, once per entry - and exists so
 * that the folder resolves to a plain TypeScript one with no Svelte options.
 */
export default {} satisfies UserConfig

export function addonViteConfig({ entry, outDir, fileName, name, format = 'iife', version }: AddonBuild): UserConfig {
  return defineConfig({
    publicDir: false,
    logLevel: 'warn',
    define: { __WP_ADDON_VERSION__: JSON.stringify(version) },
    build: {
      outDir,
      // The script empties the folder itself: three builds write into it, and a
      // stale bundle from an earlier run would otherwise survive.
      emptyOutDir: false,
      target: 'es2022',
      lib: { entry, formats: [format], name, fileName: () => fileName },
    },
  })
}

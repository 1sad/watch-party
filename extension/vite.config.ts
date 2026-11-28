/**
 * The add-on's build shape, in one place (T205, D2).
 *
 * `scripts/build-addon.mjs` is the only caller: it runs this config twice per
 * browser, once per entry, because `content.js` and `background.js` are two
 * IIFE bundles rather than one file with shared runtime imports. IIFE because a
 * content script and an MV3 worker are classic scripts - neither loads a module
 * graph - so the bundle must carry everything it uses and must not leave an
 * `import` behind.
 *
 * `lib.name` is required by Vite for IIFE output. The global it names lives in
 * the add-on's own isolated world, never on the page's.
 */
import { defineConfig, type UserConfig } from 'vite'

export type AddonBuild = {
  /** Absolute path of the TypeScript entry, e.g. `extension/src/content.ts`. */
  entry: string
  /** Absolute folder the bundle is written to. */
  outDir: string
  /** The bundle's file name, exactly as the manifest names it. */
  fileName: string
  /** The IIFE's global name (Vite requires one for this format). */
  name: string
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

export function addonViteConfig({ entry, outDir, fileName, name, version }: AddonBuild): UserConfig {
  return defineConfig({
    publicDir: false,
    logLevel: 'warn',
    define: { __WP_ADDON_VERSION__: JSON.stringify(version) },
    build: {
      outDir,
      // The script empties the folder itself: two builds write into it, and a
      // stale bundle from an earlier run would otherwise survive.
      emptyOutDir: false,
      target: 'es2022',
      lib: { entry, formats: ['iife'], name, fileName: () => fileName },
    },
  })
}

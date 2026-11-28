// A fixture, not the add-on: no code here is reused later (T204). It exists so a
// route that loads an unpacked add-on can prove itself with one expression -
// `node scripts/cdp.mjs eval <id> "document.documentElement.dataset.wpMini"` -
// before the real add-on exists.
document.documentElement.dataset.wpMini = 'wp-mini'

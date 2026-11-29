# Installing the Watch Party add-on

The add-on puts the room's chat on the page you are already watching, and keeps the film in step with the host.
There are two ways in: **Chrome loads the folder you unzip, and Firefox loads one file from inside it**. Both come from the same release page.

## Chrome: a folder, loaded by hand

**1. Download the zip and unzip it.**

![Step 1: the folder the zip holds](images/step-1-unzipped.png)

Save `watchparty-addon-<version>-chrome.zip` from the release page, right-click it and choose **Extract All**. You get
one folder holding `manifest.json`, `content.js` and `background.js`. Keep it: Chrome reads that folder at every start,
so a deleted folder is a deleted add-on.

**2. Open the extensions page and switch Developer mode on.**

![Step 2: Developer mode on, Load unpacked visible](images/step-2-developer-mode.png)

Type `chrome://extensions` in the address bar and press Enter. The **Developer mode** switch sits at the top right; turn
it on. Three buttons then appear above the list: **Load unpacked**, **Pack extension**, **Update**.

**3. Press Load unpacked, and choose the folder from step 1.**

![Step 3: Watch Party on the extensions list](images/step-3-loaded.png)

Watch Party appears on the list with its switch on, at the version you downloaded. That is the whole install; nothing
else is downloaded.

Chrome says the add-on can **read and change all your data on all websites**. That is what any extension is: it runs on
every page you open, which is how it can find the film and put the chat panel there. This one only talks to the host's
program on your own network - no account, no server, and nothing about what you watch goes anywhere else. Chrome also
says it **can't verify where this extension comes from**, which is true: it came from the release page, not the Web
Store (ADR-057). If that is more than you want to hand over, do not install it; the app's own window works without it.

## Firefox: one signed file

**4. Install the signed file.**

**From 0.6.0 the release page carries a signed `.xpi`** - `watchparty-addon-<version>-firefox-signed.xpi`. Save it and
open it from Firefox's Downloads list (or **Add-ons and themes > the gear > Install Add-on From File**), confirm the
prompt, and Firefox keeps it across restarts. It is an unlisted build: nothing appears in Mozilla's public add-on list.

**Only while developing, an unsigned load.** The unsigned `watchparty-addon-<version>-firefox.zip` (and the unzipped
folder inside it) loads from `about:debugging` > **This Firefox** > **Load Temporary Add-on...** > `manifest.json`. That
works for one session and is gone when Firefox closes.

## For the owner, once per version

- [ ] Submit `watchparty-addon-<version>-firefox.zip` to Mozilla as an **unlisted (self-distributed)** add-on - free,
      nothing in any public list - and wait for the automated validation.
- [ ] Download the **signed** `.xpi` Mozilla sends back (`npx web-ext sign --source-dir extension/dist/firefox
      --channel unlisted --artifacts-dir release/amo --api-key <JWT issuer> --api-secret <JWT secret>`, keys from
      `addons.mozilla.org/developers/addon/api/key/`). Mozilla names the file after the add-on's own id, not after the
      zip: rename it to `watchparty-addon-<version>-firefox-signed.xpi`. Done for 0.6.0 and again for 0.7.0, both on
      2026-11-29 (0.7.0's arrived as `77f57871528544c98703-0.7.0.xpi`, 27 KB).
- [ ] Attach it to the GitHub release, beside the Chrome zip and this guide.

Signing is the owner's Mozilla account and attaching is the owner's call; this repository stops at the files (D14).
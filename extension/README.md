# Cybond Site Blocker

A browser extension for Chrome and Edge (version 120 or later). It blocks the sites you list in Cybond under Settings → Site blocking, except during the events you choose. How it works: [`docs/agents/site-blocking.md`](../docs/agents/site-blocking.md).

## Load it

1. Get the folder. Either build it with `just extension` (it lands in `extension/dist/live`), or download `cybond-site-blocker` from a CI run's artifacts and unpack it, and the zip inside it, into a folder that will stay where it is.
2. Open the extensions page: `chrome://extensions` in Chrome, `edge://extensions` in Edge.
3. Turn on **Developer mode** (top right in Chrome, in the left column in Edge).
4. Press **Load unpacked** and choose the folder that holds `manifest.json`. The ID shown is `mpddbpppkbajogekgolakhdlnmbkkmjo`.
5. The options page opens. Press **Sign in to Cybond**, then **Allow** in the window that opens.
6. Press **Allow access** beside a site, or **Allow all sites on the list**, and accept the browser's question. Without it the site is still blocked, but shows the browser's own error page.

To open the options page later, press the extension's icon. Settings → Connected apps in Cybond lists the connection. The browser loads the folder from where it is, so moving or deleting it removes the extension. After a new build, press the reload arrow on the extension's card.

A private (incognito, InPrivate) window is not blocked unless you turn that on in the extension's details.

## Try it with a local app

1. Start the app at the address you will build for, signed in with an active plan (any one) and with a site on the list.
2. `node extension/build.mjs --origin=http://localhost:3000` builds `extension/dist/local`. Only `localhost` and `127.0.0.1` are taken, and no zip is made.
3. Load that folder as above. It has the same ID as the live build, so a browser profile holds one of the two at a time.

## Work on it

- `just test` runs its unit tests with the app's.
- `E2E_PG_URL=… just e2e tests/e2e/signed-in/browser-extension.spec.ts --project=signed-in` runs the browser test (`docs/agents/testing-and-qa.md`).
- Before a new release, raise `version` in `static/manifest.json`.

## Before the first store upload

Loading the folder unpacked needs only the public key in the manifest. No private key is kept
anywhere, and none is needed. When the extension goes to the Chrome Web Store:

1. Create a draft item with the zip. The store gives the draft its own ID and public key before
   anything is published. The store may refuse a first upload whose manifest has a `key`. If it
   does, leave `key` out of the manifest in that one uploaded zip only; the one in this repo keeps
   it.
2. In one small PR, put that public key in the manifest's `key` and in `EXTENSION_PUBLIC_KEY`
   (`src/server/oauth/extension-client.ts`). The ID and the sign-in redirect follow from it. The ID
   itself is also written out in three places, to change in the same PR:
   - "Load it", step 4, in this file;
   - `EXTENSION_ID` in `extension/src/test-support/fake-chrome.ts`;
   - the expected ID in `src/server/oauth/extension-client.test.ts`.
3. Deploy that PR before publishing the draft: until then the store's copy can't sign in. A copy
   loaded unpacked has to be loaded again and signed in again, because its ID changes.

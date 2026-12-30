# Phone app (`phone/`)

An Expo (React Native) app for iOS and Android, with Expo Router and NativeWind. It is its own
pnpm project: its own lockfile, workspace file, TypeScript, ESLint, Prettier and Jest setup.

## Layout

- `src/app/`: Expo Router routes only, kept thin. Every file here is a route, tests included, so
  tests that drive the router sit outside it (`src/app.test.tsx`).
- `src/pure/`: pure helpers.
- `src/theme/`: the one typed source of colours, radii, motion and fonts. `tailwind.config.ts`
  builds the class names from it.
- `src/components/`: shared pieces. `src/features/<area>/`: screens and hooks.
- `src/api/`: the API client, the readers of its answers and `schema.json`, a byte-for-byte copy
  of `docs/api/api-v1.schema.json`. After `just api-schema`, from the repo root:
  `cp docs/api/api-v1.schema.json phone/src/api/schema.json` (a test fails until then).
- `src/app/(app)/`: everything behind the sign-in screen; `Stack.Protected` in the root
  layout keeps a signed-out phone out, not this layout.
- `src/data/`: the one interface the screens read from, `DataProvider` (the query client, the clock
  and the zone), `useWeek`, `useProfile`, `session-store.ts` (who uses the app: nobody, the demo or
  a signed-in person) and `signed-in.ts` (that person's API and storage). `src/demo/`: made-up data
  that answers as the API would. `src/storage/`: the key-value store and the week cache.
- `src/auth/`: signing in and out, without React. See "Signing in".
- `src/config.ts`: the API's address.

## Signing in

- Only `src/auth/tokens.ts` refreshes the tokens: one refresh at a time, and nobody gets the new
  tokens before the phone tried to store them (if that fails, they work from memory and are saved
  again after 5 s). The server has no grace window, so a refresh token used twice ends the
  sign-in. Use `getPhoneAuth()`, and never make a second instance.
- Tokens and the sign-in under way live only in the phone's secure storage. No result, error, log
  line or test name carries a token, a code or a verifier.
- Screens use `useSession` (`src/data/session-store.ts`): its calls never reject, and `mode` and
  `notice` say how it went. `src/features/sign-in/notice-text.ts` has the sentence for each notice.
- Each sign-in opens its own data (`openData()`) under its own `DataProvider`, keyed by `signIns`
  in `src/app/(app)/_layout.tsx`. An answer that was asked for by one person never reaches the next,
  and once a sign-in is over its data source sends nothing.
- Whatever works for one person stops before the tokens change: `session.beforeChange` holds the one
  job that a sign-in (once it has its tokens) and a sign-out wait for. If it fails, a sign-in ends
  as `storage` with nobody signed in, and a sign-out goes on but says something stayed behind.
- A sign-out ends the sign-in it was asked for. If a newer one has landed before every `confirm`
  hook answered, the newer one stays (`kept`).
- On Android any link to the app ends the wait for the browser, so one that isn't ours is `ignored`
  there and the real one can still come.
- `src/app/oauth/callback.tsx` is where Android hands over the browser's answer. It is outside both
  guards and last in the root layout. `src/app/+native-intent.ts` gives the router that route
  without the query, so the code never gets into the router's state; the screen reads the raw link.
- A keychain that does not open leaves the splash screen up; after three tries `UnreadableScreen`
  offers to try again or to sign in again (`src/data/useRestore.ts`).
- The browser version has no safe place for tokens, so it has only the demo. Expo Go on Android
  has only the demo, too: the browser probably cannot come back to it. On an iPhone, signing in
  inside Expo Go probably works. Neither was tried on a real phone.

## Check-ins waiting to be sent

- One queue (`src/features/check-in-queue/`) per sign-in: `openData().queue`, made in
  `src/data/signed-in.ts`. `openData()` gives the same object for as long as the sign-in lasts. Never
  make a second queue. Its API client gets only its own sign-in's tokens, null once that is over.
- `src/data/check-ins-on-phone.ts` knows whose check-ins are whose. Before the tokens change it
  stops the queue (`stop()`) and moves what is left out of the live list
  (`cybond.check-ins.signed-in`): to `cybond.check-ins.id.<id>` when the profile had an `id` (the API
  sends none yet), else to `cybond.check-ins.unknown`. A sign-in that ends by itself only stops the
  queue; the next sign-in does the move.
- `openData().earlier` is for the unknown ones, which are never sent before the person says so:
  `asks()` with `subscribe`, `send()`, `remove()`. An account's own go on without a question.
- No screen uses these yet, nothing calls `flush()`, and a sign-out doesn't ask about what waits: it
  stays on the phone and is asked about at the next sign-in.

## Commands

- `just phone`: everything CI runs (frozen install, types, lint, format, tests with coverage, iOS
  and Android bundles into `phone/dist`).
- In `phone/`: `pnpm start`, `pnpm test`, `pnpm typecheck`, `pnpm lint`.

## Versions

Expo pins the native packages of an SDK together. Take the versions the SDK lists
(`node_modules/expo/bundledNativeModules.json`), not the newest on npm, and move them with the SDK
by hand. Dependabot sends security updates only.

## The pure wall

Files under `src/pure/` import only from inside it: no React, no Expo, no app code.
`eslint-rules/pure-imports.js` holds this.

## Why the root tools skip `phone/`

The root TypeScript, ESLint, Prettier and Vitest run against the web app's dependencies and
settings, which the phone code does not share. `.vercelignore` leaves `phone/` out of the site's
upload, which also keeps its class names out of the site's CSS.

ESLint looks for its config beside each file, so the root pre-commit would lint a staged phone file
with the phone's config and need `phone/` installed. `phone/.lintstagedrc.json` gives phone files no
pre-commit tasks; `just phone` checks them.

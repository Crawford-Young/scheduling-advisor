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
- `src/app/oauth/callback.tsx` is where Android hands over the browser's answer. It is outside both
  guards and last in the root layout. `src/app/+native-intent.ts` gives the router that route
  without the query, so the code never gets into the router's state; the screen reads the raw link.
- A keychain that does not open leaves the splash screen up; after three tries `UnreadableScreen`
  offers to try again or to sign in again (`src/data/useRestore.ts`).
- The browser version has no safe place for tokens, so it has only the demo. Expo Go on Android
  has only the demo, too: the browser probably cannot come back to it. On an iPhone, signing in
  inside Expo Go probably works. Neither was tried on a real phone.

## Commands

- `just phone`: everything CI runs (frozen install, types, lint, format, tests with coverage, iOS
  and Android bundles into `phone/dist`).
- In `phone/`: `pnpm start`, `pnpm test`, `pnpm typecheck`, `pnpm lint`.

## The Android test build

The `Phone APK` workflow builds `cybond.apk` and keeps it on the run's page for 30 days, after each
change to `phone/` on main or by hand. On a pull request or another branch it only builds, so that no
file to install comes from unmerged code. `android/` is generated for the build and never committed.

It is signed with the debug key from Expo's Android template, the same public key in every React
Native project (SHA-256 starts `FA:C6:17:45`). So each build updates the one before it, but the
signature does not prove who built a file: install only what came from this repo's own runs. An app
signed with another key cannot update it; the old one has to be removed first, with its data.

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

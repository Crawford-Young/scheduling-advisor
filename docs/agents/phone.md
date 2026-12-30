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
  and the zone), `useWeek` and `session-store.ts` (signed out or demo). `src/demo/`: made-up data that answers as
  the API would. `src/storage/`: the key-value store and the week cache.
- `src/config.ts`: the API's address.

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

## Session

- `/session/[eventId]` is one route (`features/session/SessionScreen.tsx`). The exercises, the check-in, the done screen and a refusal are phases inside it, so nothing typed travels in a URL. An event without a plan starts at the day check-in. From the check-in on, the event is the one the form was opened with: a reload never changes a form that is being filled in, and an event on the screen stays there when a reload fails.
- `features/session/` holds the exercises and the run, `features/session/check-in/` the forms, the done screen and the refusal, `pure/after-check-in.ts` what the done screen says.
- **Saving a check-in has one seam: `data/useSaveCheckIn.ts`.** No screen calls `source.saveCheckIn` itself. It answers `sent` or `waiting`, puts the check-in into the loaded week, habits and event, and loads those again. An offline queue goes inside it. The same answers saved again after no final answer go out with the `checkedInAt` of the first tap, so the server can tell it is the same check-in.
- A running session is kept on the phone under `runKeyOf(mode, eventId, date)` (`storage/kept-runs.ts`; the day counts in the demo only). `run-store.ts` is the only reader and writer of its shape. `kept-runs.ts` lists the keys, so `clearRuns(store, mode)` removes every run of the demo, or of an account at sign-out. It is cleared once the save is ok, and not before.
- `setDone`, `markDone`, `skip` and `startOver` say what they were tapped on, and the run ignores one that comes too late. `useSessionRun` also takes two such taps within 400 ms for one, because another button can take the first one's place. A test leaves time between its presses.
- `gestureEnabled` is off from the check-in on, because the iPhone's swipe can't ask before it leaves. A new way out of a form goes through `useGuardedBack`.

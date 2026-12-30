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
- `src/features/habits/`: the Habits tab, read only; it takes its habits from `useHabits`,
  never from the week. The Cy tab is still empty.
- `src/api/`: the API client, the readers of its answers and `schema.json`, a byte-for-byte copy
  of `docs/api/api-v1.schema.json`. After `just api-schema`, from the repo root:
  `cp docs/api/api-v1.schema.json phone/src/api/schema.json` (a test fails until then).
- `src/features/calendar/`: the Calendar tab, read only. `CalendarTab` holds the view (kept on the
  phone) and the date (today at each app start); `CalendarScreen` and `EventDetails` draw by props.
- `src/app/(app)/`: everything behind the sign-in screen; `Stack.Protected` in the root
  layout keeps a signed-out phone out, not this layout.
- `src/data/`: the one interface the screens read from, `DataProvider` (the query client, the clock
  and the zone), `useWeek`, `useCalendarRange` (any dates, from the same weeks as `useWeek`),
  `useHabits`, `useProfile` and `session-store.ts` (signed out or demo). `src/demo/`: made-up data
  that answers as the API would. `src/storage/`: the key-value store and the phone's copy
  (`week-cache.ts`: the week, the profile and the habits each under their own key and time). Only
  `data/keep-loaded.ts` writes to the copy, as each load comes in; `clear()` removes all of it and
  rejects when something stays behind.
- **What is already loaded stays on screen until newer data replaces it.** A refresh, a failure or
  another screen's state never hides it; a small line says it is old or that the refresh failed.
  Only the first load, with nothing saved on the phone, shows the loading shape. Every screen that
  loads holds this with `describeStays` from `src/data/testing-stays.tsx`. A day that was never
  loaded (Saturday to Sunday at midnight, or a restart in a new week) shows the loading shape or the
  error, since last week's day isn't today. A week whose earlier days did not load is `incomplete`:
  the screen says so, never that nothing is planned, and it is asked for again every minute.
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

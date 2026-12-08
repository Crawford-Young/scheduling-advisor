# The userId-parameter core (`src/server/core`)

Why it exists: the hosted MCP server (cybond-specs#37) has no Auth.js session, only an access token, so it cannot call a `'use server'` action that reads `auth()`. The business logic those actions run therefore lives in plain modules that take the caller's `userId` as their first argument. The web actions and, later, the MCP tools call the same functions, so validation, the fixed guard, merge-then-validate and revalidation exist once.

## The rule

- `src/server/core/*` modules are PLAIN modules: never `'use server'`, never imported by client code, and they never read a session (`@/auth`) or call Google (`@/server/services`). A core function trusts its `userId` argument completely. Call it only with an id taken from a verified identity: `auth()` in a `'use server'` wrapper today, a verified MCP access token later.
- A `'use server'` export must never take a `userId` (or any caller-supplied identity). Each wrapper is `sessionUserId()` (`src/server/session-user.ts`: `auth()`, then the shared fail-open limiter) followed by `xxxFor(userId, input)`. The wrapper returns the core's result unchanged.
- Each core function takes `input: unknown` and runs its own Zod parse, so every caller gets the same validation. Every read and write binds `user_id = userId`. An id the user does not own answers `Not found`, the same as an id that does not exist.
- `tests/unit/server-core-boundary.test.ts` enforces this. It walks value imports from every `'use client'` file (it stops at `'use server'` files, which a client bundle gets as server references) and fails if the walk reaches `src/server/core`. It also fails if a core file has `'use server'` or imports `@/auth`/`@/server/services`, or if any `'use server'` export's first parameter is, or destructures, `userId`.

## What is in the core (slice 1)

| Core                             | Functions                                                                     | Thin wrappers                                                                                      |
| -------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `src/server/core/events.ts`      | `createEventFor`, `updateEventFor`, `deleteEventFor`                          | `createEvent`, `updateEvent`, `deleteEvent` (`src/server/actions/events.ts`)                       |
| `src/server/core/series.ts`      | `createSeriesFor`, `createDaySeriesFor`, `updateSeriesFor`, `deleteSeriesFor` | `createSeries`, `createDaySeries`, `updateSeries`, `deleteSeries` (`src/server/actions/series.ts`) |
| `src/server/core/series-edit.ts` | `updateSeriesOccurrencesFor` ("All in series")                                | `updateSeriesOccurrences` (`src/server/actions/event-bulk.ts`)                                     |

The calendar's multi-select actions (`moveEvents`, `deleteEvents`, `editEvents`) stay in `event-bulk.ts`: no MCP tool needs them. Cy's tools still call the `'use server'` actions inside the chat route, where `auth()` works. Behaviour did not change: the existing action tests pass unmodified against the wrappers.

## Still to move (later slices)

- `saveDayCheckInFor(userId, input)` out of `saveDayCheckIn` (`src/server/actions/day-reflection.ts`), for `log_check_in`.
- `setDayRatingFor(userId, input, today)` out of `setDayRating` (`src/server/actions/day-ratings.ts`). It takes `today` as a parameter because the MCP path has no `tz` cookie and uses `users.timezone` instead. This is for `rate_day`.
- Read functions for the MCP read tools, added together with the tools so none ships unused: `getScheduleFor`, `searchEventsFor` (from `globalSearch`'s escaped `ilike`), `getEventFor`, `getHabitsFor`, `getDayRatingsFor`.
- The MCP endpoint, the OAuth authorization server and its tables are separate slices. The tables need their own migration, and the auth PR is held for the owner.

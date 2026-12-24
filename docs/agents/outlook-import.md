# Outlook calendar import

Outlook to Cybond, one way (cybond-specs#62). Built so far: the Microsoft sign-in client, the Graph read and the mapping, as plain modules with no caller. There is no route, action or Settings row yet, and nothing writes an `outlook` row to `connections` (`docs/agents/auth-and-google.md`), so nothing here runs in production. Read `docs/agents/google-import.md` first: Outlook reuses its planner, so what is there about links and fallbacks holds, except where "Before wiring it up" says otherwise. Retiring rows is one of the exceptions.

## The pieces

- **One planner.** Outlook items are read into the Google shapes `src/server/google-import/plan.ts` takes (`GoogleEvent`, `GoogleCalendarListEntry`), so there is no second sync engine. `src/server/outlook/graph.ts` answers the same five questions as `google-calendar-read.ts`.
- **Off unless configured.** `outlookCredentials()` (`src/server/outlook/config.ts`) is null unless both `OUTLOOK_CLIENT_ID` and `OUTLOOK_CLIENT_SECRET` are set. Every entry point must check it.
- **Scopes:** `openid email offline_access` and Graph's `Calendars.Read`. Never a write scope. `$select` is built from the schema in `src/lib/outlook-events.ts`: guests, the organizer, the full body and meeting links are never asked for, so do not add them to that schema.
- **Server-only.** `src/server/outlook/*` returns live tokens: never `'use server'`, and only the files listed in `tests/unit/outlook-boundary.test.ts` may import it. `tests/unit/server-core-boundary.test.ts` holds `src/server/signed-ticket.ts` to the server too.

## Sign-in (`oauth.ts`, `src/server/connections/connect-cookie.ts`)

- Code flow with PKCE, outside Auth.js: connecting a calendar never signs anyone in or links a login.
- `newConnectTicket` draws the state, nonce and verifier; `sealConnect` signs them with the user's id into the `__Host-cy_outlook` cookie (10 minutes). Google's connect flow uses the same module; a ticket for one provider never opens for the other. The callback calls `openConnect` with the id from `auth()` and must **clear the cookie on every outcome**. The cookie is signed, not encrypted: its holder can read the verifier, which is useless without the client secret. `src/server/signed-ticket.ts` is shared with the MCP consent cookie; each use has its own key label and MAC context. `connect-cookie.ts` also takes `randomToken` and `pkceChallengeOf` from `@/server/oauth/crypto`, the MCP OAuth server's module: a known coupling, so a change to either function changes this sign-in too.
- `exchangeCode` returns `connected` or `refused` with a reason to show. `refreshTokens` returns `refreshed` or `reconnect`. A thrown `OutlookError` is our fault or Microsoft's: keep the connection and try later.
- **Save both tokens after every refresh.** Microsoft replaces the refresh token each time. `src/server/services/impl/google-calendar.ts` saves only the access token and its expiry: do not copy that. Encrypt both with `encryptToken` before they are stored.
- The account id is `<tid>.<sub>`. The email is for display only: it can change hands.
- `OutlookError` carries a stage, a reason from a closed list and the HTTP status, never a URL, a token, an id or Microsoft's message. Log `outlookErrorFields(error)` and nothing more.

## Reading (`graph.ts`, `src/lib/outlook-events.ts`)

- **A failed read throws.** A failed page, a failed item inside a `$batch`, or an answer that cannot be read aborts the run, because a missing item reads as a deletion. That does not make a list proof of a deletion: see "Before wiring it up".
- **Two reads, series first.** One by type (a series of any age), one by end (the one-offs). They are merged by id and the later read wins, so an event both reads hold is listed once, as what it is now, even if it became a series, or stopped being one, in between. An item that paging repeats is listed once too. An event edited between the reads can still be in neither, or gone when its changes are read, which throws.
- **The window** is the Google first sync's, from `FIRST_SYNC_PAST_DAYS` back. A series that was over before it, and a moved or deleted occurrence that was and is before it, are read and left out (`importedSeriesSince`). A counted series the mapper refuses is given its longest possible run, so it can stay listed for a good while after it ends; one whose end cannot be read always stays. A lookup by id or UID has no window.
- **Next links** are followed only on Graph's own origin and version, so the token cannot be sent elsewhere.
- **Every run reads the calendar in full.** There is no sync token.
- **Occurrence ids are Cybond's own**, in Google's form: `<master id>_YYYYMMDDTHHMMSSZ`, or `_YYYYMMDD` in an all-day series, from the occurrence's original start and the id of the series it was read from.
- **A rule is exact or refused.** Whatever cannot be written as an RRULE (an unknown pattern, an unreadable zone or list of deleted occurrences, a start off the rule's first date) becomes a rule the mapper refuses, and the series imports as its instances.
- **Zones** come as Windows names. `src/lib/windows-time-zones.ts` is generated from Unicode CLDR 49; an unknown or custom zone falls back rather than take the calendar's, and so does a series whose rule and event name different zones.
- **UIDs.** Outlook wraps another system's UID in its own id. `meetingUidOf` unwraps it so a meeting held in Google and Outlook shares one UID; `outlookUidForms` gives both spellings for a lookup. An occurrence takes its series' UID, but a one-off whose id still names a date (an invitation to that date alone) keeps the whole id: under the series' UID, two such dates would read as one meeting, and as a copy of the series.
- A calendar's `timeZone` is null: Graph keeps it in the mailbox settings, which need another permission.

## Before wiring it up

These are facts the wiring has to handle, each with what goes wrong if it does not. How is for the slice that builds it, with a test for each against the real planner.

- **Absence is not a deletion.** Graph pages by offset, so an item deleted while a list is being read can push another one past the reader, and the planner would retire it. `getOutlookEvent` tells the two apart for a one-off or a master:
  - Null: it is gone. Retire it.
  - Over before the window: the list left it out on purpose. Its old future events must still go, so do not keep it just because it was found. "Over" has to be `importedSeriesSince`'s answer: a series whose deleted list is missing comes back by id as an unreadable rule, with no end to see.
  - Anything else: the list missed it. Do not retire it in this run, and do not let one such item stop every later run.
- **Retiring is one-way.** The planner writes nothing for an item whose link is `suppressed` or `detached`. An event moved into the past by mistake and back, or an ended series that is extended, would not return by itself.
- **Unlisted children.** The planner retires a child only with its master or on an explicit cancellation, because Google's delta sends one. Outlook sends none: when a moved occurrence goes back to its place, or a deleted one returns, it just stops being listed, and an `override` or `cancelled` link stays behind.
  - `instanceSlots` skips the slot of every such link, whatever its state. Suppressing the link, or making up a cancellation for it, leaves the occurrence missing. The link has to be deleted with its row, and the series generated again, which an unchanged master etag does not do.
  - The list leaves older children out on purpose, so a missing child whose original start (`original_start_at`) is before the window may be no change at all. If its row is inside the window and was not edited here (`editedSinceSync`), Outlook changed it: it undid the move, or it deleted the occurrence, because a deleted one from before the window is left out as well. Either way the row is stale. If it was edited here, nothing stored says which.
  - A fallback's moved occurrence is an `instance` link: it is right only after its instances are read again.
- **Fallback series get no new weeks.** `fallbackExpansions` (`src/server/google-import/plan.ts`) stops before it slides any window when `fullList` is true, and Outlook lists are always full. Passing `fullList = false` is not enough by itself: the slide loop also skips every master the list holds, and a listed master with an unchanged etag is not read again either. The wiring must handle this.
- **An occurrence deleted from a fallback series** may leave its master's etag as it was (point 12 below), and then its instances are not read again. The same change has to cover it. Where the mapping folds the deleted list into the etag, it already does.
- **Imported rows stay out of Cy's context block (#429).** `buildContextBlock` leaves out every row with an import link ("Cy's context block" in `docs/agents/google-import.md`). An Outlook row has to carry that same link, or the block lists its text to the model.

## Unconfirmed against a real account

The fake server is written from Microsoft's documentation and from memory, so its tests prove the client matches our reading, not Microsoft. Check each of these with a real work account and a real personal account before anyone else gets the feature:

1. `cancelledOccurrences` and `exceptionOccurrences` on v1.0 (they may be beta only), and through `$batch`.
2. An `occurrenceId` ends in `.YYYY-MM-DD`, the original local date.
3. `$filter=type eq 'seriesMaster'` and `end/dateTime ge '…'` on a calendar's events.
4. An all-day event is midnight to midnight under `outlook.timezone="UTC"`, and what `originalStart` holds for one. If it is not, one such event of any age stops the whole calendar's run.
5. `recurrence.range.startDate` is the first event's local date, and `recurrenceTimeZone` and `originalStartTimeZone` still name the series' own zone under `outlook.timezone="UTC"`. If one comes back as UTC, every series falls back. If both do, nothing fails: each series is taken as a UTC one and moves by an hour when the clocks change, so check a series across a clock change.
6. `Calendars.Read` without `User.Read`, and the ID token's `tid`, `sub`, `email` and `iss` for a personal account.
7. `iCalUId eq` finds a meeting under the wrapped UID.
8. How `$batch` behaves when throttled.
9. The error for a sign-in that still needs consent. If it is `invalid_grant` with a `suberror`, `exchangeCode` reports it as an expired code.
10. A series on day 29, 30 or 31, or on 29 February, moves to the last day of a shorter month. `seriesOverBy` counts on it: if Outlook skips those months instead, a counted series can be left out while it still runs.
11. Whether an event moved to another calendar is still found by id under the old one.
12. Whether a series master's etag changes when only one occurrence is deleted or moved. We assume it does not.

## The fake Microsoft

`tests/e2e/support/fake-microsoft.mjs` serves the sign-in and Graph on one loopback root. It checks PKCE, spends each code and refresh token once, and refuses a Graph call without the `Prefer` header. `src/server/outlook/contract.test.ts` runs the real client against it over HTTP. The app reaches it through `E2E_MICROSOFT_API_ROOT`, which is ignored in production and takes only `http://127.0.0.1:<port>/`. Playwright does not start it yet: the slice that adds the Settings row does (port 4603 is free in `e2e-config.ts`).

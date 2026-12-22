# Outlook calendar import

Outlook to Cybond, one way (cybond-specs#62). Built so far: the Microsoft sign-in client, the Graph read and the mapping, as plain modules with no caller. There is no route, action, table or Settings row yet, so nothing here runs in production. Read `docs/agents/google-import.md` first: Outlook reuses its planner, so what is there about links and fallbacks holds, except where "Before wiring it up" says otherwise. Retiring rows is one of the exceptions.

## The pieces

- **One planner.** Outlook items are read into the Google shapes `src/server/google-import/plan.ts` takes (`GoogleEvent`, `GoogleCalendarListEntry`), so there is no second sync engine. `src/server/outlook/graph.ts` answers the same five questions as `google-calendar-read.ts`.
- **Off unless configured.** `outlookCredentials()` (`src/server/outlook/config.ts`) is null unless both `OUTLOOK_CLIENT_ID` and `OUTLOOK_CLIENT_SECRET` are set. Every entry point must check it.
- **Scopes:** `openid email offline_access` and Graph's `Calendars.Read`. Never a write scope. `$select` is built from the schema in `src/lib/outlook-events.ts`: guests, the organizer, the full body and meeting links are never asked for, so do not add them to that schema.
- **Server-only.** `src/server/outlook/*` returns live tokens: never `'use server'`, and only the files listed in `tests/unit/outlook-boundary.test.ts` may import it.

## Sign-in (`oauth.ts`, `connect-cookie.ts`)

- Code flow with PKCE, outside Auth.js: connecting a calendar never signs anyone in or links a login.
- `newConnectTicket` draws the state, nonce and verifier; `sealConnect` signs them with the user's id into the `__Host-cy_outlook` cookie (10 minutes). The callback calls `openConnect` with the id from `auth()` and must **clear the cookie on every outcome**. The cookie is signed, not encrypted: its holder can read the verifier, which is useless without the client secret. `src/server/signed-ticket.ts` is shared with the MCP consent cookie; each use has its own key label and MAC context.
- `exchangeCode` returns `connected` or `refused` with a reason to show. `refreshTokens` returns `refreshed` or `reconnect`. A thrown `OutlookError` is our fault or Microsoft's: keep the connection and try later.
- **Save both tokens after every refresh.** Microsoft replaces the refresh token each time. `google-calendar.ts` saves only the access token and its expiry: do not copy that. Encrypt both with `encryptToken` before they are stored.
- The account id is `<tid>.<sub>`. The email is for display only: it can change hands.
- `OutlookError` carries a stage, a reason from a closed list and the HTTP status, never a URL, a token, an id or Microsoft's message. Log `outlookErrorFields(error)` and nothing more.

## Reading (`graph.ts`, `src/lib/outlook-events.ts`)

- **A failed read throws.** A failed page, a failed item inside a `$batch`, or an answer that cannot be read aborts the run, because a missing item reads as a deletion. That does not make a list proof of a deletion: see "Before wiring it up".
- **Two reads, series first.** One by type (a series of any age), one by end (the one-offs). They are merged by id and the later read wins, so an event both reads hold is listed once, as what it is now, even if it became a series, or stopped being one, in between. An item that paging repeats is listed once too. An event edited between the reads can still be in neither, or gone when its changes are read, which throws.
- **The window** is the Google first sync's, from `FIRST_SYNC_PAST_DAYS` back. A series that was over before it, and a moved or deleted occurrence that was and is before it, are read and left out (`importedSeriesSince`). A counted series the mapper refuses is given its longest possible run, so it can stay a little longer; one whose end cannot be read always stays. A lookup by id or UID has no window.
- **Next links** are followed only on Graph's own origin and version, so the token cannot be sent elsewhere.
- **Every run reads the calendar in full.** There is no sync token.
- **Occurrence ids are Cybond's own**, in Google's form: `<master id>_YYYYMMDDTHHMMSSZ`, or `_YYYYMMDD` in an all-day series, from the occurrence's original start and the id of the series it was read from.
- **A rule is exact or refused.** Whatever cannot be written as an RRULE (an unknown pattern, an unreadable zone or list of deleted occurrences, a start off the rule's first date) becomes a rule the mapper refuses, and the series imports as its instances.
- **Zones** come as Windows names. `src/lib/windows-time-zones.ts` is generated from Unicode CLDR 49; an unknown or custom zone falls back rather than take the calendar's, and so does a series whose rule and event name different zones.
- **UIDs.** Outlook wraps another system's UID in its own id. `meetingUidOf` unwraps it so a meeting held in Google and Outlook shares one UID; `outlookUidForms` gives both spellings for a lookup. An occurrence takes its series' UID, but a one-off whose id still names a date (an invitation to that date alone) keeps the whole id: under the series' UID, two such dates would read as one meeting, and as a copy of the series.
- A calendar's `timeZone` is null: Graph keeps it in the mailbox settings, which need another permission.

## Before wiring it up

- **Absence is not a deletion.** Graph pages by offset, so an item deleted while a list is being read can push another one past the reader. Before a full list retires the link of a one-off or a master, ask `getOutlookEvent` for its item. Null: retire it. An item that is now over before the window: retire it too, because the list left it out on purpose, and keeping it would leave its old future events in place for good. Anything else: the list missed it, so stop the run and let the next one read again. Children do not go through this check: the next point covers them.
- **Unlisted children.** The planner retires a child only with its master or on an explicit cancellation, because Google's delta sends one. Outlook sends none: when a moved occurrence goes back to its place, or a deleted one returns, it just stops being listed. On an Outlook list, an `override` or `cancelled` link whose listed master no longer lists it must be retired too, or the slot stays skipped and the moved event stays behind. The list leaves older children out on purpose, so apply this only when the original start (`original_start_at`) is inside the window. One case stays open: an older original start with a row inside the window. Either the move was undone in Outlook or the person moved the row here, and the link does not say which, because it stores no imported time. A fallback's moved occurrence is an `instance` link: it is right only after its instances are read again.
- `fallbackExpansions` (`plan.ts`) returns before it slides a fallback's window when the list is full, and skips a fallback whose etag is unchanged. Outlook lists are always full, so passed as they are, a fallback series would never get new weeks. The wiring must handle this.
- The etag of a fallback master does not change when only an occurrence was deleted, except where the mapping folds the deleted list in. The same change has to cover it.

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

## The fake Microsoft

`tests/e2e/support/fake-microsoft.mjs` serves the sign-in and Graph on one loopback root. It checks PKCE, spends each code and refresh token once, and refuses a Graph call without the `Prefer` header. `src/server/outlook/contract.test.ts` runs the real client against it over HTTP. The app reaches it through `E2E_MICROSOFT_API_ROOT`, which is ignored in production and takes only `http://127.0.0.1:<port>/`. Playwright does not start it yet: the slice that adds the Settings row does (port 4603 is free in `e2e-config.ts`).

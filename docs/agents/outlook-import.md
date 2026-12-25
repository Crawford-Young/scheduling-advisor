# Outlook calendar import

Outlook to Cybond, one way (cybond-specs#62). Built whole, from Settings to the sync, and **off**: `OUTLOOK_CONNECT` (`src/server/outlook/config.ts`) is `false`, so in production nobody can connect and nothing of it shows. Read `docs/agents/google-import.md` first: Outlook reuses its planner, so what is there about links and fallbacks holds, except where "What a full list proves" says otherwise.

## The pieces

- **One planner.** Outlook items are read into the Google shapes `src/server/google-import/plan.ts` takes (`GoogleEvent`, `GoogleCalendarListEntry`), so there is no second sync engine. `src/server/outlook/graph.ts` answers the same five questions as `google-calendar-read.ts`, and a sixth, `confirmOutlookEvents`. `src/server/outlook/reader.ts` puts them behind the sync's `CalendarReader`: stored calendar ids (`outlook:…`) come in and go out, and Graph only sees its own. It takes a function that returns a live access token, asked on every read, never a user id: the caller binds it to one person.
- **Off, and off unless configured.** `outlookCredentials()` (`src/server/outlook/config.ts`) is the one gate, and every entry point must check it. It is null while `OUTLOOK_CONNECT` is `false`, and unless both `OUTLOOK_CLIENT_ID` and `OUTLOOK_CLIENT_SECRET` are set. The fake Microsoft (below) stands in for the constant, never for the two values. Before turning the constant on: check every point under "Unconfirmed", and register `<NEXT_PUBLIC_APP_URL>/api/connect/outlook/callback` as a redirect URI of the Entra app. While it is off, connect throws, the callback answers 404, no token is refreshed and Settings hides the row; only a disconnect still works, as letting go is always allowed. The privacy page's Microsoft section follows the constant alone, so it is hidden in the e2e too.
- **Scopes:** `openid email offline_access` and Graph's `Calendars.Read`. Never a write scope. `$select` is built from the schema in `src/lib/outlook-events.ts`: guests, the organizer, the full body and meeting links are never asked for, so do not add them to that schema.
- **Server-only.** `src/server/outlook/*` returns live tokens: never `'use server'`, and only the files listed in `tests/unit/outlook-boundary.test.ts` may import it. `tests/unit/server-core-boundary.test.ts` holds `src/server/signed-ticket.ts` to the server too.

## Sign-in (`oauth.ts`, `src/server/connections/connect-cookie.ts`)

- `connectOutlookCalendar` (`src/server/actions/outlook-calendar.ts`) sends the person to Microsoft and `GET /api/connect/outlook/callback` takes the answer. One Outlook account per person: another one is refused (`other-account`) until they disconnect, because the imported calendars belong to the first. A refusal returns to `/settings?connect=<reason>`, whose words `connectNotice` holds. Anyone can write such a link, so it answers an `outlook-…` reason only while Settings offers Outlook.
- Code flow with PKCE, outside Auth.js: connecting a calendar never signs anyone in or links a login.
- `newConnectTicket` draws the state, nonce and verifier; `sealConnect` signs them with the user's id into the `__Host-cy_outlook` cookie (10 minutes). Google's connect flow uses the same module; a ticket for one provider never opens for the other. The callback calls `openConnect` with the id from `auth()` and **clears the cookie once an answer has matched it**, a throw after that included, as Google's callback does. Every other answer (the 401, the 404, `expired`, the rate limit, a throw before the match) leaves it: it may belong to a newer connect, in another tab, that is still open, and it expires on its own. A throw goes to `reportError` and answers as `failed`, or as the 404 while Outlook is off. The cookie is signed, not encrypted: its holder can read the verifier, which is useless without the client secret. `src/server/signed-ticket.ts` is shared with the MCP consent cookie; each use has its own key label and MAC context. `connect-cookie.ts` also takes `randomToken` and `pkceChallengeOf` from `@/server/oauth/crypto`, the MCP OAuth server's module: a known coupling, so a change to either function changes this sign-in too.
- `exchangeCode` returns `connected` or `refused` with a reason to show. `refreshTokens` returns `refreshed` or `reconnect`. A thrown `OutlookError` is our fault or Microsoft's: keep the connection and try later.
- **Both tokens are saved after every refresh** (`outlookAccess` in `access.ts`, `saveRotatedTokens` in the store), because Microsoft replaces the refresh token each time. `src/server/services/impl/google-calendar.ts` saves only the access token and its expiry: do not copy that. Of two runs that refresh with the same token, one may be refused, and the other's tokens are kept whichever writes first: the refusal (`markRefreshRefused`) changes the row only while it still has the token that was read, and leaves `updated_at` alone; the save takes the row while it has that token, or while it is `reconnect_needed` with the `updated_at` that was read. A disconnect deletes the row and every connect sets a new `updated_at`, so a late save never writes over either. Any new write to an Outlook connection must keep to that: set `updated_at` when it stores a grant, and only then. A stored token no key opens is left as it is, as in `getConnection`.
- **A 401 from Graph does not ask for a reconnect.** When Microsoft ends the access early, runs fail until the stored access token runs out (about an hour at most). The refresh after that is refused, and then the person is asked.
- **Disconnect deletes the connection first** (`deleteOutlookConnection`), then keeps or removes the imports of Outlook calendars alone. Microsoft has no call that ends one app's grant, so Settings links to the two pages where a person can.
- The account id is `<tid>.<sub>`. The email is not stored: it can change hands.
- `OutlookError` carries a stage, a reason from a closed list and the HTTP status, never a URL, a token, an id or Microsoft's message. Log `outlookErrorFields(error)` and nothing more.

## Reading (`graph.ts`, `src/lib/outlook-events.ts`)

- **A failed read throws.** A failed page, a failed item inside a `$batch`, or an answer that cannot be read aborts the run, because a missing item reads as a deletion. That does not make a list proof of a deletion: see "What a full list proves".
- **Two reads, series first.** One by type (a series of any age), one by end (the one-offs). They are merged by id and the later read wins, so an event both reads hold is listed once, as what it is now, even if it became a series, or stopped being one, in between. An item that paging repeats is listed once too. An event edited between the reads can still be in neither, or gone when its changes are read, which throws.
- **The window** is the Google first sync's, from `FIRST_SYNC_PAST_DAYS` back. A series that was over before it, and a moved or deleted occurrence that was and is before it, are read and left out (`importedSeriesSince`). A counted series the mapper refuses is given its longest possible run, so it can stay listed for a good while after it ends; one whose end cannot be read always stays. A lookup by id or UID has no window.
- **Next links** are followed only on Graph's own origin and version, so the token cannot be sent elsewhere.
- **Every run reads the calendar in full.** There is no sync token.
- **Occurrence ids are Cybond's own**, in Google's form: `<master id>_YYYYMMDDTHHMMSSZ`, or `_YYYYMMDD` in an all-day series, from the occurrence's original start and the id of the series it was read from.
- **A rule is exact or refused.** Whatever cannot be written as an RRULE (an unknown pattern, an unreadable zone or list of deleted occurrences, a start off the rule's first date) becomes a rule the mapper refuses, and the series imports as its instances.
- **Zones** come as Windows names. `src/lib/windows-time-zones.ts` is generated from Unicode CLDR 49; an unknown or custom zone falls back rather than take the calendar's, and so does a series whose rule and event name different zones.
- **Private items.** Any `sensitivity` but `normal` (personal, private, confidential, or a value we do not know) is read as Google's private flag, so the row is imported at the strictest sharing level, and the rules in `docs/agents/google-import.md` for that flag hold.
- **UIDs.** Outlook wraps another system's UID in its own id. `meetingUidOf` unwraps it so a meeting held in Google and Outlook shares one UID; `outlookUidForms` gives both spellings for a lookup. An occurrence takes its series' UID, but a one-off whose id still names a date (an invitation to that date alone) keeps the whole id: under the series' UID, two such dates would read as one meeting, and as a copy of the series.
- A calendar's `timeZone` is null: Graph keeps it in the mailbox settings, which need another permission.

## What a full list proves (`sync.ts`, `plan.ts`)

A reader with a `confirmAbsent` is one that lists in full on every run and sends no changes. Google's is null, and none of this runs for it. Each rule is held by unit tests in `plan.test.ts` and by `tests/integration/outlook-import-full-reads.pg.test.ts` (the real reader, planner and batch over a made-up Graph calendar).

- **Absence is not a deletion.** Graph pages by offset, so an item deleted while a list is being read can push another one past the reader. `absentLinks` names the live one-offs and masters the list should have held, rows edited in Cybond included, and `confirmOutlookEvents` asks for each by id, 20 to a `$batch`:
  - Not found: listed to the planner as cancelled, so it retires.
  - Changed to end before the window: cancelled too, as its old future events must go. "Changed" is an etag other than the link's.
  - Only aged out of the window, or refused with any other 4xx: left out, and nothing about it changes. One such item never stops a run.
  - Still there: planned as if the list had held it.
  - A 401, 403, 429 or 5xx fails the run, and nothing is written.
  - The empty-list guard comes first.
- **An empty list is asked twice.** A broken read can answer as an empty calendar. A list with no items, while a live link would have been in it (`holdsListed`, `plan.ts`), fails the run with `list:EmptyList` and writes nothing; the next run believes an empty list only when that is the calendar's `last_error`, so any other outcome in between starts over. A calendar the person really emptied therefore clears one run later. Outlook only: Google's empty full list is believed at once, as before.
- **A retired item can come back.** `revivedLinks` names the released links whose item is listed live again. They are taken out of the stored state before planning and deleted in the batch, so the item is imported as new. A series takes its released children with it. A link the person's own delete or a deselect left is never one of these.
- **An undone exception.** When a moved occurrence goes back or a deleted one returns, it only stops being listed. `undoneChildren` finds the `override` and `cancelled` links their listed master no longer has:
  - The row can be removed, and the slot is in the part of the series generated so far: its link is dropped, the row deleted and the slot refilled from the series' stored rule (`occurrenceAt` in `generation.ts`). The series is not rebuilt, which would lose edits made here.
  - The row put back is never shared more widely than the one it replaces: `removedFloor` (`plan.ts`) is that row's own level, or the strictest one when there is no row to read it from, and `withinFloor` (`sync.ts`) applies it. A deleted occurrence has no row left, so it comes back at the strictest level, whatever its series is set to. It takes the series' own time (slot 0), never an extra time added here.
  - The slot is past the part generated so far (`heldSlot`, `plan.ts`): nothing is put back yet, as no row may stand past `generatedThrough`. The link goes on holding the slot as `cancelled` (a moved occurrence's row is removed and its link becomes one), so the sweep passes it. The first sync after the series is generated that far puts the occurrence back, at the strictest level whether it was deleted or moved. When the same run changes the series' schedule, the link holds the new time that day.
  - The row must stay (fixed, completed, checked in or begun): the link is detached and still holds the slot, so no second event appears there.
  - An occurrence the person deleted stays deleted.
  - An original start before the window proves nothing by itself, as the list leaves those out on purpose. The row goes only if it stands inside the window and was not edited here.
- **Fallback series** are expanded again on every run that lists them, as neither their etag nor the list says that an occurrence changed or that new weeks are due. Each costs one `instances` read per run.
- **Known limits.** After a series is revived, a later rebuild no longer knows the upcoming rows kept from its first life. A row that is completed or fixed between the read and the write keeps its link while its slot is refilled as well.
- **Imported rows stay out of Cy's context block (#429).** `buildContextBlock` leaves out every row with an import link ("Cy's context block" in `docs/agents/google-import.md`). An Outlook row carries that same link, so it is left out too; `tests/integration/google-import-links.pg.test.ts` holds it. The line that tells the model rows were left out (`IMPORTED_LEFT_OUT_LINE`, `src/lib/chat/context-format.ts`) still names Google Calendar alone: reword it before turning the constant on.

## In the app

- Settings: `calendar-connection-row.tsx` is the one row both providers use, with each one's words in `integrations-section.tsx`. `google-import-section.tsx` is the one picker, with the ids `google-import` and `outlook-import`. The calendar page's `ReconnectNotice` names the provider that stopped.
- Everything after the pick is the Google import's: Sync now, the sync on opening the calendar, Restore and the notes on imported events. One provider failing does not stop the other, and they share the cap on calendars per round. While Outlook is off, its calendars that are still picked are left out of a round and of the read that decides whether one is due (`selectedBy`, `runs.ts`).
- `tests/e2e/signed-in/outlook.spec.ts` drives connect, pick, import, two token refreshes, disconnect with "remove", both refusals from Microsoft, and a stopped connection through to its reconnect, with browser axe in both themes.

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
11. Whether an event moved to another calendar is still found by id under the old one. If it is, it stays imported from both.
12. Whether a series master's etag changes when only one occurrence is deleted or moved. We assume it does not.
13. A `$batch` answers 404 for a deleted event, asked by its immutable id. Any other 4xx would keep a deleted event here for good.
14. The two pages the row links to after a disconnect, `https://account.microsoft.com/privacy/app-access` (personal) and `https://myapps.microsoft.com` (work or school), list Cybond and can remove it. Only answers on Microsoft Q&A say so.
15. Whether a refresh token that was spent is refused at once, or still works for a while. Both are handled; the fake server refuses it at once.

## The fake Microsoft

`tests/e2e/support/fake-microsoft.mjs` serves the sign-in and Graph on one loopback root. It checks PKCE, spends each code and refresh token once, and refuses a Graph call without the `Prefer` header. `src/server/outlook/contract.test.ts` runs the real client against it over HTTP. The app reaches it through `E2E_MICROSOFT_API_ROOT`, which is ignored in production and takes only `http://127.0.0.1:<port>/`. Playwright starts it with the signed-in helpers (`:4604`, `E2E_FAKE_MICROSOFT_PORT`), and its presence turns Outlook on there. Its consent page says yes at once. Two cookies on its own origin change that for one browser: `fake-microsoft-account` is the account to answer as (give each test its own), and `fake-microsoft-refusal` (`cancelled` or `admin-approval`) sends the person back without a code. It answers `invalid_grant` to a refresh token it never gave, which is how `seedRevokedOutlook` makes a revoked connection.

# The phone app's API (`/api/v1`)

The phone app reads a person's week, one session with its plan, their habits and their profile basics, saves check-ins (cybond-specs#67), creates, edits and deletes events (cybond-specs#69), and lists friends, answers their requests and reads a friend's week (cybond-specs#81). Everything answers JSON to a bearer token; nothing here makes a series, turns an event into one, or changes what an event shares.

| Route                                                | Answers                                                         | Core                                                           |
| ---------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------- |
| `GET /api/v1/profile`                                | id, name, time zone, units, clock, reminders on or off          | `getAppProfileFor` (`src/server/core/app-reads.ts`)            |
| `GET /api/v1/schedule?from&to&timeZone`              | the events that start on at most 7 local dates, check-ins too   | `getAppScheduleFor`                                            |
| `GET /api/v1/events/{eventId}`                       | one event, its description and its plan                         | `getAppEventFor`                                               |
| `GET /api/v1/habits?timeZone`                        | the tracked series, with this week's count and the next session | `getAppHabitsFor`                                              |
| `PUT /api/v1/events/{eventId}/check-in`              | what became of the check-in, and the one the event holds now    | `saveAppCheckInFor` (`src/server/core/app-check-in.ts`)        |
| `POST /api/v1/events`                                | the event as stored                                             | `createAppEventFor` (`src/server/core/app-calendar-writes.ts`) |
| `PATCH /api/v1/events/{eventId}`                     | `saved` or `unchanged`, and the event as stored                 | `editAppEventFor`                                              |
| `DELETE /api/v1/events/{eventId}?scope`              | `deleted`                                                       | `deleteAppEventFor`                                            |
| `GET /api/v1/events/{eventId}/series-delete-preview` | what deleting its series would keep                             | `getSeriesDeletePreviewFor`                                    |
| `GET /api/v1/chats`                                  | the chats with Cy, last used first                              | `listAppChatsFor`                                              |
| `POST /api/v1/chats`                                 | the chat as stored                                              | `createAppChatFor`                                             |
| `GET /api/v1/chats/{chatId}`                         | one chat with its messages                                      | `getAppChatFor`                                                |

## The contract

- **One description.** `src/lib/api-v1/contract.ts` holds a Zod schema for every request, answer and error, and `API_ROUTES` says which route uses which. It is pure: no server import. `docs/api/api-v1.schema.json` is generated from it with `just api-schema`; `tests/unit/lib/api-v1/json-schema.test.ts` fails when the two differ. The recipe also copies the file to `phone/src/api/schema.json`. Change the schema, run the recipe, commit all three. A new answer or error code also needs its reader in `phone/src/api/contract.ts`.
- **What may change under `/api/v1`.** An answer may gain a field, so a client ignores fields it does not know. No field is removed, renamed or given another meaning, and no closed list gains a value. The plan is the stored shape, so a new kind of dose or diagram shape fails the drift test: decide there what v1 answers for it.
- **Values.** Instants are UTC with milliseconds. Local dates are `YYYY-MM-DD`, and the answer names their zone in `timeZone`. Titles, locations and descriptions are the person's own text as typed: this API does not clean them for a model as the MCP readers do, so never hand one of its answers to Cy or an MCP tool. `color` is the event's own stored colour name or null (`src/lib/event-colors.ts`, the web picker's list without its no-colour choice); a session carries the colour it was generated with. `colorHex` is the Google calendar's colour of an imported event with no colour of its own, else null, decided as the calendar page decides it (`importedColors` and `importedEventColor`, "Calendar colour" in `docs/agents/google-import.md`): an imported session takes it through its series. The two are never both set, so a client draws `colorHex`, else `color`, else its default. All-day events are answered the same way. The colours are read only when an event in the answer has no colour of its own.
- **Reminders are read only.** `remindMinutesBefore` on every answered event is the stored lead time in minutes: 0 at the start, null for none. An all-day event may hold a number too, but nobody is reminded of one, so the app skips it. `remindersEnabled` on the profile is the person's own switch (`calendar_prefs.reminders_enabled`), false until they turn it on. No route changes either: a `POST`, `PATCH` or check-in body that names one is refused with 400, like any unknown field.
- **Errors.** One shape, `{ "error": { "code", "message" } }`; `API_ERROR_STATUS` gives each code its status. `message` is for logs, holds nothing of the cause, and a client decides by `code`. An id that is missing, deleted, malformed or another person's answers the same `not_found`. `event_changed` and `already_exists` carry the event as stored now beside `error`, in `event`.
- **The schedule** covers events by the date they START on: one that began the evening before `from` is not in it. Past 500 events it answers the first 500 and `truncated: true`. The habit week is the calendar's, Sunday to Saturday, in the zone asked for.
- **The profile's `id`** is `appAccountId` (`src/server/core/app-account-id.ts`): a one-way SHA-256 over `cybond-app-account:v1:` and the `users.id` of the token row, never anything from the request. It is opaque and not the database id. It is the same at every sign-in of one person and differs between people, so the app compares it before it sends check-ins that waited offline. No request takes it. Nothing is stored and no secret goes in, so it never changes: changing the prefix would make every phone see another account.

## One request

`serveApi` (`src/server/api-v1/endpoint.ts`) wraps every route, in this order:

1. **Bearer present**, in the `Authorization` header only: a token in the URL is never read. Without one → 401.
2. **Budgets read before the lookup**, caller IP then bearer; an empty one → 429 `Retry-After: 60`.
3. **The token.** Unknown, expired, revoked, for another resource, held by another client, or with any scope but `app:use` alone: one 401 `unauthorized` with `WWW-Authenticate: Bearer`, which never says which, and never a redirect to the login page. A failed bearer spends the caller IP's budget.
4. **The user's limit**; a refusal spends the bearer's budget. A write then counts against the write limit too.
5. **The query, then the body** of a write. A query parameter the route does not know, or one given twice, → 400. A body that is not `application/json` → 415, over 256 KiB → 413, off the contract → 400: an unknown key, or text with U+0000 or half a surrogate pair, which Postgres cannot store (`src/lib/storable-text.ts`, the MCP tools' rule). A `DELETE` has a query and no body (`serveQueryWrite`).
6. **The route**, with the `userId` of the verified token row. No route reads an identity from the request.

| Limiter (`src/lib/redis.ts`) | Key                | Window    | Outage |
| ---------------------------- | ------------------ | --------- | ------ |
| `apiIpRatelimit`             | `api:ip:<ip>`      | 120 / 1 m | open   |
| `apiBearerRatelimit`         | `api:th:<sha256>`  | 60 / 1 m  | open   |
| `apiReadRatelimit`           | `api:u:<userId>`   | 120 / 1 m | open   |
| `apiWriteRatelimit`          | `api-w:u:<userId>` | 30 / 1 m  | closed |

In a limiter outage reads go on and a write is refused with the same 429 `Retry-After: 60`, as MCP writes are: nothing is stored, and the app keeps the check-in and sends it again.

- **Every answer is `Cache-Control: no-store`.** No CORS header is ever sent, no cookie counts, and `OPTIONS` answers 405 like every other method a route does not serve (`refuseAllBut`). `HEAD` is Next's own, served from `GET` with the same checks.
- **`src/proxy.ts` lets `/api/v1` through** so it answers its own 401. A new route there MUST go through `serveApi`: `tests/unit/api-auth-gate.test.ts` lists each one.
- **Layers.** Route files name a handler from `src/server/api-v1/`, which calls the core. Only `src/server/**` may import the core. The app's readers share the row queries of the MCP readers (`src/server/core/read-rows.ts`) and shape them apart, so a change for one never changes what the other answers.
- **Every 200 is held to the contract** as it is sent: the route's `response` schema parses it, which drops a field the contract does not name. A read off the contract answers 500. A check-in is stored by then, so an answer that fails the contract is sent whole, as it was built, and never as an error that would have the app send it again: build that answer field by field, since the parse is no net there. Both report the route and the names of the fields at fault, never a value.
- **Faults** are reported by name only, never with a query, a bound value or a token.

## Signing in

The app is one of Cybond's own OAuth clients (`src/server/oauth/first-party-clients.ts`; the server's rules are in `docs/agents/mcp-oauth.md`), so it never registers:

| Parameter               | Value                                                       |
| ----------------------- | ----------------------------------------------------------- |
| `client_id`             | `cybond-phone-app` (public: it has no secret)               |
| `redirect_uri`          | `dev.crawfordyoung.cybond:/oauth/callback`, matched exactly |
| `scope`                 | `app:use`, and nothing beside it                            |
| `resource`              | `https://cybond.crawfordyoung.dev/api/v1`                   |
| `code_challenge_method` | `S256`                                                      |

- **The flow.** The app opens `/oauth/authorize` in the system browser, the person signs in and presses Allow, and the code comes back on the redirect. `/api/oauth/token` trades it for a 30-minute access token and a refresh token; each refresh replaces both, and a refresh token used twice ends the sign-in. Signing out posts the refresh token to `/api/oauth/revoke`.
- **No plan is needed**, as on the website: `mayConnect` says so to the consent page, its action, the code exchange and the refresh. MCP clients and the browser extension still need one.
- **One token, one door.** `serveApi` checks the token with `verifyClientToken(token, APP_ACCESS)`: this client, this resource and exactly this scope. The app's token opens nothing at `/api/mcp` or `/api/site-blocking`, and theirs open nothing here.
- **Settings → Connected apps** lists it as "Cybond phone app" and Disconnect signs it out. A person has one grant per client, so that is every phone they signed in on.
- **PKCE and consent, every time.** The code is traded only with the verifier of the sign-in that asked for it. The consent page is shown at every sign-in, with no remembered answer, and says to go on only when the person just started it.

## The check-in

An event holds one check-in: `day`, a yes or no with a note, or `session`, a plan checked in by item. The request carries `checkedInAt`, the moment of the tap, and a retry sends the same one. A moment up to 5 minutes ahead of the server (`MAX_MINUTES_AHEAD`) counts as now; one further ahead is refused with 400 `clock_ahead` before anything is read or written.

| What the event holds                                    | Answer                                       | Written |
| ------------------------------------------------------- | -------------------------------------------- | ------- |
| nothing                                                 | `saved`                                      | yes     |
| the same content, saved at or after `checkedInAt`       | `unchanged`                                  | nothing |
| another one, saved or changed at or after `checkedInAt` | `kept_newer`, with that one                  | nothing |
| an older one, the same content or another               | `saved`                                      | yes     |
| an older session check-in, and a `day` one is sent      | 409 `session_check_in_exists`, as on the web | nothing |

A tap that would write is refused with 409 `no_start_time` on an event with no start, and with 409 `plan_mismatch` when its results do not fit the plan the event holds now. A moved session takes its check-in on its new time.

**A 400, 404 or 409 on a check-in is final.** The app shows it to the person, loads the event again and does not resend. `clock_ahead` is final until the phone's clock is right: the app says the clock is wrong, and the person checks in again, which is a new tap with a new `checkedInAt`. A 429, a 500 or no answer at all is worth sending again, as is a 401 once signed in.

- **The same content tapped again later is a new tap.** It writes its own moment, so another answer tapped in between and sent late does not replace it, and it sets the event's status again.
- **A tick on the web calendar is a status only.** It carries no check-in and no moment, so a phone tap that arrives after it sets the status.
- **A stored check-in that no longer reads** is written over by a later tap of its own kind, and by a later session check-in whichever kind it is. A later `day` tap over a session one that no longer reads gets 409 `session_check_in_exists`, like any other session one. An earlier tap gets `kept_newer` with its kind and moment, the yes or no the event's status stands for, no note and empty `results`.

- **The moment is `check_ins.updated_at`.** This save stores the tap there; every other save of a check-in stores the time it ran. A new one must keep setting `updated_at`, or a late tap could write over it.
- **The rule is in the write.** neon-http has no interactive transaction, so `writeCheckIn` puts it in the `ON CONFLICT … DO UPDATE … WHERE`: the row is still the one that was read, and older than the tap. The start and the series come from the event's row in that statement, so an event moved since the read is checked in where it is now, and one deleted or left without a time writes nothing. The same statement sets the event's status from the row it wrote, so neither changes without the other. When it writes nothing, the save reads and decides again, at most 3 times. The locks before it follow the order in `src/server/check-in-writes.ts`.
- **Upcoming sessions move once.** `progressUpcomingSessions` runs only after a session save that wrote, so a resend never runs it. The same results tapped again later run it as the web does, as a check-in saved over itself, which moves nothing a second time.
- **Rules shared with the web.** `src/lib/session-results.ts` holds what results fit a plan and what status they give; `saveCheckInChanges` uses the same functions.

## Calendar writes

Create, edit and delete one event, or a whole series from now on (cybond-specs#69). `src/server/core/app-calendar-writes.ts` calls the core function the web app's action calls, so the rules of sharing, finished goals, plans and reminders are the web app's, and those of fixed events are too but for `allowFixed` (below); every answer with an event comes from `getAppEventFor`, so it is the event a read answers. An id in the path that is not the caller's answers `not_found` on all of them.

| Write               | Scope `event`    | Scope `series`                    |
| ------------------- | ---------------- | --------------------------------- |
| `POST` (always one) | `createEventFor` | none: no series is made here      |
| `PATCH`             | `updateEventFor` | `updateSeriesOccurrencesFor`      |
| `DELETE`            | `deleteEventFor` | `deleteSeriesFor`, `deleteFuture` |

- **What can be sent:** `title`, `startAt`, `endAt`, `allDay`, `location`, `description`, `color` (a name of the web picker, or null; never `colorHex`, which is only answered) and `fixed`. Only what is sent changes. Sharing, reminders (the lead time and the switch are only answered), the plan and the zone are not accepted: a new event takes the sharing the person set for new events, and a series edit reads the wall clock in the zone its series stores. A new time across a clock change therefore keeps the wall-clock time of every session.
- **Two scopes.** `event` is "This event", `series` is "All in series": the event and its upcoming sessions. "Every <Weekday>" is not offered, and any other scope is a 400.
- **What the person saw goes with the write.** A `PATCH` carries `timeSeen`, the time before the change; scope `series` also names the series shown, `seriesSeen`, on a `PATCH` and a `DELETE`. Another time or series stored by now answers `event_changed` with the event as it is now, and nothing is written. With scope `event` the time is held in the write's own WHERE too, so of two moves at once one is saved and the other gets that answer. With scope `series` the event's time is compared when it is read, here and again in `updateSeriesOccurrencesFor`, and not held after that (Known limits).
- **A repeat is a success.** An edit that finds everything as it asks answers `unchanged` and writes nothing, whatever `timeSeen` says. A create sent again answers the event it made. A delete sent again answers `not_found`, or `not_in_series` for a series delete whose event stayed as a one-off: the app takes both as done.
- **The id of a new event is made by the app.** The caller's own event under that id with other content answers `already_exists` with that event, and nothing is overwritten. An id that cannot be used for any other reason answers `not_saved`, which carries no event and gives no reason: make a new id and send again.
- **Fixed events ask first.** A fixed event refuses every change and its delete with `event_fixed`, as a fixed series refuses its delete, until the request says `allowFixed` (`true`, sent once the person confirmed). Changing `fixed` alone on one event needs no yes. A yes with scope `event` moves the event and leaves it fixed; the web app asks for Fixed to be turned off in the same save instead. The yes is about this event. When it is not fixed itself, another upcoming session that is fixed still refuses a move of the series, with `series_has_fixed`. When it is, the series moves after the yes: in a fixed series every upcoming session moves, and in one that is not fixed any other session fixed on its own keeps its time. `fixed: false` takes the lock off the whole series when this event or its series has it, and changes nothing when neither does; it needs no yes from a session that is not fixed. Sent with a move from such a session of a fixed series, it is refused with `series_has_fixed`; from a fixed session, after the yes, it moves and unfixes them all. For scope `event`, `confirmedFixed` (`WriteOptions`) puts the rule in the write's own WHERE.
- **Before "All in series" is deleted**, ask `series-delete-preview`: `keptSessions` stay because they are fixed on their own or checked in, `keptAddedEvents` because the person added them, and `fixed` says the series itself is. They are the web question's counts. An edit has no such question here: it never carries a plan, so no session loses its own.
- **`DELETE` has no body.** Its scope, `seriesSeen` and `allowFixed` are in the query, as some clients and proxies drop the body of a `DELETE`. None of them is a secret.

| Code (all 409)           | When                                                                                                                         | Carries `event` |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `already_exists`         | the caller's own event has this id and other content                                                                         | yes             |
| `not_saved`              | the event cannot be saved under this id                                                                                      | no              |
| `event_changed`          | another time, or another series, than the one seen                                                                           | yes             |
| `event_fixed`            | fixed, and no `allowFixed`                                                                                                   | no              |
| `not_in_series`          | scope `series` on an event in none                                                                                           | no              |
| `no_start_time`          | scope `series` on an event with no start                                                                                     | no              |
| `series_has_fixed`       | a move, and another upcoming session is fixed; or a move with `fixed: false`, sent from an unfixed session of a fixed series | no              |
| `series_merged`          | the series was merged into another                                                                                           | no              |
| `series_repeats_by_date` | another day for a series that repeats by date                                                                                | no              |
| `series_days_differ`     | another day for a series whose days have their own times                                                                     | no              |
| `series_past_midnight`   | the shift would take another day of the series past midnight                                                                 | no              |

`REFUSAL_OF` maps each by the core's own constant, never by its text; an answer it does not know is a 500.

**Rules the web app keeps in its forms, held here by the request or the write:** the question before a fixed event or series changes or goes, a title that is not blank, an end after the start, and a location or description trimmed, with an empty one stored as null.

## Chats

The chats with Cy (cybond-specs#82). The app and the website read and write the same `conversations` and `messages`.

| Route                                | What it does                                                           | Answer        |
| ------------------------------------ | ---------------------------------------------------------------------- | ------------- |
| `GET /chats`                         | the chats to choose from, last used first, at most 50                  | JSON          |
| `POST /chats`                        | starts an empty chat under an id the app made                          | JSON          |
| `GET /chats/{chatId}`                | one chat with its messages, oldest first                               | JSON          |
| `POST /chats/{chatId}/messages`      | sends a message (`id`, `text`, `retry`, `timeZone`); Cy answers        | NDJSON stream |
| `POST /chats/{chatId}/cards/confirm` | does what a card asks; several at once only when all are changes       | JSON          |
| `POST /chats/{chatId}/cards/decline` | declines a card; with a `reason` Cy answers it, without only `end`     | NDJSON stream |
| `POST /chats/{chatId}/messages`      | runs a turn of Cy: `src/server/api-v1/chat-turns.ts`, `chat-stream.ts` |
| `POST /chats/{chatId}/cards/confirm` | saves cards: `src/server/api-v1/chat-confirm.ts`                       |
| `POST /chats/{chatId}/cards/decline` | declines a card, as a turn: `src/server/api-v1/chat-turns.ts`          |

- **The list** is the website's (`listUsedConversations` in `src/server/queries/conversations.ts`): own, not deleted, not expired, and used. A chat with no message is not in it, but opens by its id. An expired chat too: until the sweep removes it, it opens and its cards can be confirmed by its id, as on the website.
- **A create is safe to repeat.** The insert decides who gets the id, so a repeat, also at the same moment, answers the same chat. An id that is another person's, or an own deleted chat's, answers the same `not_saved`: make a new id. Every new id makes a row; an unused one expires like any chat.
- **The read shows what the website shows after a reload**, by the same helpers (`shownMessages` in `src/server/core/app-chats.ts`): the hidden line of a confirmed card is left out and its line in Cy's reply reads `Confirmed: `, or its saved words (`Logged …`, `Checked in …`, `Changed the plan of …`; `SAVED_FORMS` in `src/lib/chat/saved-card-lines.ts`). The line of a declined card stays `Proposed: `, and the person's own message under it reads `Declined: ` with the reason, and an empty reply is left out. `cut_off` marks a reply that was cut off; its question can be sent again with its `id` and `retry`.
- **`replyPending`** is the website's rule (`src/server/chat-reply-pending.ts`): this chat's turn holds the lock and its newest stored turn is the person's. The messages are read after it, so a reply stored in between is in the answer.
- **`canSend`** is false for the walk-through of a session: it is read here and goes on on the website. A message or a card sent to one answers `website_only`.
- **Foreign, deleted, missing and malformed** ids answer one same 404.
- **Ids in either case.** `chatPathIdSchema` and the card ids are read in lower case, as Postgres answers them, so the lock, the record of a card and a repeat never miss one for its letters. Answers carry the lower case.
- **A confirm saves as the website does now.** A habit's details follow the sharing setting as it is at the confirm (`withSettingNow`), not as it was when Cy proposed it.
- **A card to add says what it overlaps.** `withOverlapNote` (`src/server/api-v1/chat-overlaps.ts`) puts the website's warning about fixed events in the card's `notes`: the first day of an event, the first week of a habit, one read a card. A read that fails warns of nothing. The read of a chat holds no cards, only their lines, so it says nothing of overlaps.
- **The stream** is one JSON object per line: `waiting` first and after every 15 seconds of silence, `text` with the next piece of the reply, `card` for something to confirm or decline, and one last `end` whose `how` is `done`, `stopped_early`, `refused`, `cut_off` or `failed`. A stream that stops with no `end` was lost on the way: read the chat again.
- **Refusals come before the stream**, as the one error shape: `out_of_tokens` (402), `turn_in_flight`, `turn_in_flight_elsewhere`, `already_answered`, `already_stored` and `website_only` (409), `unavailable` (503). One turn runs per person, on the app and the website together.
- **A turn** (`chat-turns.ts`) is the shared `runChatTurn` with `refuseWalkThrough` and `recordsCardLines`: the line of a card that asks nothing (confirmed, or declined with no reason) is only stored, also after a question with no reply, and a retry finds its question past such lines. The website's turn sets neither. The website's chat limiter runs, failing closed, before the body is read (`serveWrite`'s `limit`).
- **A retry goes by id:** the text stored under it is what Cy answers, whatever text is sent. A declined card stored as confirmed answers `already_stored`.
- **The lines** (`chat-stream.ts`): `waiting` first and after each `CHAT_WAITING_SECONDS` of silence, then exactly one `end`, also when the turn's stream errors. A line that is only stored answers `end` alone. A tool is told only by its cards (`draw` in `chat-turns.ts`, the one place a card becomes a line).
- **Not listed by `GET /chats/{chatId}`:** `[CONFIRM] …`, `[CONFIRMED] …` and declines with no reason, which ask nothing and would read as a question with no reply, and a `cut_off` with no listed message to send again. The website shows a bubble for the last kind; a decline with a reason reads `Declined: …` in both.
- Tests: `src/server/api-v1/chat-turns.test.ts`, `chat-stream.test.ts`, `src/server/chat-turn-answer.test.ts`, `tests/integration/api-v1-chat-turns.pg.test.ts`.

## Friends

The person's friends, the requests on either side, and one friend's week. Sending a request, taking one back and the goals a friend shares have no route.

| Route                                                   | Answers                                                         | Behind it                                                  |
| ------------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------- |
| `GET /api/v1/friends`                                   | `friends`, `incoming` and `outgoing` requests                   | `getAppFriendsFor` (`src/server/core/app-friends.ts`)      |
| `POST /api/v1/friends/{friendshipId}/accept`            | `accepted`, or `unchanged` for a request they accepted before   | `acceptAppFriendRequestFor`                                |
| `POST /api/v1/friends/{friendshipId}/decline`           | `declined`                                                      | `declineAppFriendRequestFor`                               |
| `DELETE /api/v1/friends/{friendshipId}`                 | `removed`                                                       | `removeAppFriendFor`                                       |
| `GET /api/v1/friends/{friendshipId}/week?week&timeZone` | the friend, and what they share of the week that holds the date | `getAppFriendWeekFor` (`src/server/api-v1/friend-week.ts`) |

- **A person is named by `friendshipId`.** No answer carries their user id or email. The id is the same for a request and the friendship it becomes.
- **Order.** Friends by name (username without one, letter case ignored), requests newest first, a week's events by start; the id breaks a tie.
- **One 404.** An id that does not exist, is malformed, is someone else's, is pending, has ended or names a friend without a username (no profile page, so no week on the website either) answers the same status, headers and body on the week, and so does every write on a row it does not reach. An answer never tells the caller about a friendship they are not in.
- **A repeat.** Accept again answers 200 `unchanged`, to the person the request was sent to only. Decline and delete leave no row, so the second one answers `not_found`: a client takes that as done.
- **The writes are the web app's.** `src/server/core/friends.ts` holds each statement once, for the web actions and for these routes; every statement binds the caller. They count against the write limit, take no query and read no body.
- **The week's events come from `getProfileWeekEvents` alone,** called with the caller as viewer: the sharing rules live there (`docs/agents/profiles-visibility-friends.md`), and this reader neither adds a query on events nor filters. It maps each event field by field. A `busy` event is `kind`, `startAt` and `endAt`, with no id: a list keys it by its place. It sits outside `src/server/core` because no core file may reach the profile queries (`tests/unit/server-core-boundary.test.ts`).
- **The week** is Sunday to Saturday, as on the website. `week` is any date of it and is required, as `from` and `to` are on the schedule; `timeZone` left out is the person's stored zone. An all-day event is on its own days in that zone. Any event may begin before the week or end after it, so a client never takes `startAt` for a day of the week: which events belong to a week is `getProfileWeekEvents`' to say.
- **Two reads, no transaction.** A friendship that ends between finding the friend and reading the week gives the week anyone may see on the friend's profile. The next request is a 404.

Tests: `src/server/core/app-friends.test.ts`, `src/server/api-v1/friend-week.test.ts`, `tests/unit/app/api/v1/routes.test.ts`, and on a real Postgres `tests/integration/api-v1-friends.pg.test.ts`.

## Known limits

- **A stop between the two steps of a check-in.** If the function ends after the check-in is stored and before the upcoming sessions progress, they stay as they were: the resend answers `unchanged` and does not progress them. Checking in again does.
- **"Newer" is by the phone's clock.** A slow clock can lose to an older web check-in, and one up to 5 minutes fast is held to now, so its resend is a new tap until that moment has passed. One further ahead gets `clock_ahead`.
- **A plan changed between the read and the write is not checked again.** The results fitted the plan the save read, and are stored; the web's save does the same.
- **One grant per person, not per phone.** Disconnect in Settings signs out every phone they signed in on.
- **An event belongs to the date it starts on.** One that runs past midnight is in the first day's schedule only; a client that shows it asks for the day before too.
- **A create sent again after a delete makes the event again.** No trace of a deleted id is kept. The app drops a queued create once it has any final answer.
- **A create sent again after the event was edited** answers `already_exists`, with the event as edited: the app takes it as stored.
- **Moved and moved back is not a change.** `timeSeen` compares times, so an event moved away and back meanwhile takes the edit.
- **A repeat of "All in series" is not always known as one.** For an event moved by itself before, an `allDay` sent alone, an event seen without a time and a move made from a session standing in the spring clock gap (its series' wall-clock time does not exist that day), the rule cannot tell, and the repeat answers `event_changed` with the event as saved.
- **A series write reads its sessions before it writes,** as the web app's does: one fixed or moved by itself between the two is not seen, the edited event included.
- **A `DELETE` does not say which time was seen,** as the web app's does not: an event moved meanwhile is deleted at its new time.
- **A request's instants start in 1900** (`MIN_REQUEST_YEAR`), `timeSeen` and `checkedInAt` included; an earlier one is a 400. Reads have no such floor, so an event stored before then is shown and can be deleted here, and is edited in the web app.
- **`allDay` is taken as sent.** The API has no zone to check the two instants of an all-day event against.

## Tests

`src/server/api-v1/endpoint.test.ts` (order, limits, headers), `tests/unit/app/api/v1/routes.test.ts` (each route), `src/server/core/app-{reads,check-in,calendar-writes}.test.ts`, and on a real Postgres `tests/integration/api-v1-reads.pg.test.ts`, `api-v1-check-in.pg.test.ts` (every route with no token and with an unknown, expired, revoked or other person's one, and with every kind that is not the app's; the check-in races), `api-v1-calendar-writes.pg.test.ts` (each write, both scopes and every refusal with the rows read back, the same tokens, equal creates at once, a move racing a move, a clock change) and `api-v1-sign-in.pg.test.ts` (the whole sign-in without a plan, refresh, replay, disconnect, and each client's token at the others' doors). `tests/integration/support/app-token.ts` makes their tokens: a new route's test runs through its `NOT_THE_APPS` too.

- **Chats:** `src/server/core/app-chats.test.ts` holds the shapes and the read order, `tests/integration/api-v1-chats.pg.test.ts` whose chats each route answers and what a repeated or used id does.

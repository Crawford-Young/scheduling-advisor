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
  never from the week. The Cy tab is under "Chats with Cy".
- `src/features/friends/`: the friends, their requests and one friend's week, opened over the tabs
  from Me. See "Friends".
- `src/api/`: the API client, the readers of its answers and `schema.json`, a byte-for-byte copy
  of `docs/api/api-v1.schema.json`. `just api-schema` writes both (a test fails while they
  differ).
- `src/features/calendar/`: the Calendar tab, where events are made, changed, dragged and deleted. `CalendarTab` holds the view (kept on the
  phone) and the date (today at each app start); `CalendarScreen` and `EventDetails` draw by props.
- `src/app/(app)/`: everything behind the sign-in screen; `Stack.Protected` in the root
  layout keeps a signed-out phone out, not this layout.
- `src/data/`: the one interface the screens read from, `DataProvider` (the query client, the clock
  and the zone), `useWeek`, `useCalendarRange` (any dates, from the same weeks as `useWeek`),
  `useEvent` (one event with its plan and notes: the one way to load it), `useOpenedEvent` (which
  event the calendar has open, read from the loaded weeks, so it shows at once and without a
  network), `useHabits`, `useProfile`, `session-store.ts` (who uses the app: nobody, the demo or a
  signed-in person) and `signed-in.ts` (that person's API and storage). `src/demo/`: made-up data
  that answers as the API would. `src/storage/`: the key-value store and the phone's copy
  (`week-cache.ts`: the week, the profile and the habits each under their own key and time). Only
  `data/keep-loaded.ts` writes to the copy, as each load comes in; `clear()` removes all of it and
  rejects when something stays behind.
- A storage call the phone doesn't answer fails after `ANSWER_LIMIT_MS` (`createLimitedStore`
  in `storage/key-value.ts`, for AsyncStorage and the keychain alike), so no later write, new
  sign-in, leaving the demo or restart waits for it for ever. The call itself can't be stopped: when a write lands after its limit and a
  newer change of the same key was made since, the newest one is written again, so an old list of
  check-ins never takes back a newer one. Phone storage goes through `createAsyncStorageStore`,
  never through AsyncStorage itself.
- **What is already loaded stays on screen until newer data replaces it.** A refresh, a failure or
  another screen's state never hides it; a small line says it is old or that the refresh failed.
  Only what was never loaded shows the loading shape or the error, and that includes today when its
  week is new (Saturday to Sunday at midnight, or a restart in a new week): last week's day isn't
  today. Every screen that loads holds this with `describeStays` from `src/data/testing-stays.tsx`.
  A week whose earlier days did not load is `incomplete`: the screen says so, never that nothing is
  planned, and it is asked for again every minute.
- `src/auth/`: signing in and out, without React. See "Signing in".
- `src/config.ts`: the API's address.

## Signing in

- Only `src/auth/tokens.ts` refreshes the tokens: one refresh at a time, and nobody gets the new
  tokens before the phone tried to store them (if that fails, they work from memory and are saved
  again after 5 s). The server has no grace window, so a refresh token used twice ends the
  sign-in. Use `getPhoneAuth()`, and never make a second instance.
- Tokens and the sign-in under way live only in the phone's secure storage. No result, error, log
  line or test name carries a token, a code or a verifier.
- The API and the token server are asked through `src/api/phone-fetch.ts` only: Expo's `fetch` by
  name, with `redirect: 'error'`, so a token never follows a redirect. Read in its iOS and Android
  source for SDK 58, not tried on a phone; look again at each SDK step.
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
  (`cybond.check-ins.signed-in`): to `cybond.check-ins.id.<id>` when the profile had an `id`, else
  to `cybond.check-ins.unknown`. A sign-in that ends by itself only stops the queue; the next
  sign-in does the move.
- `openData().earlier` is for the unknown ones, which are never sent before the person says so:
  `asks()` with `subscribe`, `send()`, `remove()`. An account's own go on without a question.
  Today asks, in `EarlierCheckIns`.
- Screens get the queue from `useData().checkIns` or, with `earlier`, from `useSignedInData()` (both
  null in the demo), never from `openData()`.
- `src/data/check-in-sync.ts` decides when the queue is flushed: when the app starts, comes
  back to the front or gets its network back, on pull to refresh, on a save, on "Send" for the
  earlier ones, at `retryAt` while the app is in front, and when check-ins join the list without a
  tap. `DataProvider` makes it (`useData().checkIns`). Only a sign-out calls `flush()` besides it.
  `queue.onAnswer` tells the sync of every final answer as it comes, whoever began the round, and
  that is the one way answers get into the loaded data: another caller of `flush()` has nothing to do
  about them. `onRound` is only for `retryAt`.
- What waits is laid over the loaded weeks, habits and event when they are read
  (`useWaitingCheckIns.ts`), never written into them, so a reload can't lose it. Before the queue lets
  go of a check-in, its answer is written into every loaded week, also those only the calendar showed,
  and a new load of what it touches is begun (`check-in-changes.ts`). The done screen follows the
  queue: waiting, saved, a newer one stays, or, when refused, the event loaded again. The calendar
  draws no done marks; its Agenda has the habit counts.
- A refused one comes up over whatever screen is open (`RefusedCheckIns`), one at a time; closing it
  drops it. Today and the event say "Waiting to be sent"; for the open event `SayWaiting`
  says it aloud once, and the headers only show it. Today also says when one is stuck, and that
  some can't be read. Only a sign-out offers to delete those: a later version may read them.
- A sign-out (`src/data/sign-out.ts`) sends what waits first, for 10 s at most. If something waits, a
  session check-in was refused, or something can't be read, it asks: try again (only when
  something can still be sent), sign out and delete them, or stay signed in. A refused yes or no is
  dropped without a question. The question is `signOutQuestion` in `useSession`, and `SignOutDialog`
  draws it over every screen. It closes by itself when everything got sent (the sign-out goes on) or
  when that sign-in is over (no sign-out).
- `RefusedCheckIns` and `SignOutDialog` are an `Overlay` (`src/components/Overlay.tsx`), a View over
  the screens in `(app)/_layout.tsx`, never a native `Modal`: an iPhone that is still closing one
  doesn't show the next. Anything that listens to Android's back asks `isCovered()` first. A refusal
  ignores OK and back for its first 400 ms, and the sign-out question its delete button
  (`useNotAtOnce`). A refusal stays away while a sign-out runs and comes up after it
  if the person stays signed in. A screen's own `Modal` is a `ScreenModal` (`src/components/`): an
  overlay would lie unseen under it, so both wait until it is closed.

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

## Session

- `features/session/way-in.ts` says what the button to a session is called and how it opens. Today's path has it on the steps that are next or were missed. The calendar has it in an event's details, answered or not, for the events `hasSession` names.
- `/session/[eventId]` is one route (`features/session/SessionScreen.tsx`). The exercises, the check-in, the done screen and a refusal are phases inside it, so nothing typed travels in a URL. An event without a plan starts at the day check-in. From the check-in on, the event is the one the form was opened with: a reload never changes a form that is being filled in, and an event on the screen stays there when a reload fails.
- `features/session/` holds the exercises and the run, `features/session/check-in/` the forms, the done screen and the refusal, `pure/after-check-in.ts` what the done screen says.
- **Saving a check-in has one seam: `data/useSaveCheckIn.ts`.** No screen calls `source.saveCheckIn` itself. Signed in, every save goes through the queue, which owns the `checkedInAt`; the demo saves straight to its source. It answers `sent`, `waiting` (no final answer, or none within 4 seconds), refused, or not kept when the phone couldn't store it.
- A running session is kept on the phone under `runKeyOf(mode, eventId, date)` (`storage/kept-runs.ts`; the day counts in the demo only). `run-store.ts` is the only reader and writer of its shape. `kept-runs.ts` lists the keys, so `clearRuns(store, mode)` removes every run of the demo, or of an account at sign-out. It is cleared once the save is ok, and not before. A run left without a check-in goes 30 days after it was last written (`data/old-runs.ts`, at the start, once the queue is read): never one of a waiting or refused check-in, none at all while a check-in on the phone can't be read, and one whose age can't be read counts from when that was first seen.
- `setDone`, `markDone`, `skip` and `startOver` say what they were tapped on, and the run ignores one that comes too late. `useSessionRun` also takes two such taps within 400 ms for one (`src/pure/double-tap.ts`), because another button can take the first one's place. A test leaves time between its presses.
- `gestureEnabled` is off from the check-in on, because the iPhone's swipe can't ask before it leaves. A new way out of a form goes through `useGuardedBack`.

## Reminders

- The phone sets them itself, from the lead time of each event (`remindMinutesBefore`). No push, no push token, nothing for the server to send. The switch is on Me and counts for this phone only; the one for browsers is `remindersEnabled`, and with both on a reminder can come twice.
- `features/reminders/phone-notifications.ts` is the only file that imports `expo-notifications`. Its `.web.ts` twin answers null, and then Me has no row.
- `plan.ts` says which reminders to set and which to remove, from the loaded weeks (this one and the next). At most `MOST_AT_ONCE`, the soonest first, because an iPhone keeps 64. A lead time of null means none. A missing one means that the server doesn't say, so a reminder already set stays. No `remindersEnabled` in the profile means a server without reminders: no row.
- **The text is the title and the time, nothing else:** it shows on a locked phone.
- `reminder-keeper.ts` holds the choice and does one job at a time. Signing out goes through its `clear()`, which also removes the reminders in the tray. The demo has its own keeper (`demo-reminders.ts`), so its reminders and those of a sign-in never mix.
- `ReminderSync` tells the keeper what is loaded. `OpenedReminder` goes to the event of a tapped reminder: a session through `way-in.ts`, anything else to the calendar with its details open. Both are mounted once in each `DataProvider`.
- `event-to-open.ts` hands that event to the calendar, which takes it when its tab is in front. Over a session, a tap that leads to the calendar asks first, and leaves with `dismissTo`: `navigate` would put a second set of tabs on top.
- A reminder can open a session while another one is open. `openSession` brings one that is already in the stack to the front (`dangerouslySingular`), so there is never a second screen over one kept run. A session under another keeps what was typed: it closes only itself, leaves Android's back button alone (`InFront`), and the done screen above it goes back to it.
- A form or a question that is open in the calendar stays, also the question of a move and what is told of it. The event of the reminder is shown after it. The last tap wins: a later tap drops an event that still waits.

## Changing events

- `data/event-writes.ts` (`useEventWrites`) sends a create, an edit, a delete and the preview of a series delete. They need a connection and nothing is queued. `data/event-changes.ts` puts the answer into every loaded week before the caller hears of it. The demo does the same in memory.
- `pure/event-draft.ts` holds what a form or a move would save, and makes the request with only what changed and the time the person saw. `pure/event-times.ts` and `pure/zone*` do the clock work in the profile's zone.
- `features/calendar/ChangeFlow.tsx` asks before a change: this event or all in the series, a fixed event, each delete. `useChangeQuestions` holds the questions and "Try again", which sends the very same request. `ChangeQuestion` draws them inside a form, `ChangeSheet` those of a move or a delete.
- `features/calendar/editor/EventEditor.tsx` is the quick sheet and the full form over one `useEventForm`. A new event has one id per form, so sending the same form twice makes one event. When the event was changed elsewhere, the newer one goes under what the person typed (`rebased`): a field the person didn't touch is never sent. `onPropose` tells the grid where to draw an event that isn't saved.
- One `SheetHost` for the whole calendar, in `CalendarTab`, and its content switches: the month picker, the form, a delete, the details, then what is asked or told of a move. An iPhone that is still closing a modal doesn't show the next, so nothing in it makes a modal of its own, and what comes within 250 ms of its closing waits.
- An event's time is changed by dragging it or in its form. A tap on an event opens it.
- `useEventDrag` lifts an event after a hold. **One event moves at a time: `useMove` holds that one move, or none.** Until it is over, no event can be picked up, edited or deleted (`isLocked`, and `trouble` says so in the details). Everything else works. `placed` shows the event where it was dropped, in every view, for as long as it may still be saved there.
- When no answer comes to a move, `useMove` loads the event again from the server, never from the cache (`loadAgain`), and `pure/move.ts` judges by its times: saved, not saved, or changed elsewhere. The request can still land late, so an event found at its old time counts as not saved only when it was looked at 31 s or more after the sending, when the server has given up too (its `maxDuration` is 30 s). An earlier look is followed by a second one at that time. When a look fails, a line over the calendar says that it isn't known yet, with "Check again". It is also checked when the connection comes back, when the app comes to the front and when newer events were loaded. While loading the event keeps failing, lists asked for after those 31 s settle it (`freshSinceMs` of `useCalendarRange`): the new time means saved, the old one not saved, another one changed elsewhere.
- What is told of a move names the event. After "changed somewhere else" from a check nobody knows whether the move was saved first, so nothing is said of that. "Was not saved" goes away by itself when newer events show the event where it was dropped.
- "Try again" after a move that was not saved asks everything anew, of the event as it was just loaded. When the first request landed by then, the server answers `unchanged`, which counts as saved. A form and a delete still send the same request again.
- `storage/kept-move.ts` keeps a move on the phone from before the request goes out until it is known to be saved or the person closed what was said of it. The next start checks it the same way, and counts the 31 s from the time of sending kept with it. A record that makes no sense is removed, one the phone could not read stays for the next start. Signing out removes it, and so does a sign-in that ends by itself. The demo keeps none, because it starts afresh.
- What is told of a move waits until the Calendar tab is in front and nothing else is open there.
- A tap on an empty place of the grid is a `Pressable` behind the events, hidden from screen readers: they have the "Add event" button. `useSwipe` drops the press a browser sends at the end of a mouse swipe.

## Chats with Cy

- The tab (`src/features/cy/`) stands on `useCy` (`src/data/useCy.ts`): the open chat, its rows, the
  message being written and every ending. It opens the newest chat, or an empty one.
- `createCyTalks` (`src/data/cy-talks.ts`) holds drafts, the outbox, running replies and answered
  cards for one sign-in. The tab stays mounted, so all of it hangs on the source of that sign-in and
  is dropped at sign-out. Only the outbox is written to the phone: chats and drafts are in memory.
- **A message the server doesn't have lives in the outbox and nowhere else** (`src/pure/outbox.ts`):
  `sending` or `not_sent`, in the order typed. The text leaves the box in the same step as it goes
  in. It goes out at the first line of a reply, at `already_stored` or `already_answered`, when the
  server lists its id, or by Delete. Every other refusal, `turn_in_flight` too, and every lost
  connection leaves it there as "Not sent", with "Try again" and Delete. A newer message can be sent
  meanwhile.
- "Try again" sends the same id and text without `retry`, and the server tells whether it has it. If
  the chat was never made, it is made first under its own id.
- "Ask again" is for a message the server HAS without a reply (`cut_off`, or a reply that stopped).
  That is the chat's own state (`tailOf` in `chat-turns.ts`), is sent with `retry`, and never
  touches the outbox.
- `src/storage/kept-outbox.ts` keeps the outbox per account. What was `sending` when the app closed
  is `not_sent` at the start, until a list has it. A sign-in that ends by itself puts it aside for
  the same account (`clearData`), and a sign-out removes it (`clearAll`). A message written before
  the profile ever loaded has no known account, and goes when that sign-in ends.
- Change the outbox only together with `src/pure/outbox.random.test.ts`: random runs against a model
  of the server. `OUTBOX_SEED` and `OUTBOX_RUNS` repeat a failure or try more.
- A reply that was lost or has no answer yet is looked for every 4 seconds while the app is open, at
  most 75 times, then "Look again". Nothing is sent again without a tap.
- After every ending and every confirmed card the chats, weeks, habits and events load again. The
  screen never patches them itself. After a skipped card only its chat does.
- A card with no answer repeats the same request on "Try again", which is safe. Where the server
  would say the same again (`cardProblem`) there is no such button. A confirm may take as long as
  the first word of a reply (`SILENCE_MS`), and nothing can be sent while a card is being answered.
- A skip that the server answers with `already_stored` is shown as saved: the card was confirmed
  before, and the answer to that was lost.
- `rowsOf` draws what the server lists in its order. A message of the outbox, or a turn not listed
  yet, comes after the messages that were above it when it was typed (`above`).
- A send that got no answer may have arrived, so the chat loads again as soon as there is a network.
- What is typed before any chat is loaded is kept under `NO_CHAT` and moves into the chat that comes.
- The conversation follows its end only while a person is within 80 points of it, or has just sent
  something. A finished reply is announced once, whole.
- The only addresses a chat can open are https links in a text and `WEBSITE_URL`.
- `describeStays` takes `saved.chats` for this screen: it loads everything once before the trouble
  begins, because no chat is kept from before. Today's line from Cy (`CyLine`) opens the tab.
- The rules are in `src/pure/chat-turns.ts`, `cy-text.ts` and `rich-text.ts`. The demo has a made-up
  Cy (`src/demo/demo-cy.ts`), which sends no request.
- A reply is read line by line as it comes (`src/api/json-lines.ts`). A stream that stops without
  an `end` line, or is silent for `SILENCE_MS`, is `lost`: the server may still be writing, so load
  the chat and never send the message again by yourself.
- When the server answers "Ask again" with `already_stored`, the chat loads again and the button
  doesn't come back (`Turn.isStuck`).
- A chat that is loaded again holds a card only as its `Proposed:` or `Confirmed:` line. `rowsOf`
  puts the cards still in memory back in the place of those lines, so they can still be answered.
- An unknown role, kind, action or outcome from a newer server is read as a plain one, never an error.

## Friends

- `data/friends.ts` holds the hooks: `useFriends`, `useFriendWeek` and `useFriendWrites`. **The list and a friend's week are other people's data: in memory only, never on the phone's storage, and gone at sign-out.** `keep-loaded.ts` must not learn their keys (`data/friends.test.tsx` holds this).
- Accept, decline and remove need a connection and nothing is queued. A 404 to remove counts as done, since the first answer can have been lost. A 404 to decline counts as done only after an earlier decline got no answer and the fresh list doesn't show the person as a friend. A 404 to accept means that the request is gone, and the screen says so. Each write changes the loaded list and then loads it again.
- A fresh list without a friend drops their weeks.
- Running and failed sends of an answer to a request are held in `['friend-sends', mode]`. So a row stays busy after you leave the screen.
- A 404 on one week drops all the weeks held of that friend and loads the list again. The screen says "This week can't be shown." and never guesses why. Between two people this is all the app may say.
- A friend without a username has no week, because the server answers 404. The screen says it can't be shown, and the friend stays in the list.
- `friendDays` in `pure/friends.ts` puts the events on the seven days through `partsByDay`, as in the Calendar, so one that began before the week or runs past it shows only its parts inside. A busy event has no id: its key is its place in the answer, and there is nothing to press.
- All that a friend typed is shown as text. A link opens on a tap only, shows its address and must be https. `components/Avatar` loads a picture over https only and shows the initials when it fails.
- `useFriendWeek` stays `gone` once it was, until the screen is opened again. The question before removing a friend is a `Sheet`, since `Alert` does nothing in the browser version.
- `describeStays` takes `friends` and `friendWeek`: then all loads once first, because the phone never has them from before.

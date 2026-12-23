# The second step (passkeys, authenticator app, recovery codes, the reset)

Read the core in `AGENTS.md` first, then `docs/agents/auth-and-google.md` for the sign-in itself.

## The model (cybond-specs#63)

- **It is on while there is something to pass it with:** a passkey, or a confirmed authenticator app (`authenticator_apps.secret`). There is no flag to fall out of step. `hasSecondStepSql` in `src/server/mfa/state.ts` is the one definition; never write a second one.
- **A session records its own proof.** `auth_sessions.mfa_passed_at` is null until that session passes. A session of someone with a second step and no stamp is **pending**: signed in, and it opens nothing.
- **A passkey is two factors by itself.** Every ceremony requires user verification (face, finger or PIN), so signing in with one opens a session that has passed. Sign-in with Google then needs the app's code, a passkey or a recovery code.
- **`auth()` never returns a pending session.** It answers null, so a page, action or route that checks `auth()` is safe without knowing about this. The proxy refuses it too: 401 for an API path or an action, else a redirect to `/login/verify` with the page as `callbackUrl`. `openSession()` is the only way to see one, and `tests/unit/open-session.test.ts` lists every file that may call it. Adding a file there is a security decision.

## Changing the account takes a recent proof

- **Fifteen minutes** (`FRESH_MS`). `provenAt` is the second step's time, or the sign-in's for someone who has none. `src/server/mfa/actor.ts` holds both checks.
- **`securityActor(returnTo)`** guards adding or removing a passkey or the app, making recovery codes, and linking or unlinking Google as a sign-in. Signing a device out never asks: it only takes access away. It answers the session, `{ error }` or `{ confirm }`; the browser goes to `confirm`, a `/login/verify` address that leads back.
- **`mustConfirm()`** guards connecting a calendar (`connectWithScope` in `src/server/actions/google-calendar.ts`) and allowing an outside app (`decideAuthorization`). It never asks someone with no second step. A new kind of connection, or any new way into the account, must call it. Denying an app never asks, and the consent cookie is kept while the person confirms.
- **Coming back does not repeat the change:** the person presses the button again. Never carry an action through the address. `confirmPath` marks the way back with `confirmed=1`, and `ConfirmedNotice` (app layout and consent page) says so once and takes the mark off. The mark is only a message: nothing may trust it.
- **For someone with no second step the recent proof is a new sign-in:** with Google, or with a code by email when the account has no Google sign-in. Google cannot be made to ask for the password again, so a browser still signed in to Google passes with one press. It proves the Google session, no more.

## Each factor

- **Passkeys** (`passkeys.ts`, `passkey-challenge.ts`, `@simplewebauthn/server`). The relying party and origin come from `NEXT_PUBLIC_APP_URL`, never the request. **Passkeys belong to that domain:** moving Cybond to another one makes every passkey useless. The challenge stays in `passkey_challenges`; the browser holds only its row id in `__Host-cy_passkey`, for five minutes, and reading a challenge deletes it, so an answer is good once. A sign-in challenge names nobody: the passkey says who it is.
- **Authenticator app** (`totp.ts`, `authenticator.ts`). The secret is encrypted with `TOKEN_ENC_KEY`. Starting again within 15 minutes shows the same one, so an app that already scanned it still works. A new one waits in `pending_secret` until a code from it is typed, so a half-finished set-up never changes the one in use. `last_used_step` moves forward in the same statement that accepts a code, so no code is taken twice, by two requests at once either.
- **Recovery codes** (`recovery-code.ts`). Ten, 80 random bits each, stored as SHA-256 hashes and shown once. Adding a factor makes them only when none are left; making new ones replaces them all; removing the last factor deletes them. Using one deletes its row. Whether the person said they saved them is kept with them (`markRecoveryCodesSaved`, proved with one of the codes on screen); until then Settings asks for new ones.
- **Rotating `TOKEN_ENC_KEY` breaks every authenticator app** as it breaks calendar tokens. People get in with a passkey or a recovery code and set the app up again.

## Losing all of it: the reset

`src/server/mfa/reset.ts` holds what a reset is and each change to one, `reset-notices.ts` and `reset-emails.ts` who hears of it, `src/server/actions/mfa-reset.ts` the actions. Support never switches the second step off for anyone; this is the only way.

- **It starts only from a pending session**, so the sign-in itself has passed, on an account whose address is verified, and only while email is set up (`canReset`). Someone already in who is asked for a recent proof is not offered it.
- **Never from the mailbox alone.** A session that a code by email opened (`auth_sessions.by_email_code`) gets no further on an account that signs in with Google: `resetNeedsGoogle` is asked before a code is sent and before one is taken, so it can neither start a reset, finish one, nor pass the email check of `/login/setup` after one. It has to sign in with Google first, and the pages say so (`GoogleFirst` in `src/components/login/sign-in-again.tsx`). An account with no Google sign-in has nothing more to prove, so its own emailed code is enough.
- **Codes** (`email-code.ts`, table `email_codes`; what they share with codes that sign someone in is in `src/server/emailed-code.ts`): six digits, ten minutes, five tries, good once, and only in the session that asked and for the purpose it asked for (starting or finishing). Stored as an HMAC under a key from `AUTH_SECRET`, because every six-digit code can be tried against a plain hash.
- **No warning, no reset.** `prepareReset` writes the row down not started, the warning email is sent, and only when the provider has taken it does `startReset` begin the 72 hours. Otherwise the row is dropped. Signed-in devices see `ResetNotice` in the app layout and get a push.
- **Finishing** needs a new emailed code once the wait is over, and is possible for 7 days. After that the reset has lapsed. Nothing runs on a timer: the times are read when somebody comes back.
- **`finishReset` is one statement**, all or nothing: the code is spent, every passkey, app and recovery code goes, every session and notification subscription ends, every calendar connection and connected app goes, and `users.must_set_up_mfa` is set. Sign-ins, events, goals and history stay. The grants at Google are revoked afterwards, in the background, with the tokens the statement answered.
- **Nothing on its way in survives it.** The statement that adds a second step needs its session to still stand. Connecting a calendar, approving an app and turning on notifications each write first and then ask `stillSignedIn()` (`src/auth.ts`), and take back what they wrote when the answer is no. A new action that leaves something behind for later access does the same.
- **After it, only `/login/setup` opens.** `must_set_up_mfa` makes every session of that person pending until a passkey or a confirmed app exists, and the statement that adds one clears it. `openSession().mustSetUp` says so. The page first asks for a code emailed to the account address: the Google sign-in alone cannot say whose new second step it is. `proveSetUpEmail` spends the code and marks `auth_sessions.email_passed_at` in one statement, and that mark opens nothing but this page. `settingUpActor` and the statement that adds the step (`mayAddSql`) both want it, so with email off nobody gets past the page.

**Cancelling:**

- **The link in the warning** (`/login/cancel-reset#<token>`) cancels with nothing more. The token sits after the `#`, which no server is sent and analytics strips, and is posted by a button, so a mail scanner that opens the link cancels nothing. Only its hash is stored.
- **A signed-in device** can cancel if it passed its second step in the last 15 minutes, else it is sent to confirm first.
- **Passing the second step at sign-in cancels too:** whoever did has not lost it. It always works and counts for nothing below. A confirmation (`/login/verify` for someone already in) does not cancel.
- **Every cancel is emailed** to the account's address, and names the device.
- **Three presses of that button lock devices out**, so that a stolen signed-in device cannot stop its owner for ever. They are counted over the 10 days before a reset opens, which is the longest a reset can live (72 hours and 7 days), and the answer is fixed on the row when it opens (`device_cancel_allowed`). While it is false only the emailed link and a new sign-in cancel, and the notice and the push say so. The sign-in has to stay open: whoever holds the second step must never be left with a way out that someone in the mailbox can delete.

## Limits

`limits.ts` holds every key. Typed codes fail **closed** when the limiter is down: 30 tries per 15 minutes from an IP, then an allowance for the account: 5 for the app's codes, 300 for recovery codes. The two count apart, and a recovery code is 80 random bits, so its larger allowance costs nothing and a stranger with the Google sign-in cannot use it up to lock the owner out. Tries at an emailed code count for the session that asked for it, beside the five each code has, so nobody else can use them up; and sending one is limited too (`docs/agents/account-email.md`). Passkey requests fail open: a signature is not guessed.

A code that signs someone in (`docs/agents/auth-and-google.md`) goes through the same `codeLimit`: the IP's allowance, then 10 tries per 15 minutes for the code's own id.

## Screens

- `/login/verify` (`src/app/login/verify/page.tsx`, `src/components/login/verify-step.tsx`) serves both the second step of signing in and a confirmation. Someone with no second step is asked to sign in again: with Google, or with an emailed code when the account has no Google sign-in (`signsInByEmailOnly` in `src/server/auth/google-account.ts`, false while email is off), the address already filled in. `/login/setup` does the same for a session too old to add a step. While `resetNeedsGoogle` holds, "Sign in with Google to do this." and its button stand where the reset link would be. The engine ends the session it replaces, once the new one is open. "Not now" leads back, unmarked.
- `/login/reset`, `/login/cancel-reset` and `/login/setup` share `StepPage`. `EmailedCode` asks for the emailed code on the first and the last. `ResetStep` draws the whole page, because its heading changes once the reset is finished. The first and last redirect whoever they are not for. While `resetNeedsGoogle` holds, `/login/reset` goes to `/login/verify`, and `/login/setup` shows the Google button instead of the emailed code.
- Settings → Security (`src/app/(app)/settings/security/page.tsx`, `src/components/security/`). Every change but "Sign out everywhere" (a plain form) goes through `useSecurityChange`, which follows `confirm`, shows `error`, hands a redirect to Next (`linkGoogle` ends in one, and it reaches the browser as a rejection), and hands any other failed call to `noticeActionError`. Recovery codes stay on screen until "I saved them": Escape and a press outside are ignored and leaving the page asks first, because they cannot be shown again. Focus starts on "Copy codes", so a second Enter cannot close them. After a change, focus goes to the section's own button (`anchor`).
- `useLeaving` keeps buttons off from the press until the next page shows, and turns them on again when Back restores the page.
- "Sign out everywhere" ends this session too. A device that still has to pass the second step says so in the list. Device names come from `src/lib/device-label.ts` and are a browser and a system, never a full user agent or an address.

## Known and accepted

- **Adding or removing a factor signs nobody out.** Other devices are asked for a new second step the next time they are used; after a removal they stay in. The removal text says to sign out a lost device.
- **Passing does not change the session token.** A new token would sign out requests already on their way, and a pending session's cookie opens nothing until its own row passes.
- Passkeys cannot be renamed, and expired sessions stay in the table until their person signs in or out.

## The database

Migration 0067 adds the four tables and two nullable columns. All the writes that must not race are single statements or one `db.batch` in `statements.ts`; there are no transactions on `neon-http`. Rolling the code back is safe on the migrated database, but **the older code does not ask for a second step**, so an account that turned one on is guarded by its Google sign-in alone until the code is back.

Migration 0068 adds `email_codes`, `mfa_resets`, `users.must_set_up_mfa` and `auth_sessions.email_passed_at`. Older code ignores that flag, so someone who has just finished a reset gets in with the Google sign-in alone while the code is rolled back.

Migration 0069 adds `auth_sessions.by_email_code`. Older code ignores it, so while the code is rolled back a session an emailed code opened earlier can take part in a reset on an account that signs in with Google.

## Tests

- `tests/integration/mfa.pg.test.ts` against a real Postgres: one use for every code and challenge, two requests at once, other people's rows. Its passkeys are made in software (`tests/integration/support/software-passkey.ts`).
- `tests/e2e/signed-in/security.spec.ts`: the whole trip with Chromium's virtual authenticator, and axe on every screen in both themes.
- `tests/integration/mfa-reset.pg.test.ts` and `tests/e2e/signed-in/mfa-reset.spec.ts`: the same for the reset, with a fake email provider that can refuse.
- `tests/integration/sign-in-code.pg.test.ts`: which sessions a reset sends to Google first.
- Nothing opens for a session with a second step to pass: `tests/unit/api-auth-gate.test.ts` walks every API route, `page-auth-gate.test.ts` every page and `action-auth-gate.test.ts` every server action. A new page, route handler or action is covered without being listed; one that must be open, or that answers a signed-out caller with something empty, is named there with its reason.

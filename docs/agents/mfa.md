# The second step (passkeys, authenticator app, recovery codes)

Read the core in `AGENTS.md` first, then `docs/agents/auth-and-google.md` for the sign-in itself.

## The model (cybond-specs#63)

- **It is on while there is something to pass it with:** a passkey, or a confirmed authenticator app (`authenticator_apps.secret`). There is no flag to fall out of step. `hasSecondStepSql` in `src/server/mfa/state.ts` is the one definition; never write a second one.
- **A session records its own proof.** `auth_sessions.mfa_passed_at` is null until that session passes. A session of someone with a second step and no stamp is **pending**: signed in, and it opens nothing.
- **A passkey is two factors by itself.** Every ceremony requires user verification (face, finger or PIN), so signing in with one opens a session that has passed. Sign-in with Google then needs the app's code, a passkey or a recovery code.
- **`auth()` never returns a pending session.** It answers null, so a page, action or route that checks `auth()` is safe without knowing about this. The proxy refuses it too: 401 for an API path or an action, else a redirect to `/login/verify` with the page as `callbackUrl`. `openSession()` is the only way to see one, and `tests/unit/open-session.test.ts` lists every file that may call it. Adding a file there is a security decision.

## Changing the account takes a recent proof

- **Fifteen minutes** (`FRESH_MS`). `provenAt` is the second step's time, or the sign-in's for someone who has none. `src/server/mfa/actor.ts` holds both checks.
- **`securityActor(returnTo)`** guards adding or removing a passkey or the app, and making recovery codes. Signing a device out never asks: it only takes access away. It answers the session, `{ error }` or `{ confirm }`; the browser goes to `confirm`, a `/login/verify` address that leads back.
- **`mustConfirm()`** guards connecting a calendar (`connectWithScope` in `src/server/actions/google-calendar.ts`) and allowing an outside app (`decideAuthorization`). It never asks someone with no second step. A new kind of connection, or any new way into the account, must call it. Denying an app never asks, and the consent cookie is kept while the person confirms.
- **Coming back does not repeat the change:** the person presses the button again. Never carry an action through the address. `confirmPath` marks the way back with `confirmed=1`, and `ConfirmedNotice` (app layout and consent page) says so once and takes the mark off. The mark is only a message: nothing may trust it.
- **For someone with no second step the recent proof is a new Google sign-in.** Google cannot be made to ask for the password again, so a browser still signed in to Google passes with one press. It proves the Google session, no more.

## Each factor

- **Passkeys** (`passkeys.ts`, `passkey-challenge.ts`, `@simplewebauthn/server`). The relying party and origin come from `NEXT_PUBLIC_APP_URL`, never the request. **Passkeys belong to that domain:** moving Cybond to another one makes every passkey useless. The challenge stays in `passkey_challenges`; the browser holds only its row id in `__Host-cy_passkey`, for five minutes, and reading a challenge deletes it, so an answer is good once. A sign-in challenge names nobody: the passkey says who it is.
- **Authenticator app** (`totp.ts`, `authenticator.ts`). The secret is encrypted with `TOKEN_ENC_KEY`. Starting again within 15 minutes shows the same one, so an app that already scanned it still works. A new one waits in `pending_secret` until a code from it is typed, so a half-finished set-up never changes the one in use. `last_used_step` moves forward in the same statement that accepts a code, so no code is taken twice, by two requests at once either.
- **Recovery codes** (`recovery-code.ts`). Ten, 80 random bits each, stored as SHA-256 hashes and shown once. Adding a factor makes them only when none are left; making new ones replaces them all; removing the last factor deletes them. Using one deletes its row. Whether the person said they saved them is kept with them (`markRecoveryCodesSaved`, proved with one of the codes on screen); until then Settings asks for new ones.
- **Rotating `TOKEN_ENC_KEY` breaks every authenticator app** as it breaks calendar tokens. People get in with a passkey or a recovery code and set the app up again.

## Limits

`limits.ts` holds every key. Typed codes fail **closed** when the limiter is down: 30 tries per 15 minutes from an IP, then an allowance for the account: 5 for the app's codes, 300 for recovery codes. The two count apart, and a recovery code is 80 random bits, so its larger allowance costs nothing and a stranger with the Google sign-in cannot use it up to lock the owner out. Passkey requests fail open: a signature is not guessed.

## Screens

- `/login/verify` (`src/app/login/verify/page.tsx`, `src/components/login/verify-step.tsx`) serves both the second step of signing in and a confirmation. Someone with no second step is asked to sign in with Google again; the engine ends the session it replaces, once the new one is open. "Not now" leads back, unmarked.
- Settings → Security (`src/app/(app)/settings/security/page.tsx`, `src/components/security/`). Every change but "Sign out everywhere" (a plain form) goes through `useSecurityChange`, which follows `confirm`, shows `error`, and hands a failed call to `noticeActionError`. Recovery codes stay on screen until "I saved them": Escape and a press outside are ignored and leaving the page asks first, because they cannot be shown again. Focus starts on "Copy codes", so a second Enter cannot close them. After a change, focus goes to the section's own button (`anchor`).
- `useLeaving` keeps buttons off from the press until the next page shows, and turns them on again when Back restores the page.
- "Sign out everywhere" ends this session too. A device that still has to pass the second step says so in the list. Device names come from `src/lib/device-label.ts` and are a browser and a system, never a full user agent or an address.

## Known and accepted

- **Adding or removing a factor signs nobody out.** Other devices are asked for a new second step the next time they are used; after a removal they stay in. The removal text says to sign out a lost device.
- **Passing does not change the session token.** A new token would sign out requests already on their way, and a pending session's cookie opens nothing until its own row passes.
- Passkeys cannot be renamed, and expired sessions stay in the table until their person signs in or out.

## The database

Migration 0067 adds the four tables and two nullable columns. All the writes that must not race are single statements or one `db.batch` in `statements.ts`; there are no transactions on `neon-http`. Rolling the code back is safe on the migrated database, but **the older code does not ask for a second step**, so an account that turned one on is guarded by its Google sign-in alone until the code is back.

## Tests

- `tests/integration/mfa.pg.test.ts` against a real Postgres: one use for every code and challenge, two requests at once, other people's rows. Its passkeys are made in software (`tests/integration/support/software-passkey.ts`).
- `tests/e2e/signed-in/security.spec.ts`: the whole trip with Chromium's virtual authenticator, and axe on every screen in both themes.
- Nothing opens for a session with a second step to pass: `tests/unit/api-auth-gate.test.ts` walks every API route, `page-auth-gate.test.ts` every page and `action-auth-gate.test.ts` every server action. A new page, route handler or action is covered without being listed; one that must be open, or that answers a signed-out caller with something empty, is named there with its reason.

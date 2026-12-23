# Account email

Emails about the account itself: today the codes and warnings of a reset (`docs/agents/mfa.md`). The codes that sign someone in (`docs/agents/auth-and-google.md`) are sent by `src/server/actions/sign-in-email.ts`, which no page calls yet. Never marketing, never reminders.

## Sending

- **One way out: `sendEmail` in `src/server/email/send.ts`**, a plain server-only module. It is never `'use server'`: an endpoint that sends to a given address would be anyone's to use. Resend's REST API through `fetch`, with no SDK.
- **`true` means the provider took the email over**, not that it arrived. A server error, a 429 or no answer is tried once more; any other refusal is final. Whoever calls decides what a `false` stops: a reset does not start unless its warning was taken.
- **`idempotencyKey` is the same for every try at the same email**, so a retry after a lost answer sends one email. The provider remembers it for a day and answers 409 to another text under the same key, so build the key from the row the email is about (`reset-warning-<id>`).
- **Text only**, built by pure functions that return an `Email` (`src/server/mfa/reset-emails.ts`). Nothing a person typed goes in one except the name of a device, which comes from `device-label.ts`.
- **Neither the address nor the text is logged**, only the provider's status or the error's name.

## Set-up

- `RESEND_API_KEY` (a "Sending access" key, limited to the domain) and `EMAIL_FROM` (an address on a domain verified there). Both are optional: with either unset `emailIsOn()` is false, nothing is sent, and whatever cannot work without email is not offered.
- **An address counts only once `users.email_is_verified` says so.** Never send a code or a warning to one that does not, and never trust one. The one exception is a code to sign in with: it goes to whatever address was typed, says nothing about whether an account has it, and proves the address itself.

## Limits

`emailLimit(userId)` in `src/server/mfa/limits.ts` comes before every code sent: per IP, then per account, both failing **closed**. The provider takes only so many emails a day, and a flood of them is somebody's inbox.

`signInEmailLimit(email)` comes before a code to sign in with: the same allowance per IP, then five an hour per address, then 80 a day for everyone together. The day comes last, so a refused request takes nothing from it. The key for an address is a keyed hash of it in lower case, never the address. All three fail **closed**.

Warnings and notices are not limited there: each belongs to a reset, and one account has one of those at a time.

## Tests

- `src/server/email/send.test.ts` covers the request, the retry and each refusal.
- `src/server/mfa/limits.test.ts` covers both limits: their order, their keys, and that no address is in one.
- In the signed-in browser tests `tests/e2e/support/fake-resend.mjs` stands in for the provider (`E2E_RESEND_ROOT`, taken only as `http://127.0.0.1:<port>/` and never in production). `emailsTo` and `refuseEmails` in `tests/e2e/support/emails.ts` read what was sent to one address and make it refuse one subject to one address. Like the provider it answers 409 to a reused key with another text.
- No test sends a real email.

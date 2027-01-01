<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Project notes (Cybond)

- **Specs live elsewhere:** this repo's specs are the issues of the PRIVATE repo `Crawford-Young/cybond-specs`. PRs here reference that issue by number (`Refs Crawford-Young/cybond-specs#N`) and carry no strategy, pricing or market reasoning, because this repo is public.
- Workspace standards live in `~/code/CLAUDE.md` — pnpm only, TDD, 100% statements/functions/lines coverage (branches ≥97%), Conventional Commits, rebase-only git.

## Stack and commands

Next.js App Router (Server Components first), TypeScript strict, Tailwind with the owned `@crawfordyoung/ui` library, Drizzle on Neon (`neon-http`, no transactions), Auth.js v5 with database sessions, the AI SDK on Anthropic models for Cy, Vitest (happy-dom) and Playwright. pnpm only. Run everything through the Justfile: `just lint` (eslint + prettier check), `just typecheck`, `just test` (vitest with coverage thresholds), `just e2e` (Playwright), `just check` (all four), `just migrate` / `just migrate-apply` (dev or scratch DBs only; production migrations go through the `Run migrations` workflow).

## Security invariants (never miss these)

- `'use server'` files export only async functions, and identity comes only from `auth()` inside each one, never from a parameter.
- `getProfileWeekEvents` is the only cross-user query returning event rows or fields to a viewer (its `private` rows are excluded in SQL and other shapes are built field by field); the reminder sender reads across people too, but a title goes only to its owner's own devices; `getFriendGoalProgress` reads one owner-bound milestone done-bit that surfaces only as the status word. Full rule: `docs/agents/profiles-visibility-friends.md`.
- Series generation helpers live in plain modules (`src/server/generation.ts`, `src/server/guarded-generation.ts`) and must never become client-reachable. Full rule: `docs/agents/series-and-habits.md`.
- `src/server/core/*` takes the caller's `userId` as an argument: plain modules, never `'use server'`, never client-reachable, and no `'use server'` export takes a `userId`. Full rule: `docs/agents/mcp-core.md`.
- No model-written markup ever reaches the DOM (exercise diagrams): `docs/agents/sessions-and-check-ins.md`.
- OAuth tokens are encrypted at rest; secrets go in POST bodies, never URLs: `docs/agents/auth-and-google.md`.
- MCP access and refresh tokens and authorization codes are stored only as SHA-256 hashes, and `src/server/oauth/*` is plain server-only, never `'use server'`: `docs/agents/mcp-oauth.md`.
- This repo is public: no strategy, pricing or market reasoning in code, docs, commits or PRs.

## Topic index — read the file before touching its area

Each file holds the original bullets for its area, word for word. Read the one that matches before changing code there; read several when a change crosses areas.

- Before touching the calendar page, its Day / 3-day / Week / Month views, the first run (`src/components/first-run/`), `CalendarNavigator` (header, the library's `MiniMonth` date picker, shortcuts, `?view=&date=`, legacy `?week=`), `WeekCalendarView`/`ClientWeekCalendar`, fixed events (chip lock), `EventFormDialog`, wake/sleep windows, calendar prefs or TTL: read `docs/agents/calendar.md`.
- Before touching event series, generation, weekly fit, series CRUD, the Events page (`/events`, was `/habits`), detail blocks, or the `tracked`/`weeklyTarget`/`details`/`check_ins` model: read `docs/agents/series-and-habits.md`.
- Before touching `/sessions/[eventId]`, session plans, timers and audio, check-ins, exercise diagrams, or in-app session reminders (`SessionReminders`, the due read): read `docs/agents/sessions-and-check-ins.md`.
- Before touching Cy chat: popup, `ChatSurface`, tools and context, modes, model tiers, persisted history, `proposeEvent`, `proposeMeasureEntry` and its confirm card, the fab, `/chat` panels, prompt caching or token spend: read `docs/agents/chat.md`.
- Before touching sign-in, Google OAuth scopes, calendar connect/disconnect, the `connections` table (`src/server/connections/`, `src/lib/connections.ts`, `/api/connect/*`) or token encryption: read `docs/agents/auth-and-google.md`.
- Before touching `/u/[username]` (including the owner-only `?as=friend` preview), the `/me` profile card and its sharing controls, event visibility, detail sharing, usernames, friendships or `/friends`: read `docs/agents/profiles-visibility-friends.md`.
- Before touching goals (`/goals`, `/goals/new`, `/goals/[goalId]`, `/goals/[goalId]/edit`), measures and their entries, the goal status engine (`src/lib/goals/`), measure units (`src/lib/units.ts`, the mass and distance selects in Settings) or `src/server/goal-writes.ts`: read `docs/agents/goals.md`.
- Before touching My gear: the `user_gear` table, item names and their cleaning (`src/lib/gear.ts`), the add and remove actions, `getMyGear`, the "My gear" section on `/me` (`MyGear`), or any new reader of gear (it is owner-only, held by `tests/unit/gear-privacy.test.ts`): read `docs/agents/gear.md`.
- Before touching My templates: the `event_templates` table, `src/lib/event-templates.ts`, the save, create, update, rename and delete actions, `getMyTemplates`, the Templates page (`/templates`, `src/components/templates/`) and the Settings row linking to it, Browse templates (`/templates/browse`, `src/lib/official-templates.ts`, `/calendar?template=`), the "My templates" group in "Add from template", Save as template in the event dialog, or any new reader of templates (they are owner-only, held by `tests/unit/event-templates-privacy.test.ts`): read `docs/agents/event-templates.md`.
- Before touching Google Calendar import: the `google_import_calendars` and `google_event_links` tables, `src/lib/google-import.ts`, `src/lib/google-rrule.ts`, `src/server/services/impl/google-calendar-read.ts`, or any import sync, picker or reader of those tables: read `docs/agents/google-import.md`.
- Before touching Outlook calendar import: `src/server/outlook/` (the Microsoft sign-in client, the Graph read), `src/lib/outlook-*.ts`, `src/lib/windows-time-zones.ts`, `src/server/signed-ticket.ts` or the fake Microsoft: read `docs/agents/outlook-import.md`.
- Before touching the schema, a migration, drizzle-kit, instant columns or a one-off DB script: read `docs/agents/database-and-migrations.md`.
- Before touching writing tests, e2e (signed-in or not), or browser QA: read `docs/agents/testing-and-qa.md`.
- Before touching page layout and spacing, the sidebar, global search, view transitions, splash, NavProgress, the settings layout (sections, Rows, the one sticky Save), service worker registration, the install hint or the `@/lib/ui` client/server boundary (`*Variants()` in server components): read `docs/agents/app-shell-and-motion.md`.
- Before touching adding a route segment (error boundary), `src/proxy.ts`, the public pages, robots/sitemap, page metadata, ads, the CSP, the web app manifest and icons or `public/sw.js`: read `docs/agents/routes-and-public-pages.md`.
- Before touching token deals: the `promotions`/`promotion_grants` tables, signup grants and the sign-in heal, the redeem action and form, the deal note in the first run, or `scripts/db/promotions.mjs`: read `docs/agents/promotions.md`.
- Before touching Stripe redirects, error reporting, `/api/client-errors`, scheduled jobs (Vercel Cron, `/api/cron/*`, `src/server/cron`, `CRON_SECRET`), or hosting and the GCP move: read `docs/agents/hosting-and-errors.md`.
- Before touching `src/server/core` (the userId-parameter create/update/delete logic behind the events, series and "All in series" actions, and the day check-in and day rating writes), `src/server/session-user.ts`, or the MCP server: read `docs/agents/mcp-core.md`.
- Before touching the phone app's API (`/api/v1`): the contract and its JSON Schema (`src/lib/api-v1/`, `docs/api/`, `just api-schema`), `src/server/api-v1/`, `src/server/core/app-*.ts`, `src/lib/session-results.ts`, the app's sign-in, or any writer of `check_ins.updated_at`: read `docs/agents/api-v1.md`.
- Before touching the phone app (`phone/`, `just phone`, CI's `phone` job): read `docs/agents/phone.md`.
- Before touching the MCP OAuth authorization server (`src/server/oauth`: tokens and their hashes, codes and PKCE, the token, revoke and register endpoints, CIMD fetches and `resolveClient`, DCR, Cybond's own clients (the browser extension and the phone app), the OAuth limiters, discovery under `src/app/.well-known`, `src/app/api/oauth`, log redaction in `src/lib/log-redact.ts`), Settings → Connected apps (`connected-apps-section.tsx`, the `revokeConnection` action in `src/server/actions/oauth-connections.ts`) or the proxy matcher's OAuth exemptions: read `docs/agents/mcp-oauth.md`.
- Before touching site blocking: the `site_block_rules` table, `src/lib/site-blocking.ts`, `src/server/site-blocking`, `GET /api/site-blocking`, Settings → Site blocking, the browser extension (`extension/`, `just extension`), its OAuth client and `blocker:read` scope (`src/server/oauth/extension-client.ts`), or the extension's section on the privacy page: read `docs/agents/site-blocking.md`.
- Before touching the Cy eval harness (`evals/cy/` and `just cy-eval`: case format, request builder, model client, command line, spend ledger, cap, lock and block, circuit breaker, runner, grading, rubric), the owner-run chat export (`just cy-eval-export`, `chat-export.ts`: what it reads, the scrub rules, the manual pass) or the pure chat request modules it reuses (`tool-definitions.ts`, `request-parts.ts`, `context-format.ts`, `modes/advisor-core.ts`): read `docs/agents/cy-eval.md`.

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

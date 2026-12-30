# Site blocking (#841)

A person lists sites to block and, per site, the event titles that open it. Cybond's browser extension reads that list and the next 24 hours' open windows, and does the blocking on the device. The app never learns which sites anyone visits: the extension sends nothing but its access token.

## Rules

- **The table** is `site_block_rules` (migration 0068, `docs/agents/database-and-migrations.md`): one row per person and domain, with the titles in `unblock_titles`. A rule with no title is always blocked.
- **`src/server/site-blocking/store.ts` is its only reader and writer.** A plain server-only module: every function takes the caller's `userId` (from `auth()` in the settings page and the actions, from the verified token in the endpoint) and binds it in SQL. `tests/unit/site-blocking-privacy.test.ts` holds who may load it. Rules are owner-only: no profile, friend, search, Cy or MCP reader.
- **What a site may be** is decided once, by `siteDomainSchema` in `src/lib/site-blocking.ts` (pure, so the extension can share it). A typed host or a pasted http(s) URL becomes a bare host: lower case, punycode, no `www.` (kept where only `ac`, `co`, `com`, `edu`, `gov`, `net` or `org` plus a two-letter country would be left, as in `www.co.uk`; other shared endings, `me.uk` or `or.jp`, are not recognised and lose it), port, path or query. Refused: IP addresses in any spelling, single labels, names with underscores, a URL with a user name, and Cybond's own host, any name under it and any domain that holds it (subdomains are blocked too). A public suffix such as `co.uk` is accepted as typed, and blocks every site under it: telling them apart needs a suffix list this repo does not carry.
- **Limits:** 100 sites (`MAX_SITE_RULES`, in the insert itself), 20 titles per site, a title as long as an event's.
- **A stored row is checked on the way out too.** The table takes any lower-case text as a domain and any list as titles, so `listSiteRules` leaves out a row the settings could not have written (`storedSiteRule`): one such row never fails the page or the endpoint. Tighten the write rules and rows written before drop out of both, so migrate them first.
- **Titles match whole**, with case and the spaces around them aside: `titleKey` (trim, NFC, lower case). Compare titles with it and nothing else, in the extension too.
- **Actions** (`src/server/actions/site-blocking.ts`): `addSiteRule`, `saveSiteRuleChanges`, `removeSiteRule`. Identity from `auth()`, the shared rate limiter, strict Zod input, and an id that is not the caller's changes nothing. `saveSiteRuleChanges` takes only what was changed in the dialog (`changedSiteRule`: the site, titles added, titles taken off; a whole rule, as an older page sends, is refused) and answers the rule as stored, which the dialog and row then show. `changeSiteRule` merges the titles over those stored (`mergeRuleTitles`), holds the 20-title cap on the merged list (`SITE_RULE_FULL_ERROR`), and writes them only while the list it read still stands, else works them out again. After an edit with no clear answer the dialog keeps what was typed, shows `UnsureSave` and sends nothing more for that site until a reload; an add does the same in its open dialog. The dialog stays open while a save is out, so its answer always has a place to show. A removal with no clear answer says so in its row with Reload, and that row's Edit and Remove send nothing more until then; a clear refusal can be tried again. A failure before any write answers `NOTHING_SAVED` (code `unsaved`), which can be sent again; only a failed write (code `failed`) or a lost answer counts as no clear answer. An answer of "already on your list" reads the page again, so a site added by an unanswered add shows in the list.

## The settings section

`src/app/(app)/settings/site-blocking-section.tsx` (`#site-blocking`, between Google Calendar import and Connected apps) lists the rules; `site-rule-dialog.tsx` adds and edits one. It saves on its own and never joins the sticky Save. The dialog offers the person's series titles, and any other title can be typed; one typed but not yet added is saved with the rest. Targets are 44 px, which means raising the library footer's 40 px buttons.

## `GET /api/site-blocking`

`src/app/api/site-blocking/route.ts` delegates to `handleSiteBlocking` (`src/server/site-blocking/endpoint.ts`). The only input is the `Authorization` header.

```json
{
  "rules": [{ "domain": "example.com", "titles": ["Lunch"] }],
  "windows": [
    { "start": "2026-01-05T12:00:00.000Z", "end": "2026-01-05T13:00:00.000Z", "title": "Lunch" }
  ]
}
```

- **Nothing else can leave.** The body goes through the strict `blockedSitesSchema`: no id, no other event field, no title that is on no rule. The extension reads it with `readableBlockedSitesSchema`, made of the same fields, which leaves out any it does not know at every level: a field added here later does not stop an installed copy from reading the answer. When no rule lists a title, no event is read at all.
- **Windows** (`windows.ts`, pure) come from the caller's own events that meet the next 24 hours, at the events' real start and end, so one already running starts in the past and one may end after the 24 hours. Windows of one title that overlap or touch are merged; two titles stay apart, because they can open different sites.
- **Which events count.** All-day events open nothing. A completed event still opens its time. A deleted event has no row, so it is gone at the next read; there is no cancelled state.
- **Answers:**

| Case                                                                     | Answer                                |
| ------------------------------------------------------------------------ | ------------------------------------- |
| any query string                                                         | 400 `invalid_request`                 |
| no `Authorization`                                                       | 401 `Bearer`                          |
| malformed, unknown, expired or revoked token, or one of any other client | 401 `Bearer error="invalid_token"`    |
| over a limit                                                             | 429 with `Retry-After`                |
| lapsed plan                                                              | 403 `plan_inactive`                   |
| a fault                                                                  | 500 `server_error`, reported redacted |

- **Limits:** 30 reads a minute per person (`blockerReadLimit`, fails open). A failed bearer spends the caller IP's `/api/mcp` budget, and a bearer over its limit spends its own.
- Every answer is `no-store`. There are no CORS headers: an extension page with host permission needs none. `OPTIONS` is 405.

## Signing in: two separate worlds

The extension signs in through the MCP OAuth server (`docs/agents/mcp-oauth.md`) with `chrome.identity.launchWebAuthFlow`. **The client that asks decides what it can get** (its row in `src/server/oauth/first-party-clients.ts`; its id and redirect are in `extension-client.ts`):

|          | The extension                                   | Every other client                     |
| -------- | ----------------------------------------------- | -------------------------------------- |
| client   | `cybond-site-blocker`, known in code            | registered (DCR) or fetched (CIMD)     |
| scope    | exactly `blocker:read`, named in the request    | the calendar scopes, or their default  |
| resource | `BLOCKER_RESOURCE` (`/api/site-blocking`)       | `MCP_RESOURCE` (`/api/mcp`)            |
| redirect | `https://<extension id>.chromiumapp.org/cybond` | its own, never on the extension's host |

- The phone app is Cybond's third kind of client, with a world of its own (`docs/agents/api-v1.md`): its token opens nothing here, and the extension's opens nothing there.
- **No request names both.** To another client `blocker:read` is an unknown scope (`invalid_scope`); the extension asking for anything else, or for nothing, gets the same. A `resource` of the other world is `invalid_target`.
- **A token works in one place.** The endpoint's bearer check is `verifyClientToken` (`src/server/oauth/tokens.ts`), which takes a client, a resource and a scope and answers only a token with exactly those. `/api/mcp` looks up its own resource and refuses a scope that is not a calendar one. A refresh keeps its token's client, resource and scopes.
- **The client is answered from code**, never from its `oauth_clients` row, which only holds the foreign key. Its id is neither a `dcr_` id nor an https URL, so none can be registered as it. The redirect host is refused at registration and again at use.
- **The id is pinned.** `EXTENSION_PUBLIC_KEY` is the manifest's `key`, and `extensionIdOf` derives the id from it. Changing the key changes the id and the redirect. No private key is kept or needed: before the first store upload the store's own public key replaces this one (`extension/README.md`).
- **MCP discovery documents do not list `blocker:read`.** The extension is built with its endpoints and needs no discovery.
- The grant shows in Settings → Connected apps, and Disconnect ends it like any other.

## The extension

`extension/` holds it: Manifest V3, for Chrome and Edge from version 120, plain TypeScript with no framework. `extension/README.md` says how to build and load it.

| File                              | What it holds                                                                       |
| --------------------------------- | ----------------------------------------------------------------------------------- |
| `src/blocker.ts`                  | what it does: check, apply, pause, sign in, sign out                                |
| `src/server.ts`                   | the three requests to Cybond and the sign-in's PKCE request                         |
| `src/state.ts`                    | all that is stored, each part checked with Zod as it is read                        |
| `src/schedule.ts`, `src/rules.ts` | pure: what is open at a moment, and the browser rules for it                        |
| `src/background.ts`               | the service worker: which browser event leads to which act                          |
| `src/blocked.ts`, `options.ts`    | the two pages. They ask the worker and draw its snapshot; every sentence: `text.ts` |
| `build/`, `build.mjs`             | the build: esbuild, not minified, and a zip that is the same bytes every time       |

- **The worker keeps nothing in memory.** The browser stops it when idle. Every act reads the state from `chrome.storage.local` (trusted contexts only), does its work and writes it back (the numbers of the tabs it asked to move, no addresses, are in `chrome.storage.session`, which ends with the browser), under `navigator.locks`: one exchange with Cybond at a time, so a refresh token is never sent twice, and the new pair is stored before it is used.
- **When it asks Cybond:** every 5 minutes, at each edge, at install, at browser start, after a sign-in, when asked, and before it moves a tab on an answer that is outdated (below). An **edge** is the next moment a window starts or ends or a pause ends. It has its own alarm, and the rules move from what is stored before Cybond is asked; tabs already open wait for the answer. The five minute alarm is made again at a worker start when it is missing, or further off than one period, which a clock set back leaves behind. Chrome holds an alarm to at least half a minute from when it is set, so an event that ends sooner than that after a check closes a little late.
- **Site access decides the rule.** The only required host is Cybond's. A `redirect` rule does nothing at all without access to the site, so:
  - without access, a blocked site gets a `block` rule and shows the browser's own error page. A second rule blocks what its pages ask for, because a site with its own service worker can answer a page load that no rule sees. That rule goes by who asks, so it also holds for the site's frames in pages of sites that are not listed (an embedded player, say): the frame itself loads, since only main pages are matched by address, but what it then asks for fails;
  - with access (`optional_host_permissions`, asked for by a click on the options page, one site or all), it gets the redirect to `blocked.html`.
  - Access to a site that leaves the list, and all of it at sign out, is given back.
- **The most specific listed name decides.** With `example.com` and `docs.example.com` both listed, `docs.example.com` follows its own titles. Names are used exactly as the endpoint sends them.
- **Tabs already open** on a site that is blocked now: with access, they go to the blocked page at the end of a check (`check`), whether it brought a list or failed, going by what is stored then. So an event that was made longer, or a new one, keeps its tabs where they are, and being offline does not. Applying the rules alone (`apply`: an edge before its check, a worker start, a page of the extension opening) moves no tab.
  - When a tab's address changes to a blocked one, or access to a site is given, the tab moves without a new check if the last one is current: under 5 minutes old, with no edge since. Otherwise the check comes first (`guardTabs`). That covers a tab the browser brought back before the worker ran. One that is still loading when the rules meet it goes to the blocked page by the rule, on the stored list, and its address is not kept.
  - A page with unsaved input may have the browser ask "Leave site?". A tab is asked once: after "Cancel" it is left alone until its site has been open or its address changes.
  - Reading the tabs needs no permission: the browser gives their addresses only for sites the extension has access to. Without access the extension cannot tell what such a tab shows and cannot move it: the page stays on screen but can load nothing more, and its next navigation is blocked.
  - A pause begun while the stored list cannot be read (below) ends without moving the tabs opened during it: nothing says which sites are listed until a check brings a list, and that check moves them. Until then only their next navigation is blocked.
- **The blocked page** gets the listed name and nothing else: the address asked for is not passed on or kept. It opens a site only by its listed name, at `https://<name>/`. It is web accessible under a changing address (`use_dynamic_url`), which a redirect from another site needs.
- **Without a new list it stays blocked.** The last windows still open and close their sites; once they run out, everything listed is blocked. Whatever the reason (offline, 429, 5xx, a lapsed plan, a sign-in Cybond ended, Cybond's host access withheld), both pages say it, with when the list was last read, and offer **Pause for 15 minutes**: it opens every site, is stored, and ends on its own. The options page has it too, because a site without access never shows the blocked page. There is no pause while checks work.
- **A stored list that cannot be read** counts as no list, and the browser's own rules, which it keeps itself, stand until the next check brings one. Both pages say so and offer the pause at once, before any check. That pause is one `allow` rule above the others instead of a rebuild, so when it ends the same sites are blocked again.
- **Signed out by choice, or never signed in: nothing is blocked.** Sign out clears the state and the rules, then revokes the refresh token. A 401 tries one refresh; a refused refresh drops the tokens, keeps the list and offers "Sign in again". That also follows when a refresh's answer is lost on the way, since its token is spent.
- **Zod runs `jitless`** (`src/zod-jitless.ts`, the worker's first import), because the extension's policy allows no `eval`.

**Tests.** Unit tests sit beside the files and count in the coverage gate; `src/test-support/fake-chrome.ts` stands in for the browser and `fake-cybond.ts` for the server. `tests/e2e/signed-in/browser-extension.spec.ts` loads the built extension into a real Chromium with the real sign-in window (`tests/e2e/support/extension.ts`). All its traffic goes through a small proxy, which serves the `.example` sites and can cut Cybond off. The browser's permission prompt cannot be pressed from a test: the profile is marked as having granted the site before, so the click on "Allow access" is real and the prompt is not shown. CI's `extension` job builds the zip twice, compares the two and keeps it as the artifact `cybond-site-blocker`.

## What the privacy page promises

`/privacy#browser-extension` is written for a store listing to link to. It says the extension reads the blocked sites and open times, keeps its token, the last answer and a pause on the device, and, at most until the browser closes, the numbers of the tabs it asked to move, roughly how often it asks Cybond, what site access and the access to Cybond let the browser tell it, and that it sends nothing about the sites visited. Change the extension or this endpoint and that section together, with its date.

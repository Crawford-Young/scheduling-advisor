# Site blocking (#841)

A person lists sites to block and, per site, the event titles that open it. Cybond's browser extension reads that list and the next 24 hours' open windows, and does the blocking on the device. The app never learns which sites anyone visits: the extension sends nothing but its access token.

## Rules

- **The table** is `site_block_rules` (migration 0068, `docs/agents/database-and-migrations.md`): one row per person and domain, with the titles in `unblock_titles`. A rule with no title is always blocked.
- **`src/server/site-blocking/store.ts` is its only reader and writer.** A plain server-only module: every function takes the caller's `userId` (from `auth()` in the settings page and the actions, from the verified token in the endpoint) and binds it in SQL. `tests/unit/site-blocking-privacy.test.ts` holds who may load it. Rules are owner-only: no profile, friend, search, Cy or MCP reader.
- **What a site may be** is decided once, by `siteDomainSchema` in `src/lib/site-blocking.ts` (pure, so the extension can share it). A typed host or a pasted http(s) URL becomes a bare host: lower case, punycode, no `www.` (kept where only an ending such as `co.uk` would be left), port, path or query. Refused: IP addresses in any spelling, single labels, names with underscores, a URL with a user name, and Cybond's own host, any name under it and any domain that holds it (subdomains are blocked too). A public suffix such as `co.uk` is accepted as typed, and blocks every site under it: telling them apart needs a suffix list this repo does not carry.
- **Limits:** 100 sites (`MAX_SITE_RULES`, in the insert itself), 20 titles per site, a title as long as an event's.
- **A stored row is checked on the way out too.** The table takes any lower-case text as a domain and any list as titles, so `listSiteRules` leaves out a row the settings could not have written (`storedSiteRule`): one such row never fails the page or the endpoint. Tighten the write rules and rows written before drop out of both, so migrate them first.
- **Titles match whole**, with case and the spaces around them aside: `titleKey` (trim, NFC, lower case). Compare titles with it and nothing else, in the extension too.
- **Actions** (`src/server/actions/site-blocking.ts`): `addSiteRule`, `updateSiteRule`, `removeSiteRule`. Identity from `auth()`, the shared rate limiter, strict Zod input, and an id that is not the caller's changes nothing.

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

- **Nothing else can leave.** The body goes through the strict `blockedSitesSchema`: no id, no other event field, no title that is on no rule. When no rule lists a title, no event is read at all.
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
- **The id is pinned.** `EXTENSION_PUBLIC_KEY` is the manifest's `key`, and `extensionIdOf` derives the id from it. Changing the key changes the id and the redirect. The private key is needed only for a store upload and is never in this repo.
- **MCP discovery documents do not list `blocker:read`.** The extension is built with its endpoints and needs no discovery.
- The grant shows in Settings → Connected apps, and Disconnect ends it like any other.

## What the privacy page promises

`/privacy#browser-extension` is written for a store listing to link to. It says the extension reads the blocked sites and open times, keeps its token and the last answer on the device, checks every 5 minutes and at the edges of a window, and sends nothing about the sites visited. Change the extension or this endpoint and that section together, with its date.

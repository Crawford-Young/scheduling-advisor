# The MCP OAuth authorization server (`src/server/oauth`)

Cybond is its own OAuth 2.1 authorization server for the hosted MCP route (cybond-specs#37). Machine clients discover it, register (CIMD first, DCR kept), send the user to `/oauth/authorize`, and trade the code for a `cyb_at_` access token and a `cyb_rt_` refresh token at `/api/oauth/token`. The origin is `SITE_URL` (`config.ts`), hardcoded, never read from env.

## Invariants

- **Secrets are stored only as SHA-256 hashes.** `hashSecret` (`crypto.ts`) is the only stored or looked-up form of an access token, refresh token or authorization code. Only `tokens.ts` mints, hashes or compares a secret; `store.ts` receives hashes and never sees plaintext. PKCE is S256 only and compared with `timingSafeEqual`.
- **One statement per step, no transactions** (neon-http). Redeeming a code and rotating a refresh token are each ONE conditional `UPDATE … RETURNING` (or one statement of data-modifying CTEs), so two concurrent redeems give exactly one winner. Ids are chosen in code before the statement. A failure after the spend leaves a spent code or refresh token: the client re-authorizes, which is the safe failure. Code replay and refresh reuse revoke the whole token family. Don't split a store function into a read then a write.
- **Limiter posture is fixed per seam, in `limits.ts` only.** Minting (token endpoint, per IP then per client), DCR (per IP) and CIMD fetches (per host) fail CLOSED on a limiter outage. Revocation and the MCP client, token and read limits fail OPEN; the MCP write limit fails CLOSED. Don't add a limiter call that sets its own posture somewhere else.
- **CIMD SSRF guard** (`cimd.ts`, `cimd-transport.ts`): the client id is an https URL on port 443 in canonical form, with a path and a host name (no IP literal, no userinfo, no fragment). Every resolved address is checked against the split IPv4/IPv6 block lists, and the request goes to the pinned, checked address. No redirects, 3 s, 16 KiB, `application/json`, and the document's `client_id` must equal the URL exactly. Metadata is cached 5 min to 24 h; errors are not cached. `resolveClient` (`clients.ts`) never answers a stale CIMD row after a refused or limited refetch. Tests inject the resolver and transport, so no test makes a network call.
- **No secret in a URL.** The token and revoke endpoints take form bodies only and refuse any query string (`readForm`); register takes JSON and carries no secret. All three cap the body at 8 KiB and answer `Cache-Control: no-store`. Bearer tokens travel in the `Authorization` header only.
- **Plain server-only modules.** Nothing in `src/server/oauth` is `'use server'` (each export would become a client-callable endpoint, and `revokeConnection` takes a `userId`), and no client module reaches it through value imports. `tests/unit/server-core-boundary.test.ts` (`src/server/oauth boundary`) enforces both for every file in the folder. The route files under `src/app` are thin and only delegate.
- **Log redaction.** `src/lib/log-redact.ts` gives pino its `redact` paths (tokens, verifiers, `authorization` headers, and `code` where request parameters are logged). It is a net, not permission: log ids and outcome names only, never a token, code, verifier or request body.
- **Redirects** go only to a registered URI matched exactly as a string (`redirect-uri.ts`). An unknown client or a non-matching `redirect_uri` gets an error page, never a redirect.
- **CORS and methods.** Discovery documents are GET with `Access-Control-Allow-Origin: *` and `max-age=3600`. The token, revoke and register endpoints send no CORS headers. Every route exports `OPTIONS` answering 405 (`methodNotAllowed`), because Next otherwise auto-answers it with 204.
- **Proxy.** `src/proxy.ts` lets `/api/mcp` and `/api/oauth/*` through (machine clients need an OAuth answer, not a `/login` redirect); `/.well-known/*` and `/oauth/authorize` are outside the matcher. `tests/unit/proxy.test.ts` pins these paths.

## The /api/mcp route (`src/server/mcp/endpoint.ts`)

`handleMcp` refuses in a fixed order; each step answers before the next runs:

1. **Origin** present → 403 (the allowlist is empty: MCP clients are not browsers).
2. **Declared size**: `Content-Length` over 64 KiB → 413.
3. **Query token**: `?access_token=` → 400 (bearer goes in the header only).
4. **Bearer**: no `Authorization` → 401 with only `resource_metadata`; a bad, revoked or wrong-resource token → the SDK's 401 `invalid_token` challenge.
5. **Limits**: per client, then per token, then per user (read); each fails OPEN; 429 `Retry-After: 60`.
6. **Body**: actual size over 64 KiB → 413; not JSON → 400; a JSON-RPC batch → 400 (a batch would pass the per-request limit and the one-call write hooks as one call).
7. **Serve**: claims come from the verified token row only (a time zone that is not a named zone becomes `UTC`); one stateless SDK server per request, `createMcpServer` makes the actor.

**Writes** (the `writeHooks` pair): `beforeWrite` runs the per-user write limit (fails CLOSED), then `reserveAuditRow` opens the audit row with outcome `error`; a refusal or a throw from either means the write does not run. `afterWrite` calls `finishAuditRow` with the outcome and target.

**`last_used_at`** is stamped by `touchGrant` in `after()` once a token verifies, so it never delays or fails the request (errors go to `reportError`); the UPDATE moves it at most every 5 minutes and never on a revoked grant.

**Sweep**: the Trigger.dev task `oauth-sweep` (`src/trigger/oauth-sweep.ts`, daily 03:30 UTC) runs `sweep()` and logs the counts, including audit rows past 90 days.

## File map

| File                                                                                                                          | What it holds                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `config.ts`                                                                                                                   | `ISSUER`, `MCP_RESOURCE`, the three scopes, scope parsing                                        |
| `crypto.ts`                                                                                                                   | minting (`cyb_at_`, `cyb_rt_`, `dcr_`, codes), `hashSecret`, PKCE checks                         |
| `store.ts`                                                                                                                    | every SQL statement, one statement each; integration: `tests/integration/oauth-store.pg.test.ts` |
| `tokens.ts`                                                                                                                   | the token service: issue code, exchange, refresh, revoke, verify access token                    |
| `clients.ts`                                                                                                                  | `resolveClient`: stored DCR or fresh CIMD row, else limited fetch and upsert                     |
| `cimd.ts`, `cimd-transport.ts`                                                                                                | CIMD id check, SSRF guard, document fetch and parsing                                            |
| `client-metadata.ts`, `redirect-uri.ts`                                                                                       | client name cleaning, redirect-URI rules                                                         |
| `http.ts`                                                                                                                     | form reading, body cap, query refusal, RFC 6749 errors, `methodNotAllowed`                       |
| `token-endpoint.ts`, `revoke-endpoint.ts`, `register-endpoint.ts`                                                             | the endpoint handlers                                                                            |
| `metadata.ts`                                                                                                                 | RFC 8414 and RFC 9728 documents, `metadataResponse`                                              |
| `limits.ts`                                                                                                                   | the rate-limit seams and their outage posture (limiters in `src/lib/redis.ts`)                   |
| `src/app/.well-known/oauth-protected-resource{,/api/mcp}/route.ts`, `src/app/.well-known/oauth-authorization-server/route.ts` | discovery routes                                                                                 |
| `src/app/api/oauth/{token,revoke,register}/route.ts`                                                                          | endpoint routes; tests in `tests/unit/app/`                                                      |
| `src/server/mcp/endpoint.ts`                                                                                                  | `handleMcp`: the /api/mcp refusal order, limits, write hooks, `touchGrant`                       |
| `src/app/api/mcp/route.ts`                                                                                                    | POST delegates to `handleMcp`; OPTIONS 405; GET and DELETE not exported (405)                    |
| `src/trigger/oauth-sweep.ts`                                                                                                  | the daily `oauth-sweep` task calling `sweep()`                                                   |

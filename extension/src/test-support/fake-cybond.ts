import type { BlockedSites } from '@/lib/site-blocking'

// Cybond as the extension meets it: the three endpoints, with the token rules
// that matter to a client. A refresh spends its token, and a spent token shown
// again ends the whole sign-in (docs/agents/mcp-oauth.md).

export interface Seen {
  readonly path: string
  readonly init: RequestInit
  readonly form: URLSearchParams
}

type Override = () => Response | Promise<Response>

const TOKEN_LIFE_SECONDS = 1800

export class FakeCybond {
  readonly seen: Seen[] = []
  list: BlockedSites = { rules: [], windows: [] }
  planActive = true
  /** Whether the sign-in still stands. */
  live = true
  /** Answers instead of the endpoint at that path, until removed. */
  readonly overrides = new Map<string, Override>()
  private generation = 1

  get accessToken(): string {
    return `access-${this.generation}`
  }
  get refreshToken(): string {
    return `refresh-${this.generation}`
  }
  /** Ends the access token alone, as its half hour does. */
  expired = false

  count(path: string): number {
    return this.seen.filter((request) => request.path === path).length
  }

  readonly fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input))
    const path = `${url.pathname}${url.search}`
    const form = new URLSearchParams(String(init.body ?? ''))
    this.seen.push({ path, init, form })
    const override = this.overrides.get(path)
    if (override) return override()
    if (path === '/api/oauth/token') return this.token(form)
    if (path === '/api/oauth/revoke') {
      this.live = false
      return new Response(null, { status: 200 })
    }
    return this.sites(new Headers(init.headers).get('authorization'))
  }

  private token(form: URLSearchParams): Response {
    const refused = (description: string) =>
      Response.json({ error: 'invalid_grant', error_description: description }, { status: 400 })
    if (!this.planActive) return refused('Cybond plan not active')
    if (form.get('grant_type') === 'refresh_token') {
      if (form.get('refresh_token') !== this.refreshToken) this.live = false
      if (!this.live) return refused('Unknown or expired refresh token')
    }
    this.generation += 1
    this.expired = false
    this.live = true
    return Response.json({
      access_token: this.accessToken,
      token_type: 'Bearer',
      expires_in: TOKEN_LIFE_SECONDS,
      refresh_token: this.refreshToken,
      scope: 'blocker:read',
    })
  }

  private sites(authorization: string | null): Response {
    if (!this.live || this.expired || authorization !== `Bearer ${this.accessToken}`) {
      return Response.json({ error: 'invalid_token' }, { status: 401 })
    }
    if (!this.planActive) return Response.json({ error: 'plan_inactive' }, { status: 403 })
    return Response.json(this.list)
  }
}

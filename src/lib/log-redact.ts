// What pino censors before a line is written (docs/agents/mcp-oauth.md): the
// authorization server's secrets (tokens, codes, PKCE verifiers) and bearer
// headers. Callers already log ids, never secrets; this is the net under
// them. `code` is censored only where a request's parameters sit, never at
// the top level or as `*.code`, so an error's errno or SQLSTATE (`code`,
// `err.code`) stays readable (#347).

export const REDACTED = '[redacted]'

/** Fields that hold a secret wherever an object carries them one level down. */
const SECRET_FIELDS: readonly string[] = [
  'access_token',
  'refresh_token',
  'code_verifier',
  'token',
  'accessToken',
  'refreshToken',
  'codeVerifier',
  'authorization',
  'Authorization',
]

/** Where a request's own parameters are logged: here `code` is the authorization code. */
const PARAMETER_HOLDERS: readonly string[] = ['body', 'params', 'form', 'query']
const PARAMETER_SECRETS: readonly string[] = [...SECRET_FIELDS, 'code']

const HEADER_HOLDERS: readonly string[] = ['headers', 'req.headers', 'request.headers']

export const LOG_REDACT_PATHS: readonly string[] = Object.freeze([
  ...SECRET_FIELDS,
  ...SECRET_FIELDS.map((field) => `*.${field}`),
  ...PARAMETER_HOLDERS.flatMap((holder) => PARAMETER_SECRETS.map((key) => `${holder}.${key}`)),
  ...HEADER_HOLDERS.flatMap((holder) => [`${holder}.authorization`, `${holder}.Authorization`]),
])

/** The app logger's `redact` option (`src/lib/logger.ts`). */
export const LOG_REDACT = Object.freeze({
  paths: [...LOG_REDACT_PATHS],
  censor: REDACTED,
})

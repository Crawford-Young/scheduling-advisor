// Local stand-in for Resend's `POST /emails`, so nothing in e2e sends a real
// email. It keeps what it took, and a spec can make it refuse. Plain HTTP on
// loopback; started by playwright.config.ts, which passes the port (no default
// here: e2e-config.ts owns it). support/emails.ts is its client.
import { randomUUID } from 'node:crypto'
import http from 'node:http'

const PORT = Number(process.env.E2E_FAKE_RESEND_PORT)
if (!Number.isInteger(PORT) || PORT <= 0) {
  process.stderr.write('fake-resend: E2E_FAKE_RESEND_PORT must be set to a port number\n')
  process.exit(1)
}

// GET `?to=<address>`: the emails taken for it, oldest first.
const SENT_PATH = '/__e2e/sent'
// POST `{ to, subject }`: refuse that email from now on; a null subject accepts all again.
const REFUSE_PATH = '/__e2e/refuse'

/** @type {Map<string, { body: string, email: object }>} By idempotency key, in the order sent. */
const taken = new Map()
/** @type {Map<string, string>} The subject refused, by address. */
const refused = new Map()

function answer(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function send(req, res, body) {
  const key = req.headers['idempotency-key']
  if (!/^Bearer \S+$/.test(req.headers.authorization ?? '') || !key) {
    return answer(res, 401, { name: 'missing_api_key' })
  }
  const { from, to, subject, text } = JSON.parse(body)
  if (!from || !Array.isArray(to) || !subject || !text) {
    return answer(res, 422, { name: 'validation_error' })
  }
  if (refused.get(to[0]) === subject) return answer(res, 403, { name: 'refused_for_a_test' })
  const before = taken.get(key)
  // As the real one: the same email again is sent once, another under its key is refused.
  if (before && before.body !== body)
    return answer(res, 409, { name: 'invalid_idempotent_request' })
  if (!before) taken.set(key, { body, email: { to: to[0], subject, text } })
  return answer(res, 200, { id: randomUUID() })
}

http
  .createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`)
      try {
        if (url.pathname === '/') return answer(res, 200, { ok: true })
        if (url.pathname === SENT_PATH) {
          const to = url.searchParams.get('to')
          const emails = [...taken.values()].map(({ email }) => email)
          return answer(
            res,
            200,
            emails.filter((email) => email.to === to),
          )
        }
        if (url.pathname === REFUSE_PATH) {
          const { to, subject } = JSON.parse(body)
          if (subject === null) refused.delete(to)
          else refused.set(to, subject)
          return answer(res, 200, { ok: true })
        }
        if (url.pathname === '/emails' && req.method === 'POST') return send(req, res, body)
        return answer(res, 404, { name: 'not_found' })
      } catch {
        return answer(res, 400, { name: 'invalid_json' })
      }
    })
  })
  .listen(PORT, '127.0.0.1', () => {
    process.stdout.write(`fake-resend listening on http://127.0.0.1:${PORT}\n`)
  })

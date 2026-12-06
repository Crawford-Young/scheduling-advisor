// Local stand-in for the Upstash Redis REST API, so rate-limited server actions
// work in signed-in e2e. Every rate-limit script call is allowed (bar the marker below); other
// commands get benign replies. Plain HTTP on loopback; started by
// playwright.config.ts, which passes the port (no default here: e2e-config.ts
// owns it).
import http from 'node:http'

const PORT = Number(process.env.E2E_FAKE_UPSTASH_PORT)
if (!Number.isInteger(PORT) || PORT <= 0) {
  process.stderr.write('fake-upstash: E2E_FAKE_UPSTASH_PORT must be set to a port number\n')
  process.exit(1)
}
// ANY command whose JSON contains this marker (a rate-limit key, say) fails with
// a 500, so a spec can make the limiter "unreachable" for one user (ids carry
// it) and no one else.
const UNREACHABLE_MARKER = 'e2e-limiter-down'
// @upstash/ratelimit's sliding-window script returns [remaining, limit].
const ALLOWED = [19, 20]
const EMPTY_LIST_COMMANDS = new Set([
  'smembers',
  'zrange',
  'hgetall',
  'keys',
  'scan',
  'mget',
  'hmget',
  'lrange',
])
const COUNT_COMMANDS = new Set([
  'hset',
  'expire',
  'pexpire',
  'del',
  'sadd',
  'zadd',
  'zincrby',
  'hincrby',
  'incr',
  'incrby',
  'exists',
])

function reply(command) {
  const name = String(command[0] ?? '').toLowerCase()
  if (['eval', 'evalsha', 'eval_ro', 'evalsha_ro'].includes(name)) return ALLOWED
  if (name === 'script') return 'fake-sha'
  if (name === 'get' || name === 'hget') return null
  if (EMPTY_LIST_COMMANDS.has(name)) return []
  if (COUNT_COMMANDS.has(name)) return 1
  return 'OK'
}

function encode(value, base64) {
  if (typeof value === 'string' && base64) return Buffer.from(value).toString('base64')
  if (Array.isArray(value)) return value.map((item) => encode(item, base64))
  return value
}

http
  .createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += chunk))
    req.on('end', () => {
      const base64 = req.headers['upstash-encoding'] === 'base64'
      const path = (req.url ?? '/').split('?')[0]
      let command = []
      try {
        command = body ? JSON.parse(body) : path.split('/').filter(Boolean)
      } catch {
        // Unparseable body: answer as an unknown command.
      }
      if (JSON.stringify(command).includes(UNREACHABLE_MARKER)) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'fake-upstash: unreachable' }))
        return
      }
      const batch = path.startsWith('/pipeline') || path.startsWith('/multi-exec')
      const out = batch
        ? (Array.isArray(command) ? command : []).map((c) => ({ result: encode(reply(c), base64) }))
        : { result: encode(reply(command), base64) }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(out))
    })
  })
  .listen(PORT, '127.0.0.1', () => {
    process.stdout.write(`fake-upstash listening on http://127.0.0.1:${PORT}\n`)
  })

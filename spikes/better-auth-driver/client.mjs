// A browser stand-in: sends real Requests to `auth.handler` and keeps the
// cookies it is given, so each flow runs through Better Auth's HTTP routes.
import { BASE_URL } from './auth.mjs'

const AUTH_PATH = '/api/auth'

export class Browser {
  constructor(auth) {
    this.auth = auth
    this.cookies = new Map()
  }

  remember(response) {
    for (const header of response.headers.getSetCookie()) {
      const [pair, ...attributes] = header.split(';')
      const at = pair.indexOf('=')
      const name = pair.slice(0, at).trim()
      const value = pair.slice(at + 1).trim()
      const expired = attributes.some((a) => /^\s*max-age=0\s*$/i.test(a))
      if (expired || value === '') this.cookies.delete(name)
      else this.cookies.set(name, value)
    }
  }

  async request(method, path, body) {
    const url = path.startsWith('http') ? path : `${BASE_URL}${AUTH_PATH}${path}`
    const headers = { origin: BASE_URL }
    if (this.cookies.size > 0) {
      headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ')
    }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const response = await this.auth.handler(
      new Request(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
      }),
    )
    this.remember(response)
    const text = await response.text()
    let json = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    return { status: response.status, json, location: response.headers.get('location') }
  }

  get(path) {
    return this.request('GET', path)
  }

  post(path, body = {}) {
    return this.request('POST', path, body)
  }
}

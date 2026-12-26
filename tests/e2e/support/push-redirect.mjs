// Loaded into the signed-in e2e dev server via NODE_OPTIONS=--import
// (playwright.config.ts). Sends every https request for a browser push service
// to the local fake a spec listens with (push-device.ts), so no e2e run reaches
// one. The app is unchanged: its own endpoint allow-list still decides which
// endpoints get this far, and web-push still encrypts and signs. web-push calls
// `https.request` on the module's default export at request time, as the Stripe
// SDK does (stripe-redirect.mjs). Other hosts pass untouched.
import http from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'

const PUSH_HOST =
  /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|.+\.push\.apple\.com|.+\.notify\.windows\.com)$/i
// As in e2e-config.ts, for a server started without the config's environment.
const DEFAULT_FAKE_PUSH_PORT = 4604
const port = Number(process.env.E2E_FAKE_PUSH_PORT || DEFAULT_FAKE_PUSH_PORT)

const realRequest = https.request
https.request = (...args) => {
  const options = args[0]
  if (typeof options !== 'object' || !PUSH_HOST.test(options.hostname ?? '')) {
    return realRequest(...args)
  }
  const { method, headers, path, timeout } = options
  const callback = args.find((arg) => typeof arg === 'function')
  return http.request({ host: '127.0.0.1', port, path, method, headers, timeout }, callback)
}
syncBuiltinESMExports()

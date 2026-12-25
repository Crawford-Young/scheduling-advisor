// Loaded into the e2e dev server via NODE_OPTIONS=--import (playwright.config.ts,
// both modes). Sends every https request for api.stripe.com to the local fake
// (fake-stripe.mjs) named by E2E_FAKE_STRIPE_ROOT, and refuses every other
// Stripe host. With no fake named, or one that is not on loopback, it refuses
// api.stripe.com too, so no e2e run reaches Stripe. Other hosts pass untouched.
// The SDK calls `https.request` on the module's default export at request time,
// so patching it here needs no app code change.
import http from 'node:http'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'

const API_HOST = 'api.stripe.com'
const STRIPE_HOST = /(^|\.)stripe\.com\.?(:\d+)?$/i
const LOOPBACK_ROOT = /^http:\/\/127\.0\.0\.1:\d+\/$/

const root = process.env.E2E_FAKE_STRIPE_ROOT ?? ''
const target = LOOPBACK_ROOT.test(root) ? new URL(root) : null

/** The fake for a request to `host`: null for a host that is not Stripe's. */
function fakeFor(host) {
  if (!STRIPE_HOST.test(host)) return null
  if (target && host.toLowerCase() === API_HOST) return target
  throw new Error(`${host} is blocked in e2e`)
}

const realRequest = https.request
https.request = (...args) => {
  const first = args[0]
  const url = typeof first === 'string' || first instanceof URL ? new URL(first) : null
  const options = (url ? args[1] : first) ?? {}
  const given = typeof options === 'object' ? options : {}
  const host = given.hostname ?? given.host ?? url?.hostname ?? ''
  const fake = fakeFor(host)
  if (!fake) return realRequest(...args)
  const { method, headers, signal, timeout } = given
  const path = given.path ?? (url ? url.pathname + url.search : '/')
  const callback = args.find((arg) => typeof arg === 'function')
  return http.request(
    { host: fake.hostname, port: fake.port, path, method, headers, signal, timeout },
    callback,
  )
}
https.get = (...args) => {
  const request = https.request(...args)
  request.end()
  return request
}
syncBuiltinESMExports()

const realFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)
  const fake = fakeFor(url.hostname)
  if (!fake) return realFetch(input, init)
  const local = new URL(url.pathname + url.search, fake)
  return realFetch(input instanceof Request ? new Request(local, input) : local, init)
}

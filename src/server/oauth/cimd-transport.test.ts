// @vitest-environment node
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The production resolver and transport behind the CIMD fetch. node:https and
// node:dns are fakes here: these pin what the transport ASKS for (a pinned
// address, SNI and certificate checks against the host, no agent reuse, no
// redirect following) and how it reads the answer.

const https = vi.hoisted(() => ({ request: vi.fn() }))
const dns = vi.hoisted(() => ({ lookup: vi.fn() }))
vi.mock('node:https', () => https)
vi.mock('node:dns/promises', () => dns)

import type { LookupAddress, LookupOptions } from 'node:dns'
import { httpsTransport, lookupAddresses } from './cimd-transport'

type LookupCallback = (
  error: Error | null,
  address: string | LookupAddress[],
  family?: number,
) => void

interface Options {
  readonly hostname: string
  readonly servername: string
  readonly port: number
  readonly path: string
  readonly method: string
  readonly agent: boolean
  readonly signal: AbortSignal
  readonly headers: Record<string, string>
  readonly lookup: (host: string, options: LookupOptions, callback: LookupCallback) => void
}

const URL_ = new URL('https://client.example/oauth/meta.json?v=1')
const ADDRESS = '93.184.215.14'

interface Fake {
  readonly options: () => Options
  readonly req: EventEmitter & { end: () => void }
}

/** A request that answers with `status`, `headers` and the body `chunks` once ended. */
function answer(status: number, headers: Record<string, string>, chunks: readonly string[]): Fake {
  const req = Object.assign(new EventEmitter(), { end: vi.fn() })
  let captured: Options | undefined
  https.request.mockImplementationOnce((options: Options, onResponse: (res: unknown) => void) => {
    captured = options
    req.end.mockImplementation(() => {
      const res = Object.assign(new PassThrough(), { statusCode: status, headers })
      onResponse(res)
      for (const chunk of chunks) res.write(chunk)
      res.end()
    })
    return req
  })
  return { options: () => captured as Options, req }
}

function send(maxBytes = 64): ReturnType<typeof httpsTransport> {
  return httpsTransport({
    url: URL_,
    address: ADDRESS,
    maxBytes,
    signal: new AbortController().signal,
  })
}

beforeEach(() => vi.clearAllMocks())

describe('lookupAddresses', () => {
  it('answers every address the host resolves to, in resolver order', async () => {
    dns.lookup.mockResolvedValueOnce([
      { address: '2606:4700::1', family: 6 },
      { address: ADDRESS, family: 4 },
    ])
    expect(await lookupAddresses('client.example')).toEqual(['2606:4700::1', ADDRESS])
    expect(dns.lookup).toHaveBeenCalledWith('client.example', { all: true, verbatim: true })
  })
})

describe('httpsTransport', () => {
  it('GETs the path over https:443 with SNI for the host and no shared agent', async () => {
    const fake = answer(
      200,
      { 'content-type': 'application/json', 'cache-control': 'max-age=60' },
      ['{"a":', '1}'],
    )
    expect(await send()).toEqual({
      status: 200,
      contentType: 'application/json',
      cacheControl: 'max-age=60',
      body: '{"a":1}',
    })
    expect(fake.options()).toMatchObject({
      hostname: 'client.example',
      servername: 'client.example',
      port: 443,
      path: '/oauth/meta.json?v=1',
      method: 'GET',
      agent: false,
      headers: { Accept: 'application/json' },
    })
    expect(fake.options().signal).toBeInstanceOf(AbortSignal)
  })

  it('pins the connection to the vetted address, whatever form the lookup asks in', async () => {
    const fake = answer(200, {}, [])
    await send()
    const single = vi.fn()
    fake.options().lookup('client.example', {}, single)
    expect(single).toHaveBeenCalledWith(null, ADDRESS, 4)
    const all = vi.fn()
    fake.options().lookup('client.example', { all: true }, all)
    expect(all).toHaveBeenCalledWith(null, [{ address: ADDRESS, family: 4 }])
  })

  it('answers a redirect as it is, never following it', async () => {
    answer(302, { location: 'http://169.254.169.254/' }, [])
    expect(await send()).toEqual({ status: 302, contentType: null, cacheControl: null, body: '' })
    expect(https.request).toHaveBeenCalledOnce()
  })

  it('answers a null body once it grows past the cap', async () => {
    answer(200, { 'content-type': 'application/json' }, ['x'.repeat(40), 'y'.repeat(40)])
    expect(await send(64)).toMatchObject({ status: 200, body: null })
  })

  it('rejects on a request error (TLS, connection, abort)', async () => {
    const req = Object.assign(new EventEmitter(), { end: vi.fn() })
    https.request.mockImplementationOnce(() => {
      req.end.mockImplementation(() => req.emit('error', new Error('certificate has expired')))
      return req
    })
    await expect(send()).rejects.toThrow('certificate has expired')
  })

  it('rejects on a response stream error', async () => {
    https.request.mockImplementationOnce((_: unknown, onResponse: (res: unknown) => void) => {
      const req = Object.assign(new EventEmitter(), {
        end: () => {
          const res = Object.assign(new PassThrough(), { statusCode: 200, headers: {} })
          onResponse(res)
          res.destroy(new Error('socket hang up'))
        },
      })
      return req
    })
    await expect(send()).rejects.toThrow('socket hang up')
  })
})

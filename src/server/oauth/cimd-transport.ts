import type { LookupAddress, LookupOptions } from 'node:dns'
import { lookup } from 'node:dns/promises'
import type { IncomingHttpHeaders } from 'node:http'
import { request } from 'node:https'
import { isIP } from 'node:net'
import type { CimdDeps, CimdRequest, CimdResponse } from './cimd'

// The production resolver and transport behind the CIMD fetch (cimd.ts,
// docs/agents/mcp-oauth.md). The transport never resolves the host: its
// `lookup` answers the address cimd.ts already vetted, so a DNS answer that
// changes between the check and the connect (rebinding) is never used. TLS
// still verifies the certificate against the host name (SNI `servername`).
// `node:https` follows no redirect, and `agent: false` reuses no socket.

const HTTPS_PORT = 443

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void

export async function lookupAddresses(hostname: string): Promise<readonly string[]> {
  const found = await lookup(hostname, { all: true, verbatim: true })
  return found.map((entry) => entry.address)
}

function headerOf(headers: IncomingHttpHeaders, name: string): string | null {
  const value = headers[name]
  return typeof value === 'string' ? value : null
}

export function httpsTransport({
  url,
  address,
  maxBytes,
  signal,
}: CimdRequest): Promise<CimdResponse> {
  const family = isIP(address)
  const pinned = (_hostname: string, options: LookupOptions, callback: LookupCallback): void => {
    if (options.all === true) callback(null, [{ address, family }])
    else callback(null, address, family)
  }
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: url.hostname,
        servername: url.hostname,
        port: HTTPS_PORT,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: { Accept: 'application/json' },
        agent: false,
        signal,
        lookup: pinned,
      },
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        const finish = (body: string | null): void =>
          resolve({
            status: res.statusCode ?? 0,
            contentType: headerOf(res.headers, 'content-type'),
            cacheControl: headerOf(res.headers, 'cache-control'),
            body,
          })
        res.on('data', (chunk: Buffer) => {
          size += chunk.byteLength
          if (size > maxBytes) {
            res.destroy()
            finish(null)
          } else {
            chunks.push(chunk)
          }
        })
        res.on('end', () => finish(Buffer.concat(chunks).toString('utf8')))
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    req.end()
  })
}

export const DEFAULT_CIMD_DEPS: CimdDeps = Object.freeze({
  resolve: lookupAddresses,
  transport: httpsTransport,
})

// Local stand-in for Neon's WebSocket proxy, the job github.com/neondatabase/wsproxy
// does in Neon's local-development setup: each WebSocket carries one Postgres
// connection's raw protocol bytes. Neon's Go proxy is not available offline here,
// so this is the same idea in Node on `ws`. The client must ask for the
// placeholder host; every connection goes to the disposable local Postgres in
// E2E_PG_URL (checked by the repo's guard), never anywhere else.
import { once } from 'node:events'
import net from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { assertDisposableDatabaseUrl } from './support/disposable-database.mjs'

/** The host the Pool's connection string names; it never resolves. */
export const PLACEHOLDER_HOST = 'db.neon-e2e.invalid'
const POLICY_VIOLATION = 1008

/**
 * @param {object} args
 * @param {number} args.port loopback port to listen on
 * @param {string} args.pgUrl the disposable database the bytes go to
 */
export async function startWsProxy({ port, pgUrl }) {
  assertDisposableDatabaseUrl(pgUrl)
  const target = new URL(pgUrl)
  const server = new WebSocketServer({ host: '127.0.0.1', port })
  const tcpSockets = new Set()
  const stats = { connections: 0, refused: 0 }

  server.on('connection', (ws, request) => {
    const address = new URL(request.url ?? '/', 'ws://proxy').searchParams.get('address') ?? ''
    if (address.split(':')[0] !== PLACEHOLDER_HOST) {
      stats.refused += 1
      ws.close(POLICY_VIOLATION, 'unexpected address')
      return
    }
    stats.connections += 1
    const tcp = net.connect(Number(target.port), target.hostname)
    tcpSockets.add(tcp)
    ws.on('message', (data) => tcp.write(data))
    tcp.on('data', (chunk) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(chunk)
    })
    tcp.on('close', () => {
      tcpSockets.delete(tcp)
      ws.close()
    })
    tcp.on('error', () => ws.terminate())
    ws.on('close', () => tcp.destroy())
    ws.on('error', () => tcp.destroy())
  })

  await once(server, 'listening')
  return {
    stats,
    async close() {
      for (const tcp of tcpSockets) tcp.destroy()
      for (const ws of server.clients) ws.terminate()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

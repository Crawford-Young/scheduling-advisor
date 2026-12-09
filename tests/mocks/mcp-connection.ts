import { InMemoryTransport, type McpServer } from '@modelcontextprotocol/server'

// The client side of an MCP test: a linked in-memory transport pair with
// JSON-RPC written by hand (the SDK's Client class lives in a package this
// repo does not depend on), so a case goes through the SDK's real protocol
// path. Shared by the MCP server tests.

export interface RpcReply {
  readonly result?: Record<string, unknown>
  readonly error?: { readonly code: number; readonly message: string }
}

export interface Connection {
  /** The server's answer to `initialize`. */
  readonly initialized: Record<string, unknown>
  readonly request: (method: string, params?: Record<string, unknown>) => Promise<RpcReply>
}

/** What a `tools/call` answers. */
export interface ToolCallReply {
  readonly content?: readonly { readonly type: string; readonly text: string }[]
  readonly structuredContent?: Record<string, unknown>
  readonly isError?: boolean
}

const LEGACY_PROTOCOL = '2025-11-25'

/** Shakes hands with `server` over a linked in-memory pair. */
export async function connectTo(server: McpServer): Promise<Connection> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)

  const waiting = new Map<number, (reply: RpcReply) => void>()
  clientSide.onmessage = (message) => {
    if ('id' in message && typeof message.id === 'number') {
      waiting.get(message.id)?.(message as RpcReply)
    }
  }
  await clientSide.start()

  let lastId = 0
  const request: Connection['request'] = (method, params) =>
    new Promise((resolve) => {
      lastId += 1
      waiting.set(lastId, resolve)
      void clientSide.send({
        jsonrpc: '2.0',
        id: lastId,
        method,
        ...(params === undefined ? {} : { params }),
      })
    })

  const hello = await request('initialize', {
    protocolVersion: LEGACY_PROTOCOL,
    capabilities: {},
    clientInfo: { name: 'test-client', version: '0.0.0' },
  })
  await clientSide.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  return { initialized: hello.result ?? {}, request }
}

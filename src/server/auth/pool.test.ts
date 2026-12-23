// @vitest-environment node
import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

const { made, attach, warn } = vi.hoisted(() => ({
  made: [] as { readonly config: Record<string, unknown>; readonly pool: unknown }[],
  attach: vi.fn(),
  warn: vi.fn(),
}))
vi.mock('pg', async () => {
  const { EventEmitter: Emitter } = await import('node:events')
  return {
    Pool: class extends Emitter {
      constructor(config: Record<string, unknown>) {
        super()
        made.push({ config, pool: this })
      }
    },
  }
})
vi.mock('@vercel/functions', () => ({ attachDatabasePool: attach }))
vi.mock('@/lib/logger', () => ({ logger: { warn } }))

import { createAuthPool } from './pool'

describe('createAuthPool', () => {
  it('goes through the pooler, bounded in connections and in waiting', () => {
    const pool = createAuthPool('postgresql://u:p@ep-calm-1.us-east-1.aws.neon.tech/db')
    const { config } = made.at(-1)!
    expect(new URL(config.connectionString as string).hostname).toBe(
      'ep-calm-1-pooler.us-east-1.aws.neon.tech',
    )
    expect(config).toMatchObject({
      max: 3,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: 5_000,
    })
    expect(attach).toHaveBeenCalledExactlyOnceWith(pool)
  })

  // An `error` with no listener ends the process: once for the pool, once per client.
  it('outlives a connection lost while idle or in use, and logs it', () => {
    const pool = createAuthPool('postgresql://u:p@127.0.0.1:1/db') as unknown as EventEmitter
    const client = new EventEmitter()
    pool.emit('connect', client)
    const idle = new Error('idle connection lost')
    const busy = new Error('busy connection lost')
    expect(() => pool.emit('error', idle)).not.toThrow()
    expect(() => client.emit('error', busy)).not.toThrow()
    expect(warn.mock.calls.map(([fields]) => (fields as { err: Error }).err)).toEqual([idle, busy])
  })
})

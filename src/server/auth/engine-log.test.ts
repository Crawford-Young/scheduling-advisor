import type { Logger } from 'pino'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createEngineLog } from './engine-log'

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
const engineLog = createEngineLog(log as unknown as Logger)

describe('createEngineLog', () => {
  beforeEach(() => vi.clearAllMocks())

  it('keeps the message at its own level', () => {
    engineLog('warn', 'Provider refused')
    expect(log.warn).toHaveBeenCalledExactlyOnceWith({}, 'Provider refused')
  })

  it('hands an Error to the log’s allowlist and names every other value by type only', () => {
    const err = new Error('boom')
    engineLog('error', 'Failed', { accessToken: 'secret-token' }, err, 'maya@example.test')
    expect(log.error).toHaveBeenCalledExactlyOnceWith(
      { err, detailTypes: ['object', 'string'] },
      'Failed',
    )
    expect(JSON.stringify(log.error.mock.calls)).not.toMatch(/secret-token|maya/)
  })

  it('takes a caught value in the message’s place', () => {
    const err = new Error('boom')
    engineLog('error', err)
    expect(log.error).toHaveBeenLastCalledWith({ err }, 'sign-in engine')
    engineLog('error', { email: 'maya@example.test' })
    expect(log.error).toHaveBeenLastCalledWith({ detailTypes: ['object'] }, 'sign-in engine')
  })

  it('cuts a message that is too long to be one of its own', () => {
    engineLog('info', 'x'.repeat(5_000))
    expect((log.info.mock.lastCall as [unknown, string])[1]).toHaveLength(300)
  })
})

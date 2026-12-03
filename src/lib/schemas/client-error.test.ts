import { describe, expect, it } from 'vitest'
import {
  CLIENT_ERROR_DIGEST_MAX,
  CLIENT_ERROR_MESSAGE_MAX,
  CLIENT_ERROR_STACK_MAX,
  CLIENT_ERROR_URL_MAX,
  clientErrorReportSchema,
} from '@/lib/schemas/client-error'

const valid = { kind: 'error', message: 'boom', page: '/calendar' }

describe('clientErrorReportSchema', () => {
  it('accepts a minimal report', () => {
    expect(clientErrorReportSchema.safeParse(valid).success).toBe(true)
  })

  it('accepts every optional field', () => {
    const full = {
      ...valid,
      stack: 's',
      source: 'https://x/app.js',
      line: 3,
      column: 9,
      digest: '1234567890',
    }
    expect(clientErrorReportSchema.safeParse(full).success).toBe(true)
  })

  it('accepts an unhandledrejection kind', () => {
    const report = { ...valid, kind: 'unhandledrejection' }
    expect(clientErrorReportSchema.safeParse(report).success).toBe(true)
  })

  it('accepts a boundary kind', () => {
    const report = { ...valid, kind: 'boundary' }
    expect(clientErrorReportSchema.safeParse(report).success).toBe(true)
  })

  it.each([
    ['an unknown kind', { ...valid, kind: 'warning' }],
    ['an empty message', { ...valid, message: '' }],
    ['an oversized message', { ...valid, message: 'x'.repeat(CLIENT_ERROR_MESSAGE_MAX + 1) }],
    ['an oversized stack', { ...valid, stack: 'x'.repeat(CLIENT_ERROR_STACK_MAX + 1) }],
    ['an oversized page', { ...valid, page: 'x'.repeat(CLIENT_ERROR_URL_MAX + 1) }],
    ['an empty digest', { ...valid, digest: '' }],
    ['an oversized digest', { ...valid, digest: 'x'.repeat(CLIENT_ERROR_DIGEST_MAX + 1) }],
    ['a negative line', { ...valid, line: -1 }],
    ['a fractional column', { ...valid, column: 1.5 }],
    ['a missing page', { kind: 'error', message: 'boom' }],
    ['an unknown field', { ...valid, userId: 'someone-else' }],
  ])('rejects %s', (_label, report) => {
    expect(clientErrorReportSchema.safeParse(report).success).toBe(false)
  })
})

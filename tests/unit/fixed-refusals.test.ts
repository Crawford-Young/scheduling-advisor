import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { FIXED_EVENT_ERROR, SERIES_FIXED } from '@/lib/fixed-refusals'

vi.mock('@/db', () => ({ db: {} }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))

// #888: the fixed refusals live once, in a pure module the client can import
// (it toasts them as they are), and core re-exports that one string.
describe('fixed refusals', () => {
  it('are the sentences core answers', () => {
    expect(SERIES_FIXED).toBe('This series is fixed')
    expect(FIXED_EVENT_ERROR).toBe('This event is fixed')
  })

  it('are re-exported by every core module that answers them', async () => {
    const series = await import('@/server/core/series')
    const events = await import('@/server/core/events')
    const seriesEdit = await import('@/server/core/series-edit')
    expect(series.SERIES_FIXED).toBe(SERIES_FIXED)
    expect(seriesEdit.SERIES_FIXED).toBe(SERIES_FIXED)
    expect(events.FIXED_EVENT_ERROR).toBe(FIXED_EVENT_ERROR)
    expect(seriesEdit.FIXED_EVENT_ERROR).toBe(FIXED_EVENT_ERROR)
  })

  it('live in a module with no imports, so a client value-imports nothing server-side', () => {
    const source = readFileSync(path.join(process.cwd(), 'src/lib/fixed-refusals.ts'), 'utf8')
    expect(source).not.toMatch(/^\s*import\b/m)
    expect(source).not.toMatch(/\bfrom\s+['"]/)
  })

  it('have no second copy in the client schemas module', async () => {
    const bulk: Record<string, unknown> = await import('@/lib/schemas/event-bulk')
    expect(bulk).not.toHaveProperty('SERIES_FIXED_REFUSAL')
    expect(bulk).not.toHaveProperty('FIXED_EVENT_REFUSAL')
    expect(Object.values(bulk)).not.toContain(SERIES_FIXED)
    expect(Object.values(bulk)).not.toContain(FIXED_EVENT_ERROR)
  })
})

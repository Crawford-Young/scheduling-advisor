import { describe, expect, it, vi } from 'vitest'
import { FIXED_EVENT_REFUSAL, SERIES_FIXED_REFUSAL } from '@/lib/schemas/event-bulk'

vi.mock('@/db', () => ({ db: {} }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))

// The client toasts core's fixed refusals verbatim through these copies
// (server core is not client-importable): a reworded core string must fail here.
describe('fixed refusal copies', () => {
  it('match the core strings they stand for', async () => {
    const { SERIES_FIXED } = await import('@/server/core/series')
    const events = await import('@/server/core/events')
    const seriesEdit = await import('@/server/core/series-edit')
    expect(SERIES_FIXED_REFUSAL).toBe(SERIES_FIXED)
    expect(FIXED_EVENT_REFUSAL).toBe(events.FIXED_EVENT_ERROR)
    expect(FIXED_EVENT_REFUSAL).toBe(seriesEdit.FIXED_EVENT_ERROR)
  })
})

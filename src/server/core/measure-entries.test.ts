import { beforeEach, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ saved: vi.fn(), onConflict: vi.fn(), values: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))
vi.mock('@/db', () => {
  const limit = async () => [{ dimension: 'free' }]
  return {
    db: {
      select: () => ({ from: () => ({ where: () => ({ limit }) }) }),
      insert: () => ({ values: m.values }),
    },
  }
})

import { revalidatePath } from 'next/cache'
import { localDateKey } from '@/lib/check-in-prompt'
import { ENTRY_SAVE_FAILED } from '@/lib/schemas/goals'
import { logMeasureEntryFor } from './measure-entries'

const ID = '3b000000-0000-4000-8000-00000000003b'

beforeEach(() => {
  vi.resetAllMocks()
  m.onConflict.mockReturnValue({ returning: m.saved })
  m.values.mockReturnValue({ onConflictDoNothing: m.onConflict })
})

it('saves an entry once under the id asked for, and fails when it is taken', async () => {
  const date = localDateKey(new Date(), 'UTC')
  const entry = { measureId: ID, value: 5, date, note: undefined, source: 'cy' } as const
  m.saved.mockResolvedValueOnce([{ id: ID }]).mockResolvedValueOnce([])
  const log = () => logMeasureEntryFor('u1', entry, { timeZone: 'UTC', id: ID })
  expect(await log()).toEqual({ data: { id: ID } })
  expect(revalidatePath).toHaveBeenCalledExactlyOnceWith('/goals', 'layout')
  expect(m.values).toHaveBeenCalledWith(expect.objectContaining({ id: ID, userId: 'u1' }))
  expect(await log()).toEqual({ error: ENTRY_SAVE_FAILED })
  expect(m.onConflict).toHaveBeenCalledTimes(2)
  expect(revalidatePath).toHaveBeenCalledOnce()
})

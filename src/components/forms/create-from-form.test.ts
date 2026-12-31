import { beforeEach, describe, expect, it, vi } from 'vitest'

import { openCreateForm } from '@/components/forms/create-once'
import { prepareCreate } from '@/components/forms/create-from-form'
import type { EventFormValues } from '@/components/forms/event-form-dialog'
import { createEvents } from '@/server/actions/chat-mutations'
import { createEvent } from '@/server/actions/events'
import { createSeries } from '@/server/actions/series'

vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn(async () => ({})) }))
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn(async () => ({})) }))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn(async () => ({})) }))

const VALUES: EventFormValues = {
  title: 'Sample block',
  startAt: '2026-01-06T10:00:00.000Z',
  endAt: '2026-01-06T11:00:00.000Z',
  allDay: false,
  color: 'blue',
}

describe('prepareCreate', () => {
  beforeEach(() => vi.clearAllMocks())

  it('makes one event when nothing repeats', async () => {
    const prepared = prepareCreate(openCreateForm(), VALUES)

    expect(prepared.kind).toBe('event')
    await prepared.save()
    expect(createEvent).toHaveBeenCalledTimes(1)
    expect(createSeries).not.toHaveBeenCalled()
  })

  it('makes one event per "Copy to other days" day in one call', async () => {
    const prepared = prepareCreate(openCreateForm(), { ...VALUES, repeatOn: [4] })

    expect(prepared.kind).toBe('events')
    await prepared.save()
    expect(createEvents).toHaveBeenCalledTimes(1)
    expect(createEvent).not.toHaveBeenCalled()
  })

  it('makes a series under the form series id when it repeats', async () => {
    const form = openCreateForm()
    const prepared = prepareCreate(form, { ...VALUES, recurrence: { freq: 'daily' } })

    expect(prepared.kind).toBe('series')
    await prepared.save()
    expect(createSeries).toHaveBeenCalledWith(
      expect.objectContaining({ id: form.seriesId, freq: 'daily' }),
    )
  })
})

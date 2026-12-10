import { describe, expect, it } from 'vitest'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import {
  DEFAULT_TEMPLATE_DURATION_MINUTES,
  MAX_TEMPLATE_DURATION_MINUTES,
  MAX_TEMPLATE_NAME_LENGTH,
  MAX_TEMPLATE_TITLE_LENGTH,
  deleteTemplateSchema,
  freshTemplateBlocks,
  renameTemplateSchema,
  saveEventAsTemplateSchema,
  templateDetails,
  templateDurationMinutes,
  templateEndTime,
} from './event-templates'

const ID = '5b0c1f0e-7a55-4b57-9d63-0d3c2a6f1e11'
const NOTE: DetailBlock = { id: 'n1', kind: 'note', text: 'Bring water', shared: false }
const LINK: DetailBlock = {
  id: 'l1',
  kind: 'link',
  label: 'Zoom',
  url: 'https://example.com/j/1',
  shared: true,
}
const CHECKLIST: DetailBlock = {
  id: 'c1',
  kind: 'checklist',
  label: 'Agenda',
  items: [{ id: 'i1', text: 'Intro', done: true }],
  shared: false,
}
const EXERCISE = {
  id: 'e1',
  kind: 'exercise',
  plan: { routes: [] },
  shared: false,
}

describe('caps', () => {
  it('ties the title cap to the event title cap', () => {
    expect(MAX_TEMPLATE_TITLE_LENGTH).toBe(MAX_TITLE_LENGTH)
    expect(MAX_TEMPLATE_NAME_LENGTH).toBe(60)
  })
})

describe('template name', () => {
  it('trims the name', () => {
    expect(saveEventAsTemplateSchema.parse({ eventId: ID, name: '  Gym  ' })).toEqual({
      eventId: ID,
      name: 'Gym',
    })
  })

  it('refuses an empty name', () => {
    const result = renameTemplateSchema.safeParse({ id: ID, name: '   ' })
    expect(result.success).toBe(false)
    expect(result.error?.issues[0]?.message).toBe('Enter a name')
  })

  it('counts characters as code points, as Postgres does', () => {
    const sixty = '😀'.repeat(MAX_TEMPLATE_NAME_LENGTH)
    expect(renameTemplateSchema.safeParse({ id: ID, name: sixty }).success).toBe(true)
    const result = renameTemplateSchema.safeParse({ id: ID, name: `${sixty}a` })
    expect(result.error?.issues[0]?.message).toBe('Keep it to 60 characters or fewer')
  })

  it('refuses control characters', () => {
    const result = renameTemplateSchema.safeParse({ id: ID, name: 'a\nb' })
    expect(result.error?.issues[0]?.message).toBe('Remove line breaks and hidden characters')
  })

  it('refuses a raw value far past the cap before counting it', () => {
    expect(renameTemplateSchema.safeParse({ id: ID, name: 'a'.repeat(10_000) }).success).toBe(false)
  })
})

describe('strict inputs', () => {
  it('refuses an extra key such as a user id', () => {
    expect(
      saveEventAsTemplateSchema.safeParse({ eventId: ID, name: 'x', userId: 'u' }).success,
    ).toBe(false)
    expect(deleteTemplateSchema.safeParse({ id: ID, userId: 'u' }).success).toBe(false)
    expect(renameTemplateSchema.safeParse({ id: ID, name: 'x', userId: 'u' }).success).toBe(false)
  })

  it('refuses an id that is not a uuid', () => {
    expect(deleteTemplateSchema.safeParse({ id: 'nope' }).success).toBe(false)
    expect(saveEventAsTemplateSchema.safeParse({ eventId: 'nope', name: 'x' }).success).toBe(false)
  })
})

describe('templateDurationMinutes', () => {
  const start = new Date('2026-12-10T10:00:00Z')

  it('is the minutes between start and end', () => {
    expect(templateDurationMinutes(start, new Date('2026-12-10T11:30:00Z'))).toBe(90)
  })

  it('rounds to whole minutes', () => {
    expect(templateDurationMinutes(start, new Date('2026-12-10T10:00:40Z'))).toBe(1)
  })

  it('falls back to the default without both times or with an end not after the start', () => {
    expect(templateDurationMinutes(null, null)).toBe(DEFAULT_TEMPLATE_DURATION_MINUTES)
    expect(templateDurationMinutes(start, null)).toBe(DEFAULT_TEMPLATE_DURATION_MINUTES)
    expect(templateDurationMinutes(start, start)).toBe(DEFAULT_TEMPLATE_DURATION_MINUTES)
    expect(templateDurationMinutes(start, new Date('2026-12-10T10:00:20Z'))).toBe(
      DEFAULT_TEMPLATE_DURATION_MINUTES,
    )
  })

  it('caps a multi-day event at one day', () => {
    expect(templateDurationMinutes(start, new Date('2026-12-13T10:00:00Z'))).toBe(
      MAX_TEMPLATE_DURATION_MINUTES,
    )
  })
})

describe('templateDetails', () => {
  it('keeps notes, checklists and https links', () => {
    expect(templateDetails([NOTE, CHECKLIST, LINK])).toEqual([NOTE, CHECKLIST, LINK])
  })

  it('drops the exercise block', () => {
    expect(templateDetails([NOTE, EXERCISE])).toEqual([NOTE])
  })

  it('reads null or a missing value as no blocks', () => {
    expect(templateDetails(null)).toEqual([])
    expect(templateDetails(undefined)).toEqual([])
  })

  it('refuses a list with a non-https link', () => {
    expect(templateDetails([{ ...LINK, url: 'http://example.com' }])).toBeNull()
  })

  it('refuses a list that is not a valid list', () => {
    expect(templateDetails('nope')).toBeNull()
    expect(templateDetails([{ id: 'x', kind: 'html', html: '<b>' }])).toBeNull()
  })
})

describe('freshTemplateBlocks', () => {
  it('copies the blocks with new block and item ids', () => {
    const fresh = freshTemplateBlocks([NOTE, CHECKLIST, LINK])
    expect(fresh).toHaveLength(3)
    expect(fresh.map((b) => b.kind)).toEqual(['note', 'checklist', 'link'])
    const ids = fresh.map((b) => b.id)
    expect(ids).not.toContain('n1')
    expect(new Set(ids).size).toBe(3)
    const list = fresh[1]
    expect(list?.kind === 'checklist' && list.items[0]?.id).not.toBe('i1')
    expect(list).toMatchObject({ label: 'Agenda', items: [{ text: 'Intro', done: true }] })
    expect(fresh[2]).toMatchObject({ label: 'Zoom', url: 'https://example.com/j/1', shared: true })
  })

  it('never yields an exercise block', () => {
    expect(freshTemplateBlocks([EXERCISE as DetailBlock, NOTE])).toHaveLength(1)
  })
})

describe('templateEndTime', () => {
  it('adds the duration to the start', () => {
    expect(templateEndTime('09:00', 90)).toBe('10:30')
  })

  it('stops at 23:59 on the same day', () => {
    expect(templateEndTime('23:00', 120)).toBe('23:59')
  })

  it('leaves an unreadable start as it is', () => {
    expect(templateEndTime('nope', 30)).toBe('nope')
  })
})

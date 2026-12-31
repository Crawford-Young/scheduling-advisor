import { describe, expect, it } from 'vitest'
import {
  EDITED_PLANS_ERROR,
  editedPlansLine,
  editedPlansOf,
  replaceEditedPlansSchema,
} from './edited-plans'

const ID = '00000000-0000-4000-8000-000000000001'

describe('editedPlansLine', () => {
  it('counts the sessions, since a long list is cut off on a narrow screen', () => {
    expect(editedPlansLine(6)).toBe('This change would lose the edited plan on these 6 sessions.')
    expect(editedPlansLine(1)).toBe('This change would lose the edited plan on this session.')
  })
})

describe('replaceEditedPlansSchema', () => {
  it('takes a list of ids or nothing', () => {
    expect(replaceEditedPlansSchema.parse(undefined)).toBeUndefined()
    expect(replaceEditedPlansSchema.parse([ID])).toEqual([ID])
  })

  it('refuses a value that is no id, and a list past the bound', () => {
    expect(replaceEditedPlansSchema.safeParse(['one']).success).toBe(false)
    expect(replaceEditedPlansSchema.safeParse(Array(1001).fill(ID)).success).toBe(false)
  })
})

describe('EDITED_PLANS_ERROR', () => {
  it('holds for a plan that would go with its session and one the new list cannot hold', () => {
    expect(EDITED_PLANS_ERROR).toBe(
      'This change would lose the edited plan on these sessions. Nothing was saved.',
    )
  })
})

describe('editedPlansOf', () => {
  it('reads the sessions of a refusal, and nothing from any other answer', () => {
    const editedPlans = [
      { id: ID, title: 'Core', date: '2026-01-06', startAt: '2026-01-06T09:00:00.000Z' },
      { id: ID, title: 'Trip', date: '2026-01-07', startAt: null },
    ]
    expect(editedPlansOf({ error: EDITED_PLANS_ERROR, editedPlans })).toEqual(editedPlans)
    expect(editedPlansOf({ error: 'Not found' })).toBeNull()
  })
})

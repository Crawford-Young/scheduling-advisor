import { describe, expect, it } from 'vitest'
import { changedValues, settleFields } from '@/lib/field-changes'

describe('changedValues', () => {
  it('holds only the fields that differ, comparing maps by content', () => {
    expect(
      changedValues({ a: 1, b: null, c: { x: 1 } }, { a: 2, b: null, c: { x: 1 } }),
    ).toStrictEqual({ a: 2 })
  })

  it('holds a change to null', () => {
    expect(changedValues<{ days: number | null }>({ days: 7 }, { days: null })).toStrictEqual({
      days: null,
    })
  })
})

describe('settleFields', () => {
  it('takes the stored value of a field unchanged since it was sent and keeps an edited one', () => {
    expect(
      settleFields(
        { a: 'typed', b: 'old', c: 'c' },
        { a: 'sent', b: 'old', c: 'c' },
        {
          a: 'sent',
          b: 'stored',
        },
      ),
    ).toStrictEqual({ a: 'typed', b: 'stored', c: 'c' })
  })
  it('takes the stored map when an edit was made and undone while the save ran', () => {
    interface Days {
      readonly days: Readonly<Record<string, number>>
    }
    expect(settleFields<Days>({ days: {} }, { days: {} }, { days: { tue: 1 } })).toStrictEqual({
      days: { tue: 1 },
    })
  })
})

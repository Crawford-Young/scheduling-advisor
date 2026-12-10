import { describe, expect, it } from 'vitest'
import { keptFixedLine } from './kept-fixed-line'

// Issue #285: a series rule change or "delete future" keeps the occurrences a
// person fixed on their own, and the series dialogs say so in one line.

describe('keptFixedLine', () => {
  it('says nothing when no occurrence is kept', () => {
    expect(keptFixedLine(0)).toBeNull()
  })

  it('uses the singular for one occurrence', () => {
    expect(keptFixedLine(1)).toBe('1 fixed occurrence is kept.')
  })

  it.each([
    [2, '2 fixed occurrences are kept.'],
    [12, '12 fixed occurrences are kept.'],
  ])('uses the plural and digits for %i occurrences', (count, line) => {
    expect(keptFixedLine(count)).toBe(line)
  })

  it.each([
    [1, '1 occurrence is kept.'],
    [2, '2 occurrences are kept.'],
  ])(
    'says "kept", not "fixed", in the edit kind for %i (linked rows count too, #481)',
    (count, line) => {
      expect(keptFixedLine(count, 'edit')).toBe(line)
    },
  )

  it('keeps the delete kind’s text, and makes it the default', () => {
    expect(keptFixedLine(2, 'delete')).toBe('2 fixed occurrences are kept.')
  })

  it('says nothing in the edit kind for a non-count', () => {
    expect(keptFixedLine(0, 'edit')).toBeNull()
    expect(keptFixedLine(1.5, 'edit')).toBeNull()
  })

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'says nothing for %s, which is not a count',
    (count) => {
      expect(keptFixedLine(count)).toBeNull()
    },
  )
})

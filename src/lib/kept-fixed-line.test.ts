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

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'says nothing for %s, which is not a count',
    (count) => {
      expect(keptFixedLine(count)).toBeNull()
    },
  )
})

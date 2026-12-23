import { describe, expect, it } from 'vitest'
import { HIT_AREA_44_CLASS, HIT_AREA_CLASS } from './hit-area'

describe('hit area classes', () => {
  // A fixed box centred on the control, not an inset: an inset is measured from
  // the padding box, so a 1px border shrinks the area by 2px (measured live).
  it.each([
    ['40px', HIT_AREA_CLASS, 'after:size-10'],
    ['44px', HIT_AREA_44_CLASS, 'after:size-11'],
  ])('centres a %s hit area on the control without growing its box', (_name, value, size) => {
    expect(value.split(' ')).toEqual([
      'relative',
      'after:absolute',
      'after:top-1/2',
      'after:left-1/2',
      size,
      'after:-translate-x-1/2',
      'after:-translate-y-1/2',
      "after:content-['']",
    ])
  })
})

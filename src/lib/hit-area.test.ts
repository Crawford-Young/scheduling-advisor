import { describe, expect, it } from 'vitest'
import { HIT_AREA_CLASS } from './hit-area'

describe('HIT_AREA_CLASS', () => {
  // A fixed 44px box centred on the control, not an inset: an inset is measured
  // from the padding box, so a 1px border shrinks the area by 2px (measured live).
  it('centres a 44px hit area on the control without growing its box', () => {
    expect(HIT_AREA_CLASS.split(' ')).toEqual([
      'relative',
      'after:absolute',
      'after:top-1/2',
      'after:left-1/2',
      'after:size-11',
      'after:-translate-x-1/2',
      'after:-translate-y-1/2',
      "after:content-['']",
    ])
  })
})

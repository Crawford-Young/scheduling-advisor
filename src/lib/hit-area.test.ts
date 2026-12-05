import { describe, expect, it } from 'vitest'
import { HIT_AREA_CLASS } from './hit-area'

describe('HIT_AREA_CLASS', () => {
  // A fixed 40px box centred on the control, not an inset: an inset is measured
  // from the padding box, so a 1px border shrank the area to 38px (measured live).
  it('centres a 40px hit area on the control without growing its box', () => {
    expect(HIT_AREA_CLASS.split(' ')).toEqual([
      'relative',
      'after:absolute',
      'after:top-1/2',
      'after:left-1/2',
      'after:size-10',
      'after:-translate-x-1/2',
      'after:-translate-y-1/2',
      "after:content-['']",
    ])
  })
})

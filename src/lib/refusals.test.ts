import { describe, expect, it } from 'vitest'
import { SERIES_CHANGED } from '@/lib/refusals'

describe('SERIES_CHANGED', () => {
  it('says the changes were not saved, and what to do', () => {
    expect(SERIES_CHANGED).toBe(
      "This series changed since you opened it, so your changes weren't saved. Reopen to see the latest.",
    )
  })
})

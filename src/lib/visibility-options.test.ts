import { describe, expect, it } from 'vitest'
import { visibilitySchema } from '@/lib/schemas/visibility'
import {
  DETAIL_SHARING_OPTIONS,
  VISIBILITY_OPTIONS,
  detailSharingValue,
  isSharedDetailValue,
} from './visibility-options'

describe('visibility options', () => {
  it('lists every visibility level once, widest first, with the Settings labels', () => {
    expect(VISIBILITY_OPTIONS).toEqual([
      { value: 'public', label: 'Public' },
      { value: 'friends', label: 'Friends' },
      { value: 'busy', label: 'Busy (time only)' },
      { value: 'private', label: 'Private' },
    ])
    expect(VISIBILITY_OPTIONS.map((o) => o.value).sort()).toEqual(
      [...visibilitySchema.options].sort(),
    )
  })

  it('offers details as Hidden or Shared, mapped to shareDetailsByDefault', () => {
    expect(DETAIL_SHARING_OPTIONS).toEqual([
      { value: 'hidden', label: 'Hidden' },
      { value: 'shared', label: 'Shared' },
    ])
    expect(detailSharingValue(false)).toBe('hidden')
    expect(detailSharingValue(true)).toBe('shared')
    expect(isSharedDetailValue('shared')).toBe(true)
    expect(isSharedDetailValue('hidden')).toBe(false)
  })
})

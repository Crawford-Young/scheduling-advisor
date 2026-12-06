import { describe, expect, it } from 'vitest'
import {
  FRIEND_PREVIEW_PARAM,
  friendPreviewHref,
  isFriendPreview,
  profileShareUrl,
} from './profile-preview'

// cybond-specs#17: the owner's "Preview as a friend sees it" link and the
// copyable profile link on the Me tab.
describe('profile preview helpers', () => {
  it('names the search param the profile page reads', () => {
    expect(FRIEND_PREVIEW_PARAM).toBe('as')
  })

  it('accepts only the exact value "friend"', () => {
    expect(isFriendPreview('friend')).toBe(true)
    expect(isFriendPreview('Friend')).toBe(false)
    expect(isFriendPreview('owner')).toBe(false)
    expect(isFriendPreview('')).toBe(false)
    expect(isFriendPreview(undefined)).toBe(false)
    // Next hands a repeated param over as an array: not a preview.
    expect(isFriendPreview(['friend', 'friend'])).toBe(false)
  })

  it('links the preview to the profile path with ?as=friend', () => {
    expect(friendPreviewHref('maya_4821')).toBe('/u/maya_4821?as=friend')
  })

  it('builds the full share URL on the canonical origin, never an env origin', () => {
    expect(profileShareUrl('maya_4821')).toBe('https://cybond.crawfordyoung.dev/u/maya_4821')
  })
})

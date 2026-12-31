import { describe, expect, it } from 'vitest'
import {
  ALREADY_CONNECTED,
  FRIENDSHIP_NOT_FOUND,
  isOutOfDateRefusal,
  REQUEST_NOT_FOUND,
} from './friendship-refusals'

describe('isOutOfDateRefusal', () => {
  it.each([REQUEST_NOT_FOUND, FRIENDSHIP_NOT_FOUND, ALREADY_CONNECTED])(
    'knows %s as a page that is out of date',
    (error) => {
      expect(isOutOfDateRefusal(error)).toBe(true)
    },
  )

  it.each(['Rate limited', 'Unauthorized', { formErrors: [] }, undefined])(
    'leaves %s as a failure of its own',
    (error) => {
      expect(isOutOfDateRefusal(error)).toBe(false)
    },
  )
})

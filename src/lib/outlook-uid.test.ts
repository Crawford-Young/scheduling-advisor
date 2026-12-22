import { describe, expect, it } from 'vitest'
import { meetingUidOf, outlookUidForms } from './outlook-uid'

const HEADER = '040000008200E00074C5B7101A82E008'
const CREATED = '10203040506070800000000000000000'
const NATIVE = `${HEADER}00000000${CREATED}10000000${'AB'.repeat(16)}`
const OCCURRENCE = `${HEADER}07EA0105${CREATED}10000000${'AB'.repeat(16)}`

describe('meetingUidOf', () => {
  it('is null without a UID', () => {
    expect(meetingUidOf(undefined)).toBeNull()
    expect(meetingUidOf('')).toBeNull()
  })

  it('keeps a UID that is not a Global Object ID', () => {
    expect(meetingUidOf('abc123@example.test')).toBe('abc123@example.test')
    expect(meetingUidOf('ABCD')).toBe('ABCD')
    expect(meetingUidOf(HEADER)).toBe(HEADER)
  })

  it('gives an occurrence its series’ UID', () => {
    expect(meetingUidOf(OCCURRENCE)).toBe(NATIVE)
    expect(meetingUidOf(OCCURRENCE.toLowerCase())).toBe(NATIVE)
    expect(meetingUidOf(NATIVE)).toBe(NATIVE)
  })

  it('unwraps an outside UID, whichever way round it is read', () => {
    const [plain, wrapped] = outlookUidForms('abc123@example.test')
    expect(plain).toBe('abc123@example.test')
    expect(meetingUidOf(wrapped)).toBe('abc123@example.test')
  })

  it('keeps the encoded form when the wrapped UID is empty', () => {
    const empty = `${HEADER}00000000${'0'.repeat(32)}0D0000007643616C2D5569640100000000`
    expect(meetingUidOf(empty)).toBe(empty)
  })
})

describe('outlookUidForms', () => {
  it('wraps an outside UID by the published layout', () => {
    expect(outlookUidForms('ab')[1]).toBe(
      `${HEADER}00000000${'0'.repeat(32)}0F0000007643616C2D55696401000000616200`,
    )
  })

  it('leaves Outlook’s own UID alone', () => {
    expect(outlookUidForms(NATIVE)).toEqual([NATIVE])
  })
})

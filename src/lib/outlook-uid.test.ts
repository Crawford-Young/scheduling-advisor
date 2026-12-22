import { describe, expect, it } from 'vitest'
import { meetingUidOf, outlookUidForms } from './outlook-uid'

const HEADER = '040000008200E00074C5B7101A82E008'
const CREATED = '10203040506070800000000000000000'
const NATIVE = `${HEADER}00000000${CREATED}10000000${'AB'.repeat(16)}`
const OCCURRENCE = `${HEADER}07EA0105${CREATED}10000000${'AB'.repeat(16)}`

describe('meetingUidOf', () => {
  it('is null without a UID', () => {
    expect(meetingUidOf(undefined, false)).toBeNull()
    expect(meetingUidOf('', false)).toBeNull()
  })

  it('keeps a UID that is not a Global Object ID', () => {
    expect(meetingUidOf('abc123@example.test', false)).toBe('abc123@example.test')
    expect(meetingUidOf('ABCD', false)).toBe('ABCD')
    expect(meetingUidOf(HEADER, false)).toBe(HEADER)
  })

  it('gives an occurrence its series’ UID', () => {
    expect(meetingUidOf(OCCURRENCE, false)).toBe(NATIVE)
    expect(meetingUidOf(OCCURRENCE.toLowerCase(), false)).toBe(NATIVE)
    expect(meetingUidOf(NATIVE, false)).toBe(NATIVE)
  })

  it('keeps the date of an invitation to one date, apart from the series and other dates', () => {
    expect(meetingUidOf(OCCURRENCE.toLowerCase(), true)).toBe(OCCURRENCE)
    expect(outlookUidForms(OCCURRENCE)).toEqual([OCCURRENCE])
    const wrapped = outlookUidForms('abc123@example.test')[1]!
    const dated = wrapped.replace(`${HEADER}00000000`, `${HEADER}07EA0105`)
    expect(meetingUidOf(dated, true)).toBe(dated)
    expect(meetingUidOf(dated, false)).toBe('abc123@example.test')
  })

  it('reads an event without a date the same way alone', () => {
    expect(meetingUidOf(NATIVE, true)).toBe(NATIVE)
    expect(meetingUidOf(outlookUidForms('abc123@example.test')[1], true)).toBe(
      'abc123@example.test',
    )
  })

  it('unwraps an outside UID, whichever way round it is read', () => {
    const [plain, wrapped] = outlookUidForms('abc123@example.test')
    expect(plain).toBe('abc123@example.test')
    expect(meetingUidOf(wrapped, false)).toBe('abc123@example.test')
  })

  it('keeps the encoded form when the wrapped UID is empty', () => {
    const empty = `${HEADER}00000000${'0'.repeat(32)}0D0000007643616C2D5569640100000000`
    expect(meetingUidOf(empty, false)).toBe(empty)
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

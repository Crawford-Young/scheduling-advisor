import { describe, expect, it } from 'vitest'
import { changedText, type TextFields } from './changed-text'

const OPENING: TextFields = {
  title: 'Run',
  description: 'Easy pace',
  location: 'Park',
  color: 'blue',
  remindMinutesBefore: 10,
}

describe('changedText', () => {
  it('sends nothing for a form left as it opened', () => {
    expect(changedText(OPENING, OPENING)).toEqual({})
  })

  it.each([
    ['title', 'Long run'],
    ['description', 'Hills'],
    ['location', 'Track'],
    ['color', 'red'],
    ['remindMinutesBefore', 30],
  ])('sends a changed %s alone', (field, value) => {
    expect(changedText({ ...OPENING, [field]: value }, OPENING)).toEqual({ [field]: value })
  })

  it.each(['description', 'location', 'color', 'remindMinutesBefore'])(
    'sends a cleared %s as null',
    (field) => {
      expect(changedText({ ...OPENING, [field]: null }, OPENING)).toEqual({ [field]: null })
    },
  )

  it('reads an absent, an empty and an untrimmed text, and the default colour, as the form does', () => {
    const opening = { title: 'Run', description: '  ', location: ' Park ', color: 'default' }
    expect(changedText({ title: 'Run', location: 'Park' }, opening)).toEqual({})
    expect(changedText({ title: 'Run', color: 'default', location: '' }, { title: 'Run' })).toEqual(
      {},
    )
  })

  it('leaves out a reminder the form did not show', () => {
    const hidden = { ...OPENING, remindMinutesBefore: undefined }
    expect(changedText(hidden, OPENING)).toEqual({})
  })

  it('reads no stored reminder as none', () => {
    const opening = { ...OPENING, remindMinutesBefore: undefined }
    expect(changedText({ ...OPENING, remindMinutesBefore: null }, opening)).toEqual({})
  })

  it('sends every field when there is no row to measure against', () => {
    expect(changedText(OPENING, undefined)).toEqual(OPENING)
    expect(changedText({ title: 'Run' }, undefined)).toEqual({
      title: 'Run',
      description: null,
      location: null,
      color: null,
    })
  })
})

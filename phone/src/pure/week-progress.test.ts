import { weekProgress } from './week-progress'

describe('weekProgress', () => {
  it('counts against the target, with a bar for each time', () => {
    expect(weekProgress(2, 5, 'this week')).toEqual({
      text: '2 of 5 this week',
      segments: 5,
      filled: 2,
    })
  })

  it('fills no more bars than the target has', () => {
    expect(weekProgress(4, 3, 'this week')).toMatchObject({ text: '4 of 3 this week', filled: 3 })
  })

  it.each([
    [7, 7],
    [8, null],
  ])('draws bars up to seven (target %s)', (target, segments) => {
    expect(weekProgress(1, target, 'this week').segments).toBe(segments)
  })

  it('gives the count alone without a target', () => {
    expect(weekProgress(2, null, 'that week')).toEqual({
      text: '2 that week',
      segments: null,
      filled: 0,
    })
  })
})

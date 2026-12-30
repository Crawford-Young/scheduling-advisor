import { isDoubleTap } from './double-tap'

it.each([
  ['at the same moment', 0, true],
  ['just after it', 399, true],
  ['once a person can mean it', 400, false],
  ['when the clock was set back since', -1, false],
])('tells the second half of a double tap: %s', (_name, sinceMs, expected) => {
  expect(isDoubleTap(5_000, 5_000 + sinceMs)).toBe(expected)
})

it('takes a first tap', () => {
  expect(isDoubleTap(-Infinity, 0)).toBe(false)
})

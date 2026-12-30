import { describe, expect, it } from 'vitest'
import { NOT_A_NUMBER, boxText, parseTypedNumber } from './typed-number'

const MARKS = 'Write it without thousands marks, like 1000.5'

describe('parseTypedNumber', () => {
  it.each([
    ['82,5', 82.5],
    ['82.5', 82.5],
    [' 82,5 ', 82.5],
    ['0,125', 0.125],
    [',5', 0.5],
    ['.5', 0.5],
    ['82,', 82],
    ['1000', 1000],
    ['1234,567', 1234.567],
    ['1,0000', 1],
    ['-5', -5],
    ['-2,5', -2.5],
  ])('reads %j', (text, value) => {
    expect(parseTypedNumber(text)).toEqual({ value })
  })

  it.each([
    ['1,000', 'Write 1000 or 1 instead of 1,000'],
    ['1.000', 'Write 1000 or 1 instead of 1.000'],
    ['21,500', 'Write 21500 or 21,5 instead of 21,500'],
    ['1.125', 'Write 1125 or 1.1250 instead of 1.125'],
  ])('refuses %j, which reads two ways', (text, error) => {
    expect(parseTypedNumber(text)).toEqual({ error })
  })

  it.each(['1.000,5', '1,000.5', '1 000', "1'000", '1,000,000', '8..5'])(
    'refuses %j and asks for no thousands marks',
    (text) => {
      expect(parseTypedNumber(text)).toEqual({ error: MARKS })
    },
  )

  it.each(['', ' ', 'abc', '8a', '1e3', '-', ',', '.', '9'.repeat(400)])(
    'refuses %j as no number',
    (text) => {
      expect(parseTypedNumber(text)).toEqual({ error: NOT_A_NUMBER })
    },
  )
})

describe('boxText', () => {
  it.each([82.5, 1000, 0.125, 11.18, 1234.567])('writes %d as it is', (value) => {
    expect(boxText(value)).toBe(String(value))
  })

  it.each([1.125, 12.375])('writes %d so that it reads back as itself', (value) => {
    expect(parseTypedNumber(boxText(value))).toEqual({ value })
  })
})

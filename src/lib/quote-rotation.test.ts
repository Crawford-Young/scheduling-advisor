import { describe, expect, it } from 'vitest'
import {
  SEED_RANGE,
  newSeed,
  nextRotation,
  parseRotation,
  rotationIndex,
  rotationOrder,
  startRotation,
  type QuoteRotation,
} from './quote-rotation'

const LENGTH = 12
const SEED = 1234
const OTHER_SEED = 98765
const CYCLES_TO_CHECK = 6

function walk(rotation: QuoteRotation, length: number, steps: number): number[] {
  const seen: number[] = []
  let current = rotation
  for (let step = 0; step < steps; step += 1) {
    seen.push(rotationIndex(current, length))
    current = nextRotation(current, length)
  }
  return seen
}

describe('rotationOrder', () => {
  it('is a permutation: every index exactly once', () => {
    const order = rotationOrder(LENGTH, SEED, 0)
    expect([...order].sort((a, b) => a - b)).toEqual(Array.from({ length: LENGTH }, (_, i) => i))
  })

  it('is the same for the same seed and cycle, so a session can resume it', () => {
    expect(rotationOrder(LENGTH, SEED, 2)).toEqual(rotationOrder(LENGTH, SEED, 2))
  })

  it('differs between seeds and between cycles', () => {
    expect(rotationOrder(LENGTH, SEED, 0)).not.toEqual(rotationOrder(LENGTH, OTHER_SEED, 0))
    expect(rotationOrder(LENGTH, SEED, 0)).not.toEqual(rotationOrder(LENGTH, SEED, 1))
  })

  it('handles an empty list and a single line', () => {
    expect(rotationOrder(0, SEED, 0)).toEqual([])
    expect(rotationOrder(1, SEED, 3)).toEqual([0])
  })
})

describe('nextRotation', () => {
  it('shows every line once before any repeats', () => {
    const firstCycle = walk(startRotation(SEED), LENGTH, LENGTH)
    expect(new Set(firstCycle).size).toBe(LENGTH)
  })

  it('reshuffles for the next cycle and never shows the same line twice in a row', () => {
    const seen = walk(startRotation(SEED), LENGTH, LENGTH * CYCLES_TO_CHECK)
    for (let cycle = 0; cycle < CYCLES_TO_CHECK; cycle += 1) {
      expect(new Set(seen.slice(cycle * LENGTH, (cycle + 1) * LENGTH)).size).toBe(LENGTH)
    }
    for (let step = 1; step < seen.length; step += 1) {
      expect(seen[step]).not.toBe(seen[step - 1])
    }
  })

  it('never repeats back to back across cycles for any seed', () => {
    for (let seed = 0; seed < LENGTH * LENGTH; seed += 1) {
      const seen = walk(startRotation(seed), LENGTH, LENGTH * 2)
      expect(seen[LENGTH]).not.toBe(seen[LENGTH - 1])
    }
  })

  it('alternates a two-line list', () => {
    expect(walk(startRotation(SEED), 2, 5)).toEqual([0, 1, 0, 1, 0])
  })

  it('starts each session somewhere else: different seeds open on different lines', () => {
    const starts = new Set(
      Array.from({ length: LENGTH }, (_, seed) => rotationIndex(startRotation(seed), LENGTH)),
    )
    expect(starts.size).toBeGreaterThan(1)
  })
})

describe('rotationIndex', () => {
  it('falls back to the first line of an empty list', () => {
    expect(rotationIndex(startRotation(SEED), 0)).toBe(0)
  })
})

describe('newSeed', () => {
  it('maps [0, 1) onto whole unsigned 32-bit seeds', () => {
    expect(newSeed(() => 0)).toBe(0)
    expect(newSeed(() => 0.5)).toBe(SEED_RANGE / 2)
    const top = newSeed(() => 1 - Number.EPSILON)
    expect(Number.isInteger(top)).toBe(true)
    expect(top).toBeLessThan(SEED_RANGE)
  })
})

describe('parseRotation', () => {
  it('reads back a stored rotation', () => {
    const rotation = { seed: SEED, cycle: 2, position: 5 }
    expect(parseRotation(JSON.stringify(rotation), LENGTH)).toEqual(rotation)
  })

  it('refuses anything that is not a whole, in-range rotation', () => {
    for (const raw of [
      null,
      '',
      'not json',
      'null',
      '[]',
      '{"seed":1,"cycle":0}',
      '{"seed":"1","cycle":0,"position":0}',
      '{"seed":1.5,"cycle":0,"position":0}',
      '{"seed":-1,"cycle":0,"position":0}',
      '{"seed":1,"cycle":-1,"position":0}',
      `{"seed":1,"cycle":0,"position":${LENGTH}}`,
    ]) {
      expect(parseRotation(raw, LENGTH), String(raw)).toBeNull()
    }
  })
})

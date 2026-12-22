import { describe, expect, it } from 'vitest'
import { stopAfterCappedStep } from './step-cap'

function stepsFinishing(...reasons: readonly string[]) {
  return { steps: reasons.map((finishReason) => ({ finishReason })) } as unknown as Parameters<
    typeof stopAfterCappedStep
  >[0]
}

describe('stopAfterCappedStep', () => {
  it('stops after a step that hit the output cap', () => {
    expect(stopAfterCappedStep(stepsFinishing('tool-calls', 'length'))).toBe(true)
  })

  it.each([[['tool-calls']], [['length', 'tool-calls']], [[]]])(
    'does not stop after steps finishing %j',
    (reasons) => {
      expect(stopAfterCappedStep(stepsFinishing(...reasons))).toBe(false)
    },
  )
})

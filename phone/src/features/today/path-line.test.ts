import type { StepState } from '@/pure/today'
import { nodeCentreX, nodeSize, pathLines, type RowBox } from './path-line'

const step = (id: string, state: StepState): { id: string; state: StepState } => ({ id, state })

/** Rows of 100, one under the other. */
const boxes = (...ids: string[]): Record<string, RowBox> =>
  Object.fromEntries(ids.map((id, i) => [id, { y: i * 100, height: 100 }]))

describe('the nodes', () => {
  it('stand in two columns, one row left and the next one right', () => {
    expect([0, 1, 2, 3].map(nodeCentreX)).toEqual([34, 56, 34, 56])
  })

  it('are larger for the next step', () => {
    expect(nodeSize('next')).toBe(68)
    expect((['done', 'later', 'missed', 'skipped'] as const).map(nodeSize)).toEqual([
      56, 56, 56, 56,
    ])
  })
})

describe('pathLines', () => {
  it('joins the middles of the rows, whatever their heights', () => {
    const lines = pathLines([step('a', 'done'), step('b', 'next')], {
      a: { y: 0, height: 80 },
      b: { y: 80, height: 160 },
    })

    expect(lines).toEqual([{ id: 'b', d: 'M34,40 C34,100 56,100 56,160', solid: true }])
  })

  it.each([
    ['done', 'done', true],
    ['done', 'next', true],
    ['done', 'later', false],
    ['done', 'missed', false],
    ['done', 'skipped', false],
    ['next', 'later', false],
    ['missed', 'next', false],
    ['missed', 'done', false],
    ['skipped', 'next', false],
  ] as const)('from %s to %s is solid: %s', (from, to, solid) => {
    const [line] = pathLines([step('a', from), step('b', to)], boxes('a', 'b'))

    expect(line?.solid).toBe(solid)
  })

  it('leaves out a line until both its rows are measured', () => {
    const steps = [step('a', 'done'), step('b', 'next'), step('c', 'later')]

    expect(pathLines(steps, {})).toEqual([])
    expect(pathLines(steps, boxes('a', 'b')).map((line) => line.id)).toEqual(['b'])
  })

  it('has no line for one step', () => {
    expect(pathLines([step('a', 'next')], boxes('a'))).toEqual([])
  })
})

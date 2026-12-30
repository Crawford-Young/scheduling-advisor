// Where the nodes of the habit path stand, and the lines between them.

import type { StepState } from '@/pure/today'

const LEFT_COLUMN_X = 34
const RIGHT_COLUMN_X = 56
const NODE_SIZE = 56
const NEXT_NODE_SIZE = 68

/** A row of the path as it was laid out. */
export interface RowBox {
  readonly y: number
  readonly height: number
}

export interface PathLine {
  /** The id of the step it leads to. */
  readonly id: string
  readonly d: string
  /** Solid behind the person, dotted ahead. */
  readonly solid: boolean
}

interface PathStep {
  readonly id: string
  readonly state: StepState
}

export function nodeCentreX(index: number): number {
  return index % 2 === 0 ? LEFT_COLUMN_X : RIGHT_COLUMN_X
}

export function nodeSize(state: StepState): number {
  return state === 'next' ? NEXT_NODE_SIZE : NODE_SIZE
}

/** The lines between each step and the one after it, once both rows are measured. */
export function pathLines(
  steps: readonly PathStep[],
  boxes: Readonly<Record<string, RowBox>>,
): PathLine[] {
  return steps.flatMap(({ id, state }, index) => {
    const before = steps[index - 1]
    const box = boxes[id]
    const boxBefore = before && boxes[before.id]
    if (!before || !box || !boxBefore) return []
    const [fromX, toX] = [nodeCentreX(index - 1), nodeCentreX(index)]
    const fromY = boxBefore.y + boxBefore.height / 2
    const toY = box.y + box.height / 2
    const midY = (fromY + toY) / 2
    return [
      {
        id,
        d: `M${fromX},${fromY} C${fromX},${midY} ${toX},${midY} ${toX},${toY}`,
        solid: before.state === 'done' && (state === 'done' || state === 'next'),
      },
    ]
  })
}

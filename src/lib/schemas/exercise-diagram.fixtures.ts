import type { ExerciseDiagram } from '@/lib/schemas/exercise-diagram'

// Test fixture: hand-written sample diagrams on the fixed 100×100 view box (y grows downward).
// Tests parse and render them; QA uses them to picture the session page.

export const PULL_UP_DIAGRAM: ExerciseDiagram = {
  alt: 'A figure hanging from a bar, pulling the chest up toward it',
  shapes: [
    { kind: 'line', x1: 15, y1: 12, x2: 85, y2: 12 },
    { kind: 'circle', cx: 50, cy: 22, r: 6 },
    {
      kind: 'polyline',
      points: [
        [38, 12],
        [36, 24],
        [44, 30],
      ],
      emphasis: true,
    },
    {
      kind: 'polyline',
      points: [
        [62, 12],
        [64, 24],
        [56, 30],
      ],
      emphasis: true,
    },
    { kind: 'line', x1: 44, y1: 30, x2: 56, y2: 30 },
    { kind: 'line', x1: 50, y1: 28, x2: 50, y2: 58 },
    {
      kind: 'polyline',
      points: [
        [50, 58],
        [46, 76],
        [48, 92],
      ],
    },
    {
      kind: 'polyline',
      points: [
        [50, 58],
        [54, 76],
        [52, 92],
      ],
    },
    { kind: 'arrow', x1: 80, y1: 70, x2: 80, y2: 40, emphasis: true },
    { kind: 'label', x: 4, y: 97, text: 'Chest to bar' },
  ],
}

export const PUSH_UP_DIAGRAM: ExerciseDiagram = {
  alt: 'A figure in a straight plank on the floor, pressing up through bent arms',
  shapes: [
    { kind: 'line', x1: 5, y1: 85, x2: 95, y2: 85 },
    { kind: 'circle', cx: 22, cy: 58, r: 5 },
    { kind: 'line', x1: 30, y1: 62, x2: 85, y2: 82 },
    {
      kind: 'polyline',
      points: [
        [30, 62],
        [33, 73],
        [30, 84],
      ],
      emphasis: true,
    },
    { kind: 'arrow', x1: 12, y1: 82, x2: 12, y2: 62, emphasis: true },
    { kind: 'label', x: 40, y: 96, text: 'Body straight' },
  ],
}

export const SIDE_PLANK_DIAGRAM: ExerciseDiagram = {
  alt: 'A figure on one forearm, body in a straight line from head to feet, hips lifted',
  shapes: [
    { kind: 'line', x1: 5, y1: 88, x2: 95, y2: 88 },
    { kind: 'circle', cx: 18, cy: 58, r: 5 },
    { kind: 'line', x1: 22, y1: 87, x2: 34, y2: 87 },
    { kind: 'line', x1: 24, y1: 87, x2: 24, y2: 64 },
    { kind: 'line', x1: 24, y1: 64, x2: 88, y2: 86, emphasis: true },
    { kind: 'line', x1: 24, y1: 64, x2: 30, y2: 40 },
    { kind: 'arrow', x1: 60, y1: 72, x2: 60, y2: 58, emphasis: true },
    { kind: 'label', x: 64, y: 58, text: 'Hips up' },
  ],
}

export const SQUAT_DIAGRAM: ExerciseDiagram = {
  alt: 'A figure sitting back into a squat, arms reaching forward, heels down',
  shapes: [
    { kind: 'label', x: 4, y: 8, text: 'Knees over toes' },
    { kind: 'circle', cx: 40, cy: 18, r: 6 },
    { kind: 'line', x1: 42, y1: 25, x2: 50, y2: 52 },
    { kind: 'line', x1: 44, y1: 32, x2: 72, y2: 36 },
    { kind: 'line', x1: 50, y1: 52, x2: 70, y2: 58, emphasis: true },
    { kind: 'line', x1: 70, y1: 58, x2: 62, y2: 90 },
    { kind: 'line', x1: 56, y1: 90, x2: 74, y2: 90 },
    { kind: 'arrow', x1: 28, y1: 32, x2: 28, y2: 58, emphasis: true },
    { kind: 'line', x1: 5, y1: 92, x2: 95, y2: 92 },
  ],
}

export const SAMPLE_DIAGRAMS: Readonly<Record<string, ExerciseDiagram>> = {
  'Pull-up': PULL_UP_DIAGRAM,
  'Push-up': PUSH_UP_DIAGRAM,
  'Side plank': SIDE_PLANK_DIAGRAM,
  Squat: SQUAT_DIAGRAM,
}

/** Made-up plans and drawings for the demo. */
import type { Diagram, Plan, PlanItem } from '@/pure/types'

const standing: Diagram = {
  alt: 'Standing, arms reaching up',
  shapes: [
    { kind: 'circle', cx: 50, cy: 22, r: 8 },
    { kind: 'line', x1: 50, y1: 30, x2: 50, y2: 62 },
    { kind: 'line', x1: 50, y1: 62, x2: 40, y2: 90 },
    { kind: 'line', x1: 50, y1: 62, x2: 60, y2: 90 },
    { kind: 'arrow', x1: 50, y1: 38, x2: 34, y2: 12, emphasis: true },
    { kind: 'arrow', x1: 50, y1: 38, x2: 66, y2: 12, emphasis: true },
    { kind: 'line', x1: 15, y1: 92, x2: 85, y2: 92 },
  ],
}

const squat: Diagram = {
  alt: 'Squat, hips back',
  shapes: [
    { kind: 'circle', cx: 58, cy: 28, r: 8 },
    {
      kind: 'polyline',
      points: [
        [55, 36],
        [38, 60],
        [64, 66],
        [56, 90],
      ],
      emphasis: true,
    },
    { kind: 'line', x1: 50, y1: 45, x2: 78, y2: 48 },
    { kind: 'rect', x: 20, y: 92, width: 60, height: 3 },
    { kind: 'label', x: 8, y: 16, text: 'Hips back' },
  ],
}

const sidePlank: Diagram = {
  alt: 'Side plank on one forearm',
  shapes: [
    { kind: 'circle', cx: 78, cy: 44, r: 7 },
    { kind: 'line', x1: 14, y1: 82, x2: 72, y2: 52, emphasis: true },
    { kind: 'line', x1: 70, y1: 54, x2: 70, y2: 82 },
    { kind: 'ellipse', cx: 46, cy: 88, rx: 40, ry: 4 },
  ],
}

const strengthItems: readonly PlanItem[] = [
  {
    id: 'warm-up',
    name: 'Warm up',
    dose: { kind: 'duration', minutes: 5, effort: 'easy' },
    cues: ['March on the spot and swing your arms'],
    diagram: standing,
  },
  {
    id: 'squat',
    name: 'Squat',
    dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 10, restSec: 90, weight: '10 kg' },
    cues: ['Weight through the middle of your feet', 'Stand all the way up'],
    diagram: squat,
  },
  {
    id: 'side-plank',
    name: 'Side plank',
    dose: { kind: 'hold', holds: 3, holdSec: 20, restSec: 30, perSide: true },
    cues: ['Keep your hips up'],
    diagram: sidePlank,
  },
  {
    id: 'intervals',
    name: 'Step ups',
    dose: {
      kind: 'intervals',
      rounds: 6,
      workSec: 30,
      restSec: 30,
      workEffort: 'quick',
      restEffort: 'slow',
    },
    cues: ['Use a low, steady step'],
  },
  {
    id: 'circuit',
    name: 'Finisher',
    dose: {
      kind: 'circuit',
      rounds: 2,
      restSec: 60,
      parts: [
        {
          id: 'push-up',
          name: 'Push up',
          dose: { kind: 'sets', sets: 1, repsMin: 6, repsMax: 10, restSec: 0 },
        },
        { id: 'plank', name: 'Plank', dose: { kind: 'hold', holds: 1, holdSec: 30 } },
      ],
    },
    cues: ['Move from one part to the next without a break'],
  },
]

export const STRENGTH_PLAN: Plan = {
  routes: [
    { id: 'full', name: 'Full', items: strengthItems },
    {
      id: 'short',
      name: 'Short',
      items: [
        {
          id: 'lunge',
          name: 'Lunge',
          dose: { kind: 'sets', sets: 2, repsMin: 8, repsMax: 8, restSec: 60, perSide: true },
          cues: ['Take a long step'],
        },
        {
          id: 'bridge',
          name: 'Hip bridge',
          dose: { kind: 'hold', holds: 3, holdSec: 30, restSec: 20 },
          cues: ['Squeeze at the top'],
        },
      ],
    },
  ],
}

export const STRETCH_PLAN: Plan = {
  routes: [
    {
      id: 'morning',
      name: 'Morning',
      items: [
        {
          id: 'reach',
          name: 'Tall reach',
          dose: { kind: 'duration', minutes: 2 },
          cues: ['Breathe out as you reach'],
          diagram: standing,
        },
        {
          id: 'calf',
          name: 'Calf stretch',
          dose: { kind: 'hold', holds: 2, holdSec: 30, perSide: true },
          cues: ['Keep your back heel down'],
        },
      ],
    },
  ],
}

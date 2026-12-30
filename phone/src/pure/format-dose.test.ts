import { formatDose, formatItemCount, formatSeconds, formatSpan } from './format-dose'

describe('formatSeconds', () => {
  it('renders under a minute as seconds', () => {
    expect(formatSeconds(30)).toBe('30 s')
    expect(formatSeconds(59)).toBe('59 s')
  })

  it('renders whole minutes as minutes only', () => {
    expect(formatSeconds(60)).toBe('1 min')
    expect(formatSeconds(120)).toBe('2 min')
  })

  it('renders mixed minutes and seconds', () => {
    expect(formatSeconds(90)).toBe('1 min 30 s')
    expect(formatSeconds(125)).toBe('2 min 5 s')
  })
})

describe('formatDose — sets', () => {
  it('renders a rep range with rest', () => {
    expect(formatDose({ kind: 'sets', sets: 3, repsMin: 5, repsMax: 8, restSec: 90 })).toBe(
      '3 sets of 5 to 8, rest 90 s',
    )
  })

  it('switches a long rest to minutes', () => {
    expect(formatDose({ kind: 'sets', sets: 5, repsMin: 3, repsMax: 3, restSec: 180 })).toBe(
      '5 sets of 3, rest 3 min',
    )
  })

  it('renders a fixed rep count and omits a zero rest', () => {
    expect(formatDose({ kind: 'sets', sets: 2, repsMin: 15, repsMax: 15, restSec: 0 })).toBe(
      '2 sets of 15',
    )
  })

  it('uses the singular for one set', () => {
    expect(formatDose({ kind: 'sets', sets: 1, repsMin: 10, repsMax: 10, restSec: 45 })).toBe(
      '1 set of 10, rest 45 s',
    )
  })

  it('adds each side, then the weight, before the rest', () => {
    expect(
      formatDose({
        kind: 'sets',
        sets: 3,
        repsMin: 8,
        repsMax: 12,
        restSec: 60,
        weight: '25 lb',
        perSide: true,
      }),
    ).toBe('3 sets of 8 to 12 each side at 25 lb, rest 60 s')
  })
})

describe('formatDose — hold', () => {
  it('renders plural holds', () => {
    expect(formatDose({ kind: 'hold', holds: 3, holdSec: 30 })).toBe('3 holds of 30 s')
  })

  it('renders a single hold in minutes', () => {
    expect(formatDose({ kind: 'hold', holds: 1, holdSec: 120 })).toBe('1 hold of 2 min')
  })

  it('adds each side and a positive rest', () => {
    expect(formatDose({ kind: 'hold', holds: 2, holdSec: 45, restSec: 20, perSide: true })).toBe(
      '2 holds of 45 s each side, rest 20 s',
    )
  })

  it('omits a zero rest', () => {
    expect(formatDose({ kind: 'hold', holds: 2, holdSec: 45, restSec: 0 })).toBe('2 holds of 45 s')
  })
})

describe('formatDose — duration', () => {
  it('renders whole minutes', () => {
    expect(formatDose({ kind: 'duration', minutes: 30 })).toBe('30 min')
  })

  it('renders fractional minutes through seconds', () => {
    expect(formatDose({ kind: 'duration', minutes: 1.5 })).toBe('1 min 30 s')
    expect(formatDose({ kind: 'duration', minutes: 0.5 })).toBe('30 s')
  })

  it('adds each side and the effort', () => {
    expect(formatDose({ kind: 'duration', minutes: 2, effort: 'easy pace', perSide: true })).toBe(
      '2 min each side at easy pace',
    )
  })
})

describe('formatDose — intervals', () => {
  it('uses the effort words when present', () => {
    expect(
      formatDose({
        kind: 'intervals',
        rounds: 8,
        workSec: 30,
        restSec: 90,
        workEffort: 'hard',
        restEffort: 'easy',
      }),
    ).toBe('8 rounds: 30 s hard, 90 s easy')
  })

  it('falls back to work and rest', () => {
    expect(formatDose({ kind: 'intervals', rounds: 4, workSec: 20, restSec: 10 })).toBe(
      '4 rounds: 20 s work, 10 s rest',
    )
  })

  it('omits a zero rest and uses the singular for one round', () => {
    expect(formatDose({ kind: 'intervals', rounds: 1, workSec: 60, restSec: 0 })).toBe(
      '1 round: 60 s work',
    )
  })

  it('switches long segments to minutes', () => {
    expect(formatDose({ kind: 'intervals', rounds: 3, workSec: 150, restSec: 120 })).toBe(
      '3 rounds: 2 min 30 s work, 2 min rest',
    )
  })

  it('adds each side after the rounds', () => {
    expect(
      formatDose({ kind: 'intervals', rounds: 2, workSec: 30, restSec: 15, perSide: true }),
    ).toBe('2 rounds each side: 30 s work, 15 s rest')
  })
})

describe('formatDose — circuit', () => {
  const parts = [
    {
      id: 'p1',
      name: 'Burpee',
      dose: { kind: 'sets', sets: 1, repsMin: 10, repsMax: 10, restSec: 0 },
    },
  ] as const

  it('renders rounds and the between-round rest', () => {
    expect(formatDose({ kind: 'circuit', rounds: 3, parts: [...parts], restSec: 60 })).toBe(
      '3 rounds, rest 60 s',
    )
  })

  it('omits a missing rest and uses the singular for one round', () => {
    expect(formatDose({ kind: 'circuit', rounds: 1, parts: [...parts] })).toBe('1 round')
  })

  it('adds each side after the rounds', () => {
    expect(
      formatDose({ kind: 'circuit', rounds: 2, parts: [...parts], restSec: 30, perSide: true }),
    ).toBe('2 rounds each side, rest 30 s')
  })
})

describe('formatItemCount', () => {
  it('pluralises the item count', () => {
    expect(formatItemCount(1)).toBe('1 item')
    expect(formatItemCount(6)).toBe('6 items')
  })
})

describe('formatSpan', () => {
  it('reads as seconds below two minutes, then as minutes', () => {
    expect(formatSpan(119)).toBe('119 s')
    expect(formatSpan(120)).toBe('2 min')
  })
})

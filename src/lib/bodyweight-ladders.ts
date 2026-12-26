// The built-in bodyweight ladders: where a bodyweight sets item goes once every
// set reaches the top of its range, or back when it was badly missed
// (session-progression.ts). Pure data and lookups, client-safe. No name may
// sit on two rungs.

/** One move of a ladder, with the cues an item takes when it reaches it. */
export interface LadderRung {
  readonly name: string
  readonly cues: readonly string[]
}

/** Each ladder easiest first. */
export const BODYWEIGHT_LADDERS: readonly (readonly LadderRung[])[] = [
  [
    {
      name: 'Wall push-up',
      cues: ['Hands on the wall at chest height', 'Body in one straight line'],
    },
    {
      name: 'Incline push-up',
      cues: ['Hands on a sturdy bench or table', 'Chest to the edge, hips level'],
    },
    {
      name: 'Knee push-up',
      cues: ['Straight line from knees to head', 'Lower until your chest is near the floor'],
    },
    {
      name: 'Push-up',
      cues: ['Straight line from heels to head', 'Elbows about 45 degrees from your sides'],
    },
    {
      name: 'Close-grip push-up',
      cues: ['Hands under your chest, just inside shoulder width', 'Elbows close to your ribs'],
    },
    {
      name: 'Decline push-up',
      cues: ['Feet on a sturdy bench, hands on the floor', 'Keep your hips from sagging'],
    },
  ],
  [
    {
      name: 'Chair squat',
      cues: ['Sit back until you touch the chair', 'Stand up without using your hands'],
    },
    {
      name: 'Bodyweight squat',
      cues: ['Feet about shoulder width apart', 'Knees in line with your toes'],
    },
    {
      name: 'Pause squat',
      cues: ['Hold the bottom for 2 seconds', 'Stay tight, then stand up'],
    },
  ],
  [
    {
      name: 'Band-assisted pull-up',
      cues: ['Loop the band under a foot or knee', 'Pull your chest toward the bar'],
    },
    {
      name: 'Negative pull-up',
      cues: ['Start with your chin over the bar', 'Lower for 3 to 5 seconds'],
    },
    {
      name: 'Chin-up',
      cues: ['Palms facing you', 'Start each rep from straight arms'],
    },
    {
      name: 'Pull-up',
      cues: ['Palms facing away', 'Start each rep from straight arms'],
    },
  ],
  [
    {
      name: 'Incline row',
      cues: ['Bar at about chest height, body leaning back', 'Pull your chest to the bar'],
    },
    {
      name: 'Inverted row',
      cues: ['Bar at about hip height, heels on the floor', 'Body in one straight line'],
    },
    {
      name: 'Feet-elevated row',
      cues: ['Feet on a sturdy bench, body level', 'Squeeze your shoulder blades at the top'],
    },
  ],
  [
    {
      name: 'Glute bridge',
      cues: ['Press through your heels', 'Straight line from knees to shoulders at the top'],
    },
    {
      name: 'Feet-elevated glute bridge',
      cues: ['Heels on a sturdy bench', 'Lift your hips without arching your back'],
    },
  ],
  [
    {
      name: 'Bench dip',
      cues: [
        'Hands on the bench edge, hips close to it',
        'Lower until your elbows are at 90 degrees',
      ],
    },
    {
      name: 'Parallel bar dip',
      cues: ['Shoulders down, away from your ears', 'Lower until your elbows are at 90 degrees'],
    },
  ],
]

/** A name without what does not tell two moves apart: case, hyphens, spaces, a plural "s". */
function normalizedName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[\s\-‐‑]/g, '')
    .replace(/s$/, '')
}

/** The rung `offset` places up (or down) from the move called `name`, when its ladder has one. */
function rungBeside(name: string, offset: number): LadderRung | undefined {
  const wanted = normalizedName(name)
  for (const ladder of BODYWEIGHT_LADDERS) {
    const at = ladder.findIndex((rung) => normalizedName(rung.name) === wanted)
    if (at !== -1) return ladder[at + offset]
  }
  return undefined
}

/** The rung after the move called `name`; undefined on a last rung or a move on no ladder. */
export function nextRung(name: string): LadderRung | undefined {
  return rungBeside(name, 1)
}

/** The rung before the move called `name`; undefined on a first rung or a move on no ladder. */
export function previousRung(name: string): LadderRung | undefined {
  return rungBeside(name, -1)
}

/** Whether two moves sit beside each other on one ladder. */
export function areNeighbours(a: string, b: string): boolean {
  const rung = rungBeside(a, 0)
  return rung !== undefined && [nextRung(b), previousRung(b)].includes(rung)
}

/** Whether `a` is further up the ladder of `b`; false for moves on no ladder, or on two. */
export function isHigherRung(a: string, b: string): boolean {
  const [high, low] = [normalizedName(a), normalizedName(b)]
  return BODYWEIGHT_LADDERS.some((ladder) => {
    const names = ladder.map((rung) => normalizedName(rung.name))
    return names.includes(low) && names.indexOf(high) > names.indexOf(low)
  })
}

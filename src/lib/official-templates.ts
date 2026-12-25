// Cybond's own event templates, shown on /templates/browse. Pure code constants,
// no table: like the built-in detail templates, each builds fresh blocks with
// fresh ids on every call. Notes and checklists only: never a link or an exercise
// block. Client-safe. Every one passes `createTemplateSchema`, so "Save to my
// templates" is a person's ordinary save (tests/unit/official-templates.test.ts).

import type { ChecklistBlock, NoteBlock } from '@/lib/schemas/detail-blocks'
import { ALL_DAY_TEMPLATE_DURATION_MINUTES } from '@/lib/event-templates'

export const OFFICIAL_TEMPLATE_GROUPS = ['Work', 'Study', 'Fitness', 'Home', 'Life'] as const
export type OfficialTemplateGroup = (typeof OFFICIAL_TEMPLATE_GROUPS)[number]

export type OfficialTemplateBlock = NoteBlock | ChecklistBlock

export interface OfficialTemplate {
  /** The value of `?template=` on /calendar. */
  readonly key: string
  readonly group: OfficialTemplateGroup
  readonly name: string
  readonly title: string
  readonly durationMinutes: number
  readonly allDay: boolean
  /** The group's event colour. */
  readonly color: string
  /** Gear names as GEAR_SUGGESTIONS spells them. */
  readonly needs: readonly string[]
  /** `shared` seeds every block's Shared flag (the user's shareDetailsByDefault). */
  readonly build: (shared?: boolean) => OfficialTemplateBlock[]
}

// Hidden from other people unless the caller seeds it shared (cybond-specs#8).
const DEFAULT_SHARED = false

// One of EVENT_COLORS for each group. Plain strings: `@/lib/ui` is a client module,
// and the calendar page reads these constants on the server.
const GROUP_COLORS: Readonly<Record<OfficialTemplateGroup, string>> = {
  Work: 'blue',
  Study: 'violet',
  Fitness: 'green',
  Home: 'amber',
  Life: 'rose',
}

type BuildBlock = (shared: boolean) => OfficialTemplateBlock

function newId(): string {
  return crypto.randomUUID()
}

function checklist(label: string, items: readonly string[]): BuildBlock {
  return (shared) => ({
    id: newId(),
    kind: 'checklist',
    label,
    items: items.map((text) => ({ id: newId(), text, done: false })),
    shared,
  })
}

function note(text: string): BuildBlock {
  return (shared) => ({ id: newId(), kind: 'note', text, shared })
}

interface TemplateSpec {
  readonly key: string
  readonly name: string
  /** The event's title, where it differs from the name. */
  readonly title?: string
  /** Null for an all-day event. */
  readonly minutes: number | null
  readonly needs?: readonly string[]
  readonly blocks: readonly BuildBlock[]
}

function template(
  group: OfficialTemplateGroup,
  { key, name, title = name, minutes, needs = [], blocks }: TemplateSpec,
): OfficialTemplate {
  return {
    key,
    group,
    name,
    title,
    durationMinutes: minutes ?? ALL_DAY_TEMPLATE_DURATION_MINUTES,
    allDay: minutes === null,
    color: GROUP_COLORS[group],
    needs,
    build: (shared = DEFAULT_SHARED) => blocks.map((block) => block(shared)),
  }
}

/** Every official template, group by group in OFFICIAL_TEMPLATE_GROUPS order. */
export const OFFICIAL_TEMPLATES: readonly OfficialTemplate[] = [
  template('Work', {
    key: 'team-meeting',
    name: 'Team meeting',
    minutes: 60,
    blocks: [
      checklist('Agenda', [
        'Wins since last time',
        'Blockers and who can help',
        'Decisions to make today',
        'Next steps, each with an owner',
      ]),
    ],
  }),
  template('Work', {
    key: 'one-on-one',
    name: 'One-on-one',
    minutes: 30,
    blocks: [
      checklist('Talk about', [
        "How it's going",
        "What's stuck",
        'Feedback, both ways',
        'Next steps before we meet again',
      ]),
    ],
  }),
  template('Work', {
    key: 'deep-work-block',
    name: 'Deep work block',
    minutes: 90,
    blocks: [
      checklist('Before you start', [
        'Pick the one result to finish',
        'Silence your phone',
        "Close tabs you don't need",
      ]),
    ],
  }),
  template('Work', {
    key: 'weekly-review',
    name: 'Weekly review',
    minutes: 45,
    blocks: [
      checklist('Review', [
        'Clear your inbox',
        'Look back at last week',
        'Look ahead two weeks',
        'Pick three priorities',
      ]),
    ],
  }),
  template('Study', {
    key: 'study-session',
    name: 'Study session',
    minutes: 60,
    blocks: [
      checklist('Plan', [
        'Pick one topic',
        'Study for 25 minutes',
        'Take a 5 minute break',
        'Study for another 25 minutes',
        'Write down what you recall without your notes',
      ]),
    ],
  }),
  template('Study', {
    key: 'exam-prep',
    name: 'Exam prep',
    minutes: 120,
    blocks: [
      checklist('Practice', [
        'Do a past paper with a timer',
        'Mark it honestly',
        'List your weak spots',
        'Redo the questions you missed',
      ]),
    ],
  }),
  template('Study', {
    key: 'assignment-work',
    name: 'Assignment work',
    minutes: 90,
    blocks: [
      checklist('Steps', [
        'Reread the brief',
        'Outline the main points',
        'Write a rough draft',
        'Check the draft against the brief',
      ]),
    ],
  }),
  template('Study', {
    key: 'reading-time',
    name: 'Reading time',
    minutes: 30,
    blocks: [note('What to read:\n\nOne thing worth keeping:')],
  }),
  template('Fitness', {
    key: 'treadmill-intervals',
    name: 'Treadmill intervals',
    minutes: 30,
    needs: ['Treadmill'],
    blocks: [
      checklist('Intervals', [
        'Warm up for 5 minutes at an easy pace',
        '8 rounds: 1 minute fast, 1 minute easy',
        'Cool down for 5 minutes',
      ]),
    ],
  }),
  template('Fitness', {
    key: 'dumbbell-full-body',
    name: 'Dumbbell full body',
    title: 'Full-body strength',
    minutes: 45,
    needs: ['Dumbbells'],
    blocks: [
      checklist('Circuit', [
        'Warm up for 5 minutes',
        'Goblet squat, 3 × 10',
        'Overhead press, 3 × 10',
        'Bent-over row, 3 × 10',
        'Romanian deadlift, 3 × 10',
        'Farmer carry, 3 × 30 seconds',
      ]),
      note('Weights used today:'),
    ],
  }),
  template('Fitness', {
    key: 'bodyweight-circuit',
    name: 'Bodyweight circuit',
    minutes: 30,
    blocks: [
      checklist('Do 3 rounds', [
        'Squats, 15',
        'Push-ups, 10',
        'Lunges, 10 each side',
        'Plank, 30 seconds',
        'Rest for 1 minute',
      ]),
    ],
  }),
  template('Fitness', {
    key: 'full-body-stretch',
    name: 'Full-body stretch',
    minutes: 20,
    needs: ['Yoga mat'],
    blocks: [
      checklist('Hold each for 30 seconds, twice', [
        'Hips',
        'Hamstrings',
        'Back',
        'Chest',
        'Calves',
      ]),
    ],
  }),
  template('Home', {
    key: 'weekly-clean',
    name: 'Weekly clean',
    minutes: 90,
    blocks: [
      checklist('Rooms and jobs', [
        'Wipe down the kitchen',
        'Clean the bathroom',
        'Vacuum and mop the floors',
        'Change the bedding',
        'Take out the bins',
      ]),
    ],
  }),
  template('Home', {
    key: 'grocery-shop',
    name: 'Grocery shop',
    minutes: 60,
    blocks: [
      checklist('Before you go', [
        'Check the fridge and cupboards',
        'Plan the meals for the week',
        'Write the list',
        'Bring bags',
      ]),
    ],
  }),
  template('Home', {
    key: 'meal-prep',
    name: 'Meal prep',
    minutes: 120,
    blocks: [
      checklist('Steps', [
        'Pick two or three recipes',
        'Cook in batches',
        'Portion into containers',
        'Label with the date',
      ]),
    ],
  }),
  template('Home', {
    key: 'bills-and-budget',
    name: 'Bills and budget',
    minutes: 30,
    blocks: [
      checklist('Go through', [
        "Pay what's due",
        "Cancel subscriptions you don't use",
        'Compare what you spent with your budget',
      ]),
    ],
  }),
  template('Life', {
    key: 'doctors-visit',
    name: "Doctor's visit",
    minutes: 60,
    blocks: [
      checklist('Bring', ['ID and insurance card', 'List of medicines', 'Questions to ask']),
      note('What they said:'),
    ],
  }),
  template('Life', {
    key: 'dinner-with-friends',
    name: 'Dinner with friends',
    minutes: 120,
    blocks: [
      checklist('Before the day', [
        'Book a table',
        'Share the address and time',
        'Ask about diets and allergies',
      ]),
    ],
  }),
  template('Life', {
    key: 'birthday',
    name: 'Birthday',
    minutes: null,
    blocks: [checklist('To do', ['Write a card', 'Wrap the gift', 'Send a message or call'])],
  }),
  template('Life', {
    key: 'pack-for-a-trip',
    name: 'Pack for a trip',
    minutes: 45,
    blocks: [
      checklist('Pack', [
        'Passport or ID and tickets',
        'Chargers and adapters',
        'Clothes for each day',
        'Toiletries',
        'Medicines',
        'Lock doors and windows',
      ]),
    ],
  }),
]

/** The template a `?template=` value names, or null for anything else. */
export function officialTemplate(key: unknown): OfficialTemplate | null {
  return OFFICIAL_TEMPLATES.find((candidate) => candidate.key === key) ?? null
}

/**
 * Lower case without apostrophes, straight or curly, and "3 × 10" as "3x10":
 * "doctors" finds "Doctor's", and sets by reps are found however they are typed.
 */
function searchText(text: string): string {
  return text
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/×/g, 'x')
    .replace(/(\d)\s*x\s*(?=\d)/g, '$1x')
}

function blockText(block: OfficialTemplateBlock): string {
  if (block.kind === 'note') return block.text
  return [block.label, ...block.items.map((item) => item.text)].join('\n')
}

/** Whether every word of `query` is in the template's name, title, group, gear or block text. */
export function matchesOfficialTemplate(candidate: OfficialTemplate, query: string): boolean {
  const { name, title, group, needs, build } = candidate
  const text = searchText([name, title, group, ...needs, ...build().map(blockText)].join('\n'))
  return searchText(query)
    .split(/\s+/)
    .every((word) => text.includes(word))
}

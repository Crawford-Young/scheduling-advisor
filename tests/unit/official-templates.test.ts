import { describe, expect, it } from 'vitest'
import { ALL_DAY_TEMPLATE_DURATION_MINUTES, createTemplateSchema } from '@/lib/event-templates'
import { GEAR_SUGGESTIONS } from '@/lib/gear'
import { EVENT_COLORS } from '@/lib/ui'
import {
  OFFICIAL_TEMPLATES,
  OFFICIAL_TEMPLATE_GROUPS,
  matchesOfficialTemplate,
  officialTemplate,
} from '@/lib/official-templates'

const EXPECTED: readonly (readonly [string, string, number, readonly string[]])[] = [
  ['Work', 'Team meeting', 60, []],
  ['Work', 'One-on-one', 30, []],
  ['Work', 'Deep work block', 90, []],
  ['Work', 'Weekly review', 45, []],
  ['Study', 'Study session', 60, []],
  ['Study', 'Exam prep', 120, []],
  ['Study', 'Assignment work', 90, []],
  ['Study', 'Reading time', 30, []],
  ['Fitness', 'Treadmill intervals', 30, ['Treadmill']],
  ['Fitness', 'Dumbbell full body', 45, ['Dumbbells']],
  ['Fitness', 'Bodyweight circuit', 30, []],
  ['Fitness', 'Full-body stretch', 20, ['Yoga mat']],
  ['Home', 'Weekly clean', 90, []],
  ['Home', 'Grocery shop', 60, []],
  ['Home', 'Meal prep', 120, []],
  ['Home', 'Bills and budget', 30, []],
  ['Life', "Doctor's visit", 60, []],
  ['Life', 'Dinner with friends', 120, []],
  ['Life', 'Birthday', ALL_DAY_TEMPLATE_DURATION_MINUTES, []],
  ['Life', 'Pack for a trip', 45, []],
]

function named(name: string): (typeof OFFICIAL_TEMPLATES)[number] {
  const found = OFFICIAL_TEMPLATES.find((template) => template.name === name)
  if (found === undefined) throw new Error(`No official template named ${name}`)
  return found
}

function namesMatching(query: string): string[] {
  return OFFICIAL_TEMPLATES.filter((template) => matchesOfficialTemplate(template, query)).map(
    (template) => template.name,
  )
}

describe('official templates', () => {
  it('are the twenty, in order, with their group, length and gear', () => {
    expect(
      OFFICIAL_TEMPLATES.map((t) => [t.group, t.name, t.durationMinutes, [...t.needs]]),
    ).toEqual(EXPECTED)
  })

  it('have unique keys and names, and only Birthday is all day', () => {
    expect(new Set(OFFICIAL_TEMPLATES.map((t) => t.key)).size).toBe(OFFICIAL_TEMPLATES.length)
    expect(new Set(OFFICIAL_TEMPLATES.map((t) => t.name)).size).toBe(OFFICIAL_TEMPLATES.length)
    expect(OFFICIAL_TEMPLATES.filter((t) => t.allDay).map((t) => t.name)).toEqual(['Birthday'])
  })

  it('use one real event colour for each group, never the default', () => {
    const colors = OFFICIAL_TEMPLATE_GROUPS.map((group) => {
      const used = new Set(OFFICIAL_TEMPLATES.filter((t) => t.group === group).map((t) => t.color))
      expect(used.size).toBe(1)
      return [...used][0]
    })
    expect(new Set(colors).size).toBe(OFFICIAL_TEMPLATE_GROUPS.length)
    for (const color of colors) {
      expect(color).not.toBe('default')
      expect(EVENT_COLORS).toContain(color)
    }
  })

  it('name gear exactly as the gear suggestions do', () => {
    for (const need of OFFICIAL_TEMPLATES.flatMap((t) => t.needs)) {
      expect(Object.values(GEAR_SUGGESTIONS).flat()).toContain(need)
    }
  })

  it.each(OFFICIAL_TEMPLATES.map((t) => [t.name, t] as const))(
    '%s passes the schema a person’s own save uses, unchanged',
    (_name, { name, title, durationMinutes, allDay, color, needs, build }) => {
      const fields = { name, title, durationMinutes, allDay, color, needs, details: build() }
      expect(createTemplateSchema.parse(fields)).toEqual(fields)
    },
  )

  it.each(OFFICIAL_TEMPLATES.map((t) => [t.name, t] as const))(
    '%s holds only notes and checklists, every item unticked, hidden unless seeded shared',
    (_name, template) => {
      const blocks = template.build()
      expect(blocks.length).toBeGreaterThan(0)
      for (const block of blocks) {
        expect(['note', 'checklist']).toContain(block.kind)
        expect(block.shared).toBe(false)
        if (block.kind === 'checklist') expect(block.items.every((item) => !item.done)).toBe(true)
      }
      expect(template.build(true).every((block) => block.shared)).toBe(true)
    },
  )

  it('build fresh ids on every call', () => {
    const ids = (): string[] =>
      OFFICIAL_TEMPLATES.flatMap((t) =>
        t
          .build()
          .flatMap((b) => [b.id, ...(b.kind === 'checklist' ? b.items.map((i) => i.id) : [])]),
      )
    const all = [...ids(), ...ids()]
    expect(new Set(all).size).toBe(all.length)
  })
})

describe('officialTemplate', () => {
  it('finds a template by its key', () => {
    expect(officialTemplate('team-meeting')).toBe(named('Team meeting'))
  })

  it.each([undefined, '', 'nope', 'toString', ['team-meeting']])('ignores %j', (key) => {
    expect(officialTemplate(key)).toBeNull()
  })
})

describe('matchesOfficialTemplate', () => {
  it('matches everything for an empty or blank search', () => {
    expect(namesMatching('  ')).toHaveLength(OFFICIAL_TEMPLATES.length)
  })

  it('matches a name in any case, a title, and a group', () => {
    expect(namesMatching('TREADMILL')).toEqual(['Treadmill intervals'])
    expect(namesMatching('full-body strength')).toEqual(['Dumbbell full body'])
    expect(namesMatching('study')).toEqual(
      expect.arrayContaining(['Study session', 'Exam prep', 'Assignment work', 'Reading time']),
    )
  })

  it('matches the text of a checklist label, an item and a note', () => {
    expect(namesMatching('agenda')).toEqual(['Team meeting'])
    expect(namesMatching('passport')).toEqual(['Pack for a trip'])
    expect(namesMatching('worth keeping')).toEqual(['Reading time'])
  })

  it('needs every word, in any order, and finds none for an unknown one', () => {
    expect(namesMatching('body dumbbell')).toEqual(['Dumbbell full body'])
    expect(namesMatching('dumbbell passport')).toEqual([])
  })

  it('matches the gear a template needs', () => {
    expect(namesMatching('yoga mat')).toEqual(['Full-body stretch'])
  })

  it.each(["doctor's", 'doctor’s', 'doctors'])('ignores apostrophes, as in %s', (query) => {
    expect(namesMatching(query)).toEqual(["Doctor's visit"])
  })

  it.each(['3 × 10', '3 x 10', '3x10', '3 X 10'])('finds sets by reps typed as %s', (query) => {
    expect(namesMatching(query)).toEqual(namesMatching('3 × 10'))
    expect(namesMatching(query)).not.toEqual([])
  })

  it('keeps finding them while the sets are half typed', () => {
    expect(namesMatching('3 ×')).toEqual(expect.arrayContaining(namesMatching('3 × 10')))
  })
})

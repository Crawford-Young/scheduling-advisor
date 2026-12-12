import { describe, expect, it } from 'vitest'
import {
  GEAR_CAP_ERROR,
  GEAR_GROUPS,
  GEAR_GROUP_LABELS,
  GEAR_NAME_CHARACTERS_ERROR,
  GEAR_NAME_EMPTY_ERROR,
  GEAR_NAME_TOO_LONG_ERROR,
  GEAR_OTHER_LABEL,
  GEAR_SUGGESTIONS,
  MAX_GEAR_ITEMS,
  MAX_GEAR_NAME_LENGTH,
  addGearSchema,
  duplicateGearError,
  gearKey,
  gearSuggestionsForTitle,
  groupGear,
  normaliseGearName,
  removeGearSchema,
  suggestionsFor,
  type GroupedGearItem,
} from './gear'

const ID = '5b0c1f0e-7a55-4b57-9d63-0d3c2a6f1e11'

describe('caps and groups', () => {
  it('names five groups, each with a label', () => {
    expect(GEAR_GROUPS).toEqual(['workout', 'stretch', 'read', 'code', 'other'])
    expect(GEAR_GROUPS.map((group) => GEAR_GROUP_LABELS[group])).toEqual([
      'Workout',
      'Stretch',
      'Read',
      'Code',
      'Other',
    ])
  })

  it('caps a name at 40 characters and a list at 50 items', () => {
    expect(MAX_GEAR_NAME_LENGTH).toBe(40)
    expect(MAX_GEAR_ITEMS).toBe(50)
    expect(GEAR_CAP_ERROR).toBe('You can list up to 50 items')
  })
})

describe('normaliseGearName', () => {
  it('trims, collapses runs of spaces and keeps the case typed; the key is lower-cased', () => {
    expect(normaliseGearName('  Pull-Up   Bar ')).toEqual({
      name: 'Pull-Up Bar',
      nameKey: 'pull-up bar',
    })
  })

  it('applies NFKC, so full-width letters and a no-break space match their plain forms', () => {
    expect(normaliseGearName('Ｂｅｎｃｈ')).toEqual({ name: 'Bench', nameKey: 'bench' })
    expect(normaliseGearName('yoga mat')).toEqual({ name: 'yoga mat', nameKey: 'yoga mat' })
  })

  it('reads a typographic apostrophe as a plain one', () => {
    expect(normaliseGearName('Rower’s strap')).toEqual({
      name: "Rower's strap",
      nameKey: "rower's strap",
    })
    expect(normaliseGearName('Rower‘s strap')?.nameKey).toBe("rower's strap")
  })

  it("allows letters and digits that need no combining mark, and - ' & + . / ( )", () => {
    expect(normaliseGearName("2 kg plates (pair) - A&B + C. 1/2 O'Neil")?.name).toBe(
      "2 kg plates (pair) - A&B + C. 1/2 O'Neil",
    )
    expect(normaliseGearName('Vélo')).toEqual({ name: 'Vélo', nameKey: 'vélo' })
    expect(normaliseGearName('ダンベル')?.name).toBe('ダンベル')
  })

  // Pins what the allowlist does today: it has \p{L} and \p{N} but no \p{M}.
  // Widening it is a decision for every reader of a name, not a tidy-up.
  it.each([
    ['Devanagari vowel signs', 'योगा मैट'],
    ['Thai vowel and tone marks', 'เสื่อโยคะ'],
    ['Arabic with harakat', 'كِتاب'],
    ['a Latin letter with no precomposed form', 'ẹ̀kọ'],
  ])('refuses a name that keeps a combining mark after NFKC: %s', (_label, raw) => {
    expect(raw.normalize('NFKC')).toMatch(/\p{M}/u)
    expect(normaliseGearName(raw)).toBeNull()
    expect(addGearSchema.safeParse({ name: raw }).error?.issues[0]?.message).toBe(
      GEAR_NAME_CHARACTERS_ERROR,
    )
  })

  it('allows a mark that NFKC composes into its letter', () => {
    expect('Café'.normalize('NFKC')).not.toMatch(/\p{M}/u)
    expect(normaliseGearName('Café')).toEqual({ name: 'Café', nameKey: 'café' })
  })

  it.each([
    ['empty', ''],
    ['spaces only', '   '],
    ['a line break', 'pull-up\nbar'],
    ['a trailing line break', 'bench\n'],
    ['a carriage return', 'bench\r'],
    ['a tab', 'yoga\tmat'],
    ['a NUL', 'bench\u0000'],
    ['an opening angle bracket', '<bench'],
    ['a closing angle bracket', 'bench>'],
    ['an emoji', 'bike 🚲'],
    ['a zero-width joiner', 'ben‍ch'],
    ['a leading symbol', '-bench'],
    ['a leading bracket', '(bench)'],
    ['a quote mark', 'my "good" mat'],
    ['a semicolon', 'mat; rope'],
    ['a colon', 'note: mat'],
    ['41 characters', 'a'.repeat(MAX_GEAR_NAME_LENGTH + 1)],
  ])('refuses %s', (_label, raw) => {
    expect(normaliseGearName(raw)).toBeNull()
  })

  it('accepts exactly 40 characters, counted after cleaning', () => {
    const forty = 'a'.repeat(MAX_GEAR_NAME_LENGTH)
    expect(normaliseGearName(forty)?.name).toBe(forty)
    expect(normaliseGearName(`   ${forty}   `)?.name).toBe(forty)
  })

  it('refuses a name whose lower-cased key would pass the cap', () => {
    // İ (U+0130) lower-cases to two characters.
    expect(normaliseGearName('İ'.repeat(MAX_GEAR_NAME_LENGTH))).toBeNull()
    expect(normaliseGearName('İ'.repeat(MAX_GEAR_NAME_LENGTH / 2))).not.toBeNull()
  })

  it('counts characters as Postgres does, not UTF-16 units', () => {
    // 𠀀 (U+20000) is one letter and two UTF-16 units.
    const forty = '𠀀'.repeat(MAX_GEAR_NAME_LENGTH)
    expect(normaliseGearName(forty)?.name).toBe(forty)
    expect(normaliseGearName(`${forty}𠀀`)).toBeNull()
  })

  it('gearKey is the lower-cased form the table stores as name_key', () => {
    expect(gearKey('Pull-Up Bar')).toBe('pull-up bar')
  })
})

describe('addGearSchema', () => {
  const SERIES_ID = '0d9a3e52-4c1b-4f7e-9a51-6f2b8c3d4e5f'

  it('returns the cleaned name and its key, filed under no series when none is sent', () => {
    expect(addGearSchema.parse({ name: '  Pull-Up   Bar ' })).toEqual({
      name: 'Pull-Up Bar',
      nameKey: 'pull-up bar',
      seriesId: null,
    })
  })

  it('carries the series an item is added to; null means Other', () => {
    expect(addGearSchema.parse({ name: 'Bench', seriesId: SERIES_ID })).toEqual({
      name: 'Bench',
      nameKey: 'bench',
      seriesId: SERIES_ID,
    })
    expect(addGearSchema.parse({ name: 'Bench', seriesId: null })).toEqual({
      name: 'Bench',
      nameKey: 'bench',
      seriesId: null,
    })
  })

  function messageFor(input: unknown): string | undefined {
    const parsed = addGearSchema.safeParse(input)
    return parsed.success ? undefined : parsed.error.issues[0]?.message
  }

  it('says which rule a name broke', () => {
    expect(messageFor({ name: '   ' })).toBe(GEAR_NAME_EMPTY_ERROR)
    expect(messageFor({ name: 'a'.repeat(41) })).toBe(GEAR_NAME_TOO_LONG_ERROR)
    expect(messageFor({ name: 'pull-up\nbar' })).toBe(GEAR_NAME_CHARACTERS_ERROR)
    expect(messageFor({ name: '<b>bench' })).toBe(GEAR_NAME_CHARACTERS_ERROR)
    expect(messageFor({ name: '-bench' })).toBe(GEAR_NAME_CHARACTERS_ERROR)
  })

  it('refuses a raw value far past the cap without cleaning it', () => {
    expect(messageFor({ name: ' '.repeat(500) })).toBe(GEAR_NAME_TOO_LONG_ERROR)
  })

  it.each([
    ['a missing name', { seriesId: SERIES_ID }],
    ['a series id that is not a uuid', { name: 'bench', seriesId: 'workout' }],
    ['a numeric series id', { name: 'bench', seriesId: 7 }],
    ['a group, which is no longer sent', { name: 'bench', group: 'workout' }],
    ['a non-string name', { name: 7 }],
    ['an extra key', { name: 'bench', userId: 'someone-else' }],
    ['a caller-supplied key', { name: 'bench', nameKey: 'other' }],
    ['null', null],
  ])('refuses %s', (_label, input) => {
    expect(addGearSchema.safeParse(input).success).toBe(false)
  })
})

describe('removeGearSchema', () => {
  it('takes a uuid id and nothing else', () => {
    expect(removeGearSchema.parse({ id: ID })).toEqual({ id: ID })
    expect(removeGearSchema.safeParse({ id: 'bench' }).success).toBe(false)
    expect(removeGearSchema.safeParse({ id: ID, userId: 'someone-else' }).success).toBe(false)
    expect(removeGearSchema.safeParse({}).success).toBe(false)
  })
})

describe('duplicateGearError', () => {
  it('names the section the item is already in', () => {
    expect(duplicateGearError('Morning lift')).toBe('Already in your gear, under Morning lift')
    expect(duplicateGearError(GEAR_OTHER_LABEL)).toBe('Already in your gear, under Other')
  })
})

describe('suggestions', () => {
  it('offers the starter items per group, none for Other', () => {
    expect(GEAR_SUGGESTIONS).toEqual({
      workout: [
        'Dumbbells',
        'Kettlebell',
        'Resistance bands',
        'Pull-up bar',
        'Bench',
        'Treadmill',
        'Bike',
      ],
      stretch: ['Yoga mat', 'Foam roller'],
      read: ['E-reader'],
      code: ['Desk', 'Laptop', 'Second monitor'],
      other: [],
    })
  })

  it('every suggestion is a valid name already in its clean form, unique across groups', () => {
    const all = GEAR_GROUPS.flatMap((group) => GEAR_SUGGESTIONS[group])
    for (const name of all) expect(normaliseGearName(name)?.name).toBe(name)
    expect(new Set(all.map(gearKey)).size).toBe(all.length)
  })

  it('drops a suggestion the person owns, in whichever group they put it', () => {
    expect(suggestionsFor('stretch', new Set())).toEqual(['Yoga mat', 'Foam roller'])
    expect(suggestionsFor('stretch', new Set(['yoga mat']))).toEqual(['Foam roller'])
    expect(suggestionsFor('other', new Set())).toEqual([])
  })

  it("offers a group's set to an activity titled as that group, ignoring case and outer spaces", () => {
    expect(gearSuggestionsForTitle('Workout')).toEqual(GEAR_SUGGESTIONS.workout)
    expect(gearSuggestionsForTitle('  stretch ')).toEqual(GEAR_SUGGESTIONS.stretch)
    expect(gearSuggestionsForTitle('\tREAD\n')).toEqual(GEAR_SUGGESTIONS.read)
    expect(gearSuggestionsForTitle('Code')).toEqual(GEAR_SUGGESTIONS.code)
  })

  it('offers nothing to any other title, Other and near misses included', () => {
    expect(gearSuggestionsForTitle('Other')).toEqual([])
    expect(gearSuggestionsForTitle('Workout plan')).toEqual([])
    expect(gearSuggestionsForTitle('Work out')).toEqual([])
    expect(gearSuggestionsForTitle('')).toEqual([])
  })
})

describe('groupGear', () => {
  const items: readonly GroupedGearItem[] = [
    { id: 'a', name: 'BENCH', group: 'other' },
    { id: 'b', name: 'Rope', group: 'workout' },
    { id: 'c', name: 'Kindle', group: 'read' },
    { id: 'd', name: 'Bands', group: 'workout' },
  ]

  it('returns every group in order with its label, owned items and open suggestions', () => {
    const groups = groupGear(items)
    expect(groups.map((group) => [group.group, group.label])).toEqual([
      ['workout', 'Workout'],
      ['stretch', 'Stretch'],
      ['read', 'Read'],
      ['code', 'Code'],
      ['other', 'Other'],
    ])
    expect(groups[0]?.items.map((item) => item.name)).toEqual(['Rope', 'Bands'])
    expect(groups[2]?.items.map((item) => item.name)).toEqual(['Kindle'])
    expect(groups[4]?.items.map((item) => item.name)).toEqual(['BENCH'])
  })

  it('an item owned under another group leaves the offer of the group that suggests it', () => {
    const workout = groupGear(items)[0]
    expect(workout?.suggestions).not.toContain('Bench')
    expect(workout?.suggestions).toContain('Dumbbells')
  })

  it('with nothing owned, every group is empty and every suggestion is offered', () => {
    const groups = groupGear([])
    expect(groups.every((group) => group.items.length === 0)).toBe(true)
    expect(groups.map((group) => group.suggestions)).toEqual(
      GEAR_GROUPS.map((group) => GEAR_SUGGESTIONS[group]),
    )
  })
})

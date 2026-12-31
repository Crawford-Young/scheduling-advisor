import { describe, expect, it } from 'vitest'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { openedPartNames, upcomingSharingQuestion } from './upcoming-sharing-line'

const note = (id: string): DetailBlock => ({ id, kind: 'note', text: 'Text', shared: true })

describe('upcomingSharingQuestion', () => {
  it.each([
    ['public', 'Also show 12 upcoming sessions to anyone who can open your profile?'],
    ['friends', 'Also show 12 upcoming sessions to friends?'],
    ['busy', 'Also show 12 upcoming sessions as busy time?'],
  ] as const)('says who sees them when the level opens to %s', (level, line) => {
    expect(upcomingSharingQuestion({ level, opensLevel: true, names: [], count: 12 })).toBe(line)
  })

  it('counts one, and leaves out a number it does not have', () => {
    const asked = { level: 'friends', opensLevel: true, names: [] } as const
    expect(upcomingSharingQuestion({ ...asked, count: 1 })).toBe(
      'Also show 1 upcoming session to friends?',
    )
    expect(upcomingSharingQuestion({ ...asked, count: null })).toBe(
      'Also show upcoming sessions to friends?',
    )
  })

  it('gives the most it can be about for a save that may take sessions out', () => {
    const asked = { level: 'friends', opensLevel: true, names: [], atMost: true } as const
    expect(upcomingSharingQuestion({ ...asked, count: 12 })).toBe(
      'Also show up to 12 upcoming sessions to friends?',
    )
    expect(upcomingSharingQuestion({ ...asked, count: 1 })).toBe(
      'Also show up to 1 upcoming session to friends?',
    )
    expect(upcomingSharingQuestion({ ...asked, count: null })).toBe(
      'Also show upcoming sessions to friends?',
    )
  })

  it('names the parts a switch shares', () => {
    const asked = { opensLevel: false, count: 3 } as const
    expect(upcomingSharingQuestion({ ...asked, level: 'friends', names: ['location'] })).toBe(
      'Also show the location of 3 upcoming sessions to friends?',
    )
    expect(
      upcomingSharingQuestion({
        ...asked,
        level: 'public',
        names: ['location', 'description', 'Note 1'],
      }),
    ).toBe(
      'Also show the location, description and Note 1 of 3 upcoming sessions to anyone who can open your profile?',
    )
  })

  it('names them beside a level that opens too', () => {
    const asked = { opensLevel: true, names: ['location', 'Note 1'], count: 3 } as const
    expect(upcomingSharingQuestion({ ...asked, level: 'friends' })).toBe(
      'Also show 3 upcoming sessions to friends, with the location and Note 1?',
    )
    expect(upcomingSharingQuestion({ ...asked, level: 'busy' })).toBe(
      'Also show 3 upcoming sessions as busy time, with Shared on for the location and Note 1?',
    )
  })

  it('says only that the switch goes on where the level shows no details', () => {
    expect(
      upcomingSharingQuestion({
        level: 'private',
        opensLevel: false,
        names: ['description'],
        count: null,
      }),
    ).toBe('Also turn on Shared for the description of upcoming sessions?')
  })
})

describe('openedPartNames', () => {
  it('names the switches, then the blocks as the editor names them', () => {
    expect(
      openedPartNames({ locationVisible: true, descriptionVisible: true, sharedBlockIds: ['b'] }, [
        note('a'),
        note('b'),
      ]),
    ).toEqual(['location', 'description', 'Note 2'])
    expect(openedPartNames({ visibility: 'friends' }, [note('a')])).toEqual([])
  })
})

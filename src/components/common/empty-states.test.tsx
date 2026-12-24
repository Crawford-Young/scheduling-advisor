import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { EntryList } from '@/components/goals/entry-list'
import { TargetChart } from '@/components/goals/target-chart'
import { IncomingRequestsList, OutgoingRequestsList } from '@/components/friends/request-lists'
import { FriendsList } from '@/components/friends/friends-list'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('@/server/actions/friends', () => ({}))
vi.mock('@/server/actions/measures', () => ({}))

// Each empty list draws the shared panel: a decorative icon over its headline.
describe('empty states', () => {
  it.each([
    ['friends', <FriendsList key="f" friends={[]} isFiltered={false} />, 'No friends yet.'],
    [
      'incoming requests',
      <IncomingRequestsList key="i" requests={[]} isFiltered={false} />,
      'No incoming requests.',
    ],
    [
      'sent requests',
      <OutgoingRequestsList key="o" requests={[]} isFiltered={false} />,
      'No sent requests.',
    ],
    ['a filtered list', <FriendsList key="m" friends={[]} isFiltered />, 'No matches.'],
    [
      'entries',
      <EntryList
        key="e"
        measure={{ id: 'm', name: 'Weight' } as never}
        today="2027-01-01"
        entries={[]}
        totalEntries={0}
      />,
      'No entries yet.',
    ],
    [
      'a chart',
      <TargetChart key="c" label="Weight" chart={{ points: [] } as never} />,
      'No entries to chart yet.',
    ],
  ])('shows an icon with the headline for %s', (_name, element, title) => {
    render(element)
    const icon = screen.getByText(title).previousElementSibling
    expect(icon?.tagName).toBe('svg')
    expect(icon).toHaveAttribute('aria-hidden', 'true')
  })
})

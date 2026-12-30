import { useState } from 'react'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { ProfileWeekView } from './profile-week-view'
import type { ProfileWeekEvent } from '@/server/queries/profile'

const replaceMock = vi.fn()
// Counts library mounts: the week view's key must remount it when weekStart changes.
const mountCount = vi.hoisted(() => ({ value: 0 }))
const browserZoneMock = vi.hoisted(() => vi.fn(() => 'UTC'))

vi.mock('@/lib/profile-hour-window', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/profile-hour-window')>()),
  browserTimeZone: browserZoneMock,
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: replaceMock }),
}))

vi.mock('@/lib/ui', () => ({
  WeekCalendarView: function WeekCalendarViewMock(props: Record<string, unknown>) {
    const [instance] = useState(() => ++mountCount.value)
    return (
      <div
        data-testid="week-calendar-view"
        data-instance={String(instance)}
        data-default-week-start={String(props.defaultWeekStart ?? '')}
        data-resync-token={String(props.resyncToken ?? '')}
        data-hour-start={String(props.hourStart ?? '')}
        data-hour-count={String(props.hourCount ?? '')}
        data-use24h={String(props.use24h ?? false)}
        data-has-event-edit={String('onEventEdit' in props)}
        data-has-event-delete={String('onEventDelete' in props)}
        data-has-event-toggle-complete={String('onEventToggleComplete' in props)}
        data-has-event-toggle-lock={String('onEventToggleLock' in props)}
        data-has-event-create={String('onEventCreate' in props)}
        data-has-event-move={String('onEventMove' in props)}
        data-has-event-resize={String('onEventResize' in props)}
        data-events={JSON.stringify(props.events ?? [])}
      >
        <button
          type="button"
          onClick={() =>
            (props.onWeekChange as ((week: string) => void) | undefined)?.('2026-07-26')
          }
        >
          trigger-week-change
        </button>
        <button
          type="button"
          onClick={() =>
            (props.onWeekChange as ((week: string) => void) | undefined)?.('2026-07-19')
          }
        >
          report-back-to-19
        </button>
        <button
          type="button"
          onClick={() =>
            (props.onWeekChange as ((week: string) => void) | undefined)?.('2026-08-02')
          }
        >
          report-02
        </button>
        {/* Each chip's popover body, rendered from the LIBRARY event (which
          carries no details), as the library does. */}
        {((props.events ?? []) as { id: string }[]).map((e) => (
          <div key={e.id} data-testid={`popover-${e.id}`}>
            {(props.renderEventPopover as ((ev: unknown) => React.ReactNode) | undefined)?.(e)}
          </div>
        ))}
      </div>
    )
  },
}))

const PUBLIC_EVENT: ProfileWeekEvent = {
  kind: 'public',
  id: 'evt-1',
  title: 'Team standup',
  startAt: new Date(2026, 6, 20, 9, 0, 0),
  endAt: new Date(2026, 6, 20, 9, 30, 0),
  allDay: false,
  color: 'blue',
  location: 'Room 4',
  description: 'daily sync',
  completed: false,
  details: [],
}

const BUSY_EVENT: ProfileWeekEvent = {
  kind: 'busy',
  id: 'evt-2',
  startAt: new Date(2026, 6, 21, 13, 0, 0),
  endAt: new Date(2026, 6, 21, 14, 0, 0),
}

describe('ProfileWeekView', () => {
  beforeEach(() => {
    replaceMock.mockClear()
    browserZoneMock.mockReturnValue('UTC')
  })

  it('threads defaultWeekStart and an 8am-6pm day to WeekCalendarView for an empty week', () => {
    render(<ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="UTC" />)

    const view = screen.getByTestId('week-calendar-view')
    expect(view).toHaveAttribute('data-default-week-start', '2026-07-19')
    expect(view).toHaveAttribute('data-hour-start', '8')
    expect(view).toHaveAttribute('data-hour-count', '10')
  })

  // The grid opens on the hours the week uses, not on empty night rows
  // (the full 24h put the first event below the fold at 375 and 1280).
  it('fits the hour window to the visible events, read in the browser zone', () => {
    browserZoneMock.mockReturnValue('America/Los_Angeles')
    const early: ProfileWeekEvent = {
      kind: 'busy',
      id: 'evt-early',
      // 13:00 UTC is 06:00 in Los Angeles (PDT, UTC-7).
      startAt: new Date('2026-07-21T13:00:00Z'),
      endAt: new Date('2026-07-21T13:30:00Z'),
    }
    render(
      <ProfileWeekView events={[early]} weekStart="2026-07-19" timeZone="America/Los_Angeles" />,
    )

    const view = screen.getByTestId('week-calendar-view')
    expect(view).toHaveAttribute('data-hour-start', '6')
    expect(view).toHaveAttribute('data-hour-count', '12')
  })

  // The library places chips in the browser zone; a cookie zone that differs
  // (or the UTC fallback) must not clip an evening event out of the rows.
  it('uses the browser zone over the prop zone when they differ', () => {
    browserZoneMock.mockReturnValue('America/Los_Angeles')
    const evening: ProfileWeekEvent = {
      kind: 'busy',
      id: 'evt-evening',
      // 03:00 UTC on the 8th is 19:00 on the 7th in Los Angeles (PST).
      startAt: new Date('2026-12-08T03:00:00Z'),
      endAt: new Date('2026-12-08T04:00:00Z'),
    }
    render(<ProfileWeekView events={[evening]} weekStart="2026-12-06" timeZone="UTC" />)

    const view = screen.getByTestId('week-calendar-view')
    expect(view).toHaveAttribute('data-hour-start', '8')
    expect(view).toHaveAttribute('data-hour-count', '12')
  })

  it('with nothing visible, says only that nothing is shared this week', () => {
    render(<ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="UTC" />)

    const cue = screen.getByTestId('profile-week-empty')
    expect(within(cue).getByText('Nothing shared this week')).toBeInTheDocument()
    // Neutral: it must not hint that hidden events exist.
    expect(cue.textContent).not.toMatch(/private|hidden|busy/i)
    // The week grid stays, so the viewer can still move between weeks.
    expect(screen.getByTestId('week-calendar-view')).toBeInTheDocument()
  })

  // Centred over the (read-only) grid instead of a muted line above it; it
  // sits outside the sideways scroller so it stays centred on a phone, and
  // lets pointer events through so nothing under it is blocked.
  it('centres the empty state over the grid without blocking it', () => {
    render(<ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="UTC" />)

    const overlay = screen.getByTestId('profile-week-empty').parentElement!
    expect(overlay).toHaveClass('pointer-events-none', 'absolute', 'justify-center')
    expect(overlay.closest('.overflow-x-auto')).toBeNull()
    expect(screen.getByTestId('profile-week-calendar')).toContainElement(overlay)
    // Placed by a fraction of the grid wrapper, not a pixel offset that
    // assumes the library header's height.
    expect(overlay.className).not.toMatch(/(^|\s)top-(\d+|\[[^\]]*\])(\s|$)/)
    expect(overlay.parentElement).toHaveClass('relative')
  })

  // A screen reader reaches the message before the empty grid, not after it.
  it('puts the empty state before the grid in reading order', () => {
    render(<ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="UTC" />)

    const cue = screen.getByTestId('profile-week-empty')
    const grid = screen.getByTestId('week-calendar-view')
    expect(cue.compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  // Earlier in the DOM paints beneath the grid's positioned lines unless the
  // overlay is lifted, and the grid's own z-indexed layers (now line, labels)
  // are kept in their own stacking context so they can't cover the card; the
  // wrapper is isolated too, so the lift never reaches the page's chrome.
  it('stacks the empty state above the grid without lifting it over the page', () => {
    render(<ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="UTC" />)

    const overlay = screen.getByTestId('profile-week-empty').parentElement!
    expect(overlay).toHaveClass('z-10')
    expect(screen.getByTestId('week-calendar-view').closest('.overflow-x-auto')).toHaveClass(
      'isolate',
    )
    expect(screen.getByTestId('profile-week-calendar')).toHaveClass('relative', 'isolate')
  })

  it('shows no empty cue when a busy block is visible', () => {
    render(<ProfileWeekView events={[BUSY_EVENT]} weekStart="2026-07-19" timeZone="UTC" />)

    expect(screen.queryByTestId('profile-week-empty')).not.toBeInTheDocument()
  })

  it('shows no empty cue when a public event is visible', () => {
    render(<ProfileWeekView events={[PUBLIC_EVENT]} weekStart="2026-07-19" timeZone="UTC" />)

    expect(screen.queryByTestId('profile-week-empty')).not.toBeInTheDocument()
  })

  it('gives each week and each zone its own resyncToken, so their events re-seed localEvents', () => {
    const tokenOf = (): string | undefined =>
      screen.getByTestId('week-calendar-view').dataset.resyncToken
    const { rerender } = render(
      <ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="UTC" />,
    )
    const first = tokenOf()
    // The zone refresh on a first load: the same week, its all-day events on other midnights.
    rerender(<ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="Europe/Paris" />)
    const zoned = tokenOf()
    rerender(<ProfileWeekView events={[]} weekStart="2026-07-26" timeZone="Europe/Paris" />)

    expect(new Set([first, zoned, tokenOf()]).size).toBe(3)
  })

  it('remounts the calendar when weekStart changes, so its seeded default week follows the prop', () => {
    // The tz cookie refresh brings a new week with the same mounted view; the library reads
    // defaultWeekStart once, so only a remount shows the new week.
    const { rerender } = render(
      <ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="UTC" />,
    )
    const first = screen.getByTestId('week-calendar-view').getAttribute('data-instance')

    rerender(<ProfileWeekView events={[]} weekStart="2026-07-26" timeZone="UTC" />)

    const view = screen.getByTestId('week-calendar-view')
    expect(view).toHaveAttribute('data-default-week-start', '2026-07-26')
    expect(view.getAttribute('data-instance')).not.toBe(first)
  })

  it('keeps the calendar mounted when weekStart follows the week the library just reported', async () => {
    // In-view nav: onWeekChange -> router.replace -> the page re-renders with the new weekStart.
    // The library already shows that week, so a remount would drop focus from its arrow buttons.
    const user = userEvent.setup()
    const { rerender } = render(
      <ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="UTC" />,
    )
    const first = screen.getByTestId('week-calendar-view').getAttribute('data-instance')

    await user.click(screen.getByRole('button', { name: 'trigger-week-change' }))
    rerender(<ProfileWeekView events={[]} weekStart="2026-07-26" timeZone="UTC" />)

    expect(screen.getByTestId('week-calendar-view').getAttribute('data-instance')).toBe(first)
    // A later change the library did not report (back/forward, tz refresh) still remounts.
    rerender(<ProfileWeekView events={[]} weekStart="2026-07-12" timeZone="UTC" />)
    const view = screen.getByTestId('week-calendar-view')
    expect(view).toHaveAttribute('data-default-week-start', '2026-07-12')
    expect(view.getAttribute('data-instance')).not.toBe(first)
  })

  it('keeps the calendar mounted through a fast double click whose props arrive one by one', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="UTC" />,
    )
    const first = screen.getByTestId('week-calendar-view').getAttribute('data-instance')

    await user.click(screen.getByRole('button', { name: 'trigger-week-change' }))
    await user.click(screen.getByRole('button', { name: 'report-02' }))
    rerender(<ProfileWeekView events={[]} weekStart="2026-07-26" timeZone="UTC" />)
    expect(screen.getByTestId('week-calendar-view').getAttribute('data-instance')).toBe(first)
    rerender(<ProfileWeekView events={[]} weekStart="2026-08-02" timeZone="UTC" />)
    expect(screen.getByTestId('week-calendar-view').getAttribute('data-instance')).toBe(first)
  })

  it('still remounts on an external change after a Next-then-Previous merged into no navigation', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="UTC" />,
    )
    const first = screen.getByTestId('week-calendar-view').getAttribute('data-instance')

    await user.click(screen.getByRole('button', { name: 'trigger-week-change' }))
    await user.click(screen.getByRole('button', { name: 'report-back-to-19' }))
    // The prop never moved (the two navigations merged), then something external lands on 26.
    rerender(<ProfileWeekView events={[]} weekStart="2026-07-26" timeZone="UTC" />)

    const view = screen.getByTestId('week-calendar-view')
    expect(view).toHaveAttribute('data-default-week-start', '2026-07-26')
    expect(view.getAttribute('data-instance')).not.toBe(first)
  })

  it('keeps the calendar mounted while weekStart stays the same', () => {
    const { rerender } = render(
      <ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="UTC" />,
    )
    const first = screen.getByTestId('week-calendar-view').getAttribute('data-instance')

    rerender(<ProfileWeekView events={[PUBLIC_EVENT]} weekStart="2026-07-19" timeZone="UTC" />)

    expect(screen.getByTestId('week-calendar-view').getAttribute('data-instance')).toBe(first)
  })

  it('wraps the week view in an overflow-x-auto scroller with a min-w guard', () => {
    render(<ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="UTC" />)

    const view = screen.getByTestId('week-calendar-view')
    const scroller = view.closest('.overflow-x-auto')
    expect(scroller).not.toBeNull()
    const guard = view.closest('[class*="min-w-"]')
    expect(guard).not.toBeNull()
    expect(scroller?.contains(guard)).toBe(true)
  })

  it("draws times in the viewer's 24-hour preference", () => {
    render(<ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="UTC" use24h />)

    expect(screen.getByTestId('week-calendar-view')).toHaveAttribute('data-use24h', 'true')
  })

  it('draws 12-hour times by default', () => {
    render(<ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="UTC" />)

    expect(screen.getByTestId('week-calendar-view')).toHaveAttribute('data-use24h', 'false')
  })

  it('passes no mutation handlers — genuinely read-only per the V1 lib gating', () => {
    render(<ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="UTC" />)

    const view = screen.getByTestId('week-calendar-view')
    expect(view).toHaveAttribute('data-has-event-edit', 'false')
    expect(view).toHaveAttribute('data-has-event-delete', 'false')
    expect(view).toHaveAttribute('data-has-event-toggle-complete', 'false')
    expect(view).toHaveAttribute('data-has-event-toggle-lock', 'false')
    expect(view).toHaveAttribute('data-has-event-create', 'false')
    expect(view).toHaveAttribute('data-has-event-move', 'false')
    expect(view).toHaveAttribute('data-has-event-resize', 'false')
  })

  it('maps a public event to a full library CalendarEvent', () => {
    render(<ProfileWeekView events={[PUBLIC_EVENT]} weekStart="2026-07-19" timeZone="UTC" />)

    const events: unknown = JSON.parse(
      screen.getByTestId('week-calendar-view').dataset.events ?? '[]',
    )
    expect(events).toEqual([
      {
        id: 'evt-1',
        title: 'Team standup',
        start: PUBLIC_EVENT.startAt.toISOString(),
        end: PUBLIC_EVENT.endAt.toISOString(),
        color: 'blue',
        allDay: false,
        location: 'Room 4',
        description: 'daily sync',
        completed: false,
        completable: false,
      },
    ])
  })

  it('draws an all-day event on the days the server sent', () => {
    const birthday: ProfileWeekEvent = {
      ...PUBLIC_EVENT,
      allDay: true,
      startAt: new Date(2026, 6, 20, 0, 0),
      endAt: new Date(2026, 6, 20, 23, 59),
    }
    render(<ProfileWeekView events={[birthday]} weekStart="2026-07-19" timeZone="UTC" />)

    const [drawn] = JSON.parse(screen.getByTestId('week-calendar-view').dataset.events ?? '[]')
    expect(drawn).toMatchObject({
      allDay: true,
      start: birthday.startAt.toISOString(),
      end: birthday.endAt.toISOString(),
    })
  })

  it('falls back to the default color swatch when a public event has no color', () => {
    render(
      <ProfileWeekView
        events={[{ ...PUBLIC_EVENT, color: null }]}
        weekStart="2026-07-19"
        timeZone="UTC"
      />,
    )

    const events: Array<{ color: string }> = JSON.parse(
      screen.getByTestId('week-calendar-view').dataset.events ?? '[]',
    )
    expect(events[0]?.color).toBe('default')
  })

  it('maps a busy event to a sanitized "Busy" chip with no title/location/description leak', () => {
    render(<ProfileWeekView events={[BUSY_EVENT]} weekStart="2026-07-19" timeZone="UTC" />)

    const events: unknown = JSON.parse(
      screen.getByTestId('week-calendar-view').dataset.events ?? '[]',
    )
    expect(events).toEqual([
      {
        id: 'evt-2',
        title: 'Busy',
        start: BUSY_EVENT.startAt.toISOString(),
        end: BUSY_EVENT.endAt.toISOString(),
        color: 'default',
        completable: false,
      },
    ])
  })

  // cybond-specs#2: a planned session's line on its chip is the owner's own.
  // A shared plan shows in the popover's shared blocks, never as that line.
  it('never carries a session line onto a public or busy chip', () => {
    const leaky = { ...PUBLIC_EVENT, subtitle: 'Squat, Row' } as ProfileWeekEvent
    const leakyBusy = { ...BUSY_EVENT, subtitle: 'Squat, Row' } as ProfileWeekEvent
    render(<ProfileWeekView events={[leaky, leakyBusy]} weekStart="2026-07-19" timeZone="UTC" />)

    const sent = screen.getByTestId('week-calendar-view').dataset.events ?? ''
    expect(JSON.parse(sent)).toHaveLength(2)
    expect(sent).not.toContain('subtitle')
    expect(sent).not.toContain('Squat')
  })

  // #674 C: a Google calendar colour is the owner's own: it is put on events
  // for their calendar page only, and this mapping is field by field, so even
  // a row that arrived carrying one never paints a friend's chip with it.
  it('never carries a colorHex onto a public or busy chip', () => {
    const leaky = { ...PUBLIC_EVENT, colorHex: '#0b8043' } as ProfileWeekEvent
    const leakyBusy = { ...BUSY_EVENT, colorHex: '#0b8043' } as ProfileWeekEvent
    render(<ProfileWeekView events={[leaky, leakyBusy]} weekStart="2026-07-19" timeZone="UTC" />)

    const sent = screen.getByTestId('week-calendar-view').dataset.events ?? ''
    expect(JSON.parse(sent)).toHaveLength(2)
    expect(sent).not.toContain('colorHex')
    expect(sent).not.toContain('#0b8043')
  })

  it('maps null location/description to undefined on a public event', () => {
    render(
      <ProfileWeekView
        events={[{ ...PUBLIC_EVENT, location: null, description: null }]}
        weekStart="2026-07-19"
        timeZone="UTC"
      />,
    )

    const events: Array<{ location?: string; description?: string }> = JSON.parse(
      screen.getByTestId('week-calendar-view').dataset.events ?? '[]',
    )
    expect(events[0]?.location).toBeUndefined()
    expect(events[0]?.description).toBeUndefined()
  })

  it('writes ?week= via router.replace inside a transition on week change, preserving other params', async () => {
    window.history.replaceState({}, '', '/u/ada?tab=week')
    const user = userEvent.setup()
    render(<ProfileWeekView events={[]} weekStart="2026-07-19" timeZone="UTC" />)

    await user.click(screen.getByRole('button', { name: 'trigger-week-change' }))

    expect(replaceMock).toHaveBeenCalledWith('?tab=week&week=2026-07-26', { scroll: false })
  })

  // cybond-specs#8: the popover shows the blocks the owner shared, from the
  // server-built shape keyed by event id.
  describe('popover shared blocks', () => {
    const SHARED: ProfileWeekEvent = {
      ...PUBLIC_EVENT,
      details: [
        { id: 'n1', kind: 'note', text: 'Bring a laptop' },
        { id: 'l1', kind: 'link', label: 'Agenda', url: 'https://docs.example.com/a' },
      ],
    }

    it('renders a public event’s shared blocks in its popover', () => {
      render(<ProfileWeekView events={[SHARED]} weekStart="2026-07-19" timeZone="UTC" />)
      const popover = screen.getByTestId('popover-evt-1')
      expect(within(popover).getByText('Bring a laptop')).toBeInTheDocument()
      expect(within(popover).getByRole('link', { name: /Agenda/ })).toHaveAttribute(
        'href',
        'https://docs.example.com/a',
      )
    })

    it('renders nothing extra for a public event with no shared blocks, or a busy one', () => {
      render(
        <ProfileWeekView
          events={[PUBLIC_EVENT, BUSY_EVENT]}
          weekStart="2026-07-19"
          timeZone="UTC"
        />,
      )
      expect(screen.getByTestId('popover-evt-1')).toBeEmptyDOMElement()
      expect(screen.getByTestId('popover-evt-2')).toBeEmptyDOMElement()
    })

    it('reads fresh blocks from new props without a resync token change', () => {
      const { rerender } = render(
        <ProfileWeekView events={[SHARED]} weekStart="2026-07-19" timeZone="UTC" />,
      )
      const token = screen.getByTestId('week-calendar-view').dataset.resyncToken
      rerender(
        <ProfileWeekView
          events={[{ ...SHARED, details: [{ id: 'n2', kind: 'note', text: 'Room moved' }] }]}
          weekStart="2026-07-19"
          timeZone="UTC"
        />,
      )
      expect(screen.getByTestId('week-calendar-view').dataset.resyncToken).toBe(token)
      const popover = screen.getByTestId('popover-evt-1')
      expect(within(popover).getByText('Room moved')).toBeInTheDocument()
      expect(within(popover).queryByText('Bring a laptop')).not.toBeInTheDocument()
    })
  })
})

describe('ProfileWeekView accessibility', () => {
  afterEach(() => vi.restoreAllMocks())

  // jsdom-level: the popover body is the mock's, and the heights are set by hand.
  it('has no axe violations with a scrolling shared plan in a popover', async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(900)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300)
    const event: ProfileWeekEvent = {
      ...PUBLIC_EVENT,
      details: [{ id: 'n1', kind: 'note', text: 'Meet at the north gate' }],
    }
    const { container } = render(
      <main>
        <ProfileWeekView events={[event]} weekStart="2026-07-19" timeZone="UTC" />
      </main>,
    )
    expect(screen.getByRole('region', { name: 'Shared details' })).toHaveAttribute('tabindex', '0')
    expect(await axe(container)).toHaveNoViolations()
  })
})

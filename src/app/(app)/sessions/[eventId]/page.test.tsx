import { render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import SessionPage from './page'

const authMock = vi.fn()
const getSessionForEventMock = vi.fn()
const getCalendarPrefsMock = vi.fn()
const getCheckInForEventMock = vi.fn()

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({
      children,
      enter,
      exit,
      default: defaultTransition,
    }: {
      readonly children: React.ReactNode
      readonly enter?: string
      readonly exit?: string
      readonly default?: string
    }) => (
      <div
        data-testid="view-transition"
        data-enter={enter}
        data-exit={exit}
        data-default={defaultTransition}
      >
        {children}
      </div>
    ),
  }
})

vi.mock('@/auth', () => ({ auth: () => authMock() }))

vi.mock('next/navigation', () => ({
  redirect: vi.fn(() => {
    throw new Error('REDIRECT')
  }),
  notFound: vi.fn(() => {
    throw new Error('NOT_FOUND')
  }),
}))

vi.mock('@/server/queries/sessions', () => ({
  getSessionForEvent: (...args: unknown[]) => getSessionForEventMock(...args),
}))

vi.mock('@/server/queries/check-ins', () => ({
  getCheckInForEvent: (...args: unknown[]) => getCheckInForEventMock(...args),
}))

vi.mock('@/server/queries/calendar-prefs', () => ({
  getCalendarPrefs: () => getCalendarPrefsMock(),
}))

const getEventGoalLabelsMock = vi.fn()
const getCheckInMeasuresMock = vi.fn()
vi.mock('@/server/queries/goals', () => ({
  getEventGoalLabels: (...args: unknown[]) => getEventGoalLabelsMock(...args),
  getCheckInMeasures: (...args: unknown[]) => getCheckInMeasuresMock(...args),
}))

vi.mock('@/lib/ui', () => ({
  StaggerReveal: ({
    children,
    className,
  }: {
    readonly children: React.ReactNode
    readonly className?: string
  }) => (
    <div data-testid="stagger-reveal" className={className}>
      {children}
    </div>
  ),
}))

vi.mock('@/components/sessions/session-breadcrumb', () => ({
  SessionBreadcrumb: ({ startAt, title }: { startAt: string | null; title: string }) => (
    <div data-testid="breadcrumb" data-start-at={startAt ?? ''} data-title={title} />
  ),
}))

vi.mock('@/components/sessions/session-when', () => ({
  SessionWhen: ({
    startAt,
    endAt,
    allDay,
    use24h,
  }: {
    startAt: string | null
    endAt: string | null
    allDay: boolean
    use24h: boolean
  }) => (
    <div
      data-testid="when"
      data-start-at={startAt ?? ''}
      data-end-at={endAt ?? ''}
      data-all-day={String(allDay)}
      data-use24h={String(use24h)}
    />
  ),
}))

vi.mock('@/components/sessions/session-plan-view', () => ({
  SessionPlanView: ({
    eventId,
    title,
    startAt,
    plan,
    checkIn,
    canCheckIn,
    durationMin,
    measureFields,
  }: {
    measureFields?: readonly { id: string; inputUnit: string | null }[]
    eventId: string
    title: string
    startAt: string | null
    canCheckIn: boolean
    plan: SessionPlan | null
    checkIn: { routeId: string | null; results: { itemId: string }[] } | null
    durationMin: number | null
  }) => (
    <div
      data-testid="plan-view"
      data-event-id={eventId}
      data-title={title}
      data-start-at={startAt ?? ''}
      data-can-check-in={String(canCheckIn)}
      data-measures={(measureFields ?? []).map((f) => `${f.id}:${f.inputUnit}`).join('|')}
      data-route-ids={plan?.routes.map((r) => r.id).join('|') ?? 'none'}
      data-check-in={
        checkIn === null
          ? 'none'
          : `${checkIn.routeId ?? ''}:${checkIn.results.map((r) => r.itemId).join('|')}`
      }
      data-duration={durationMin === null ? 'none' : String(durationMin)}
    />
  ),
}))

const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'

const PLAN: SessionPlan = {
  routes: [
    {
      id: 'main',
      name: 'Main',
      items: [{ id: 'a', name: 'Squat', dose: { kind: 'duration', minutes: 5 }, cues: [] }],
    },
  ],
}

function makeView(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: EVENT_ID,
    title: 'Strength',
    description: 'Full body, easy day',
    startAt: new Date('2026-11-30T17:15:00.000Z'),
    endAt: new Date('2026-11-30T18:08:00.000Z'),
    allDay: false,
    fixed: false,
    plan: PLAN,
    ...overrides,
  }
}

function renderPage(): Promise<React.JSX.Element> {
  return SessionPage({ params: Promise.resolve({ eventId: EVENT_ID }) })
}

describe('SessionPage', () => {
  beforeEach(() => {
    authMock.mockReset().mockResolvedValue({ user: { id: 'user-1' } })
    getSessionForEventMock.mockReset().mockResolvedValue(makeView())
    getCalendarPrefsMock.mockReset().mockResolvedValue({ use24h: true })
    getCheckInForEventMock.mockReset().mockResolvedValue(null)
    getEventGoalLabelsMock.mockReset().mockResolvedValue([])
    getCheckInMeasuresMock
      .mockReset()
      .mockResolvedValue({ prefs: { massUnit: 'kg', distanceUnit: 'km' }, byEvent: {} })
  })

  it("hands the plan view this event's goal values in the viewer's units", async () => {
    getCheckInMeasuresMock.mockResolvedValueOnce({
      prefs: { massUnit: 'kg', distanceUnit: 'mi' },
      byEvent: {
        [EVENT_ID]: [
          { id: 'm-1', name: 'Run distance', dimension: 'distance', freeUnit: null, saved: 8 },
        ],
      },
    })
    render(await renderPage())
    expect(getCheckInMeasuresMock).toHaveBeenCalledWith([EVENT_ID])
    expect(screen.getByTestId('plan-view')).toHaveAttribute('data-measures', 'm-1:mi')
  })

  it('hands no goal values when the habit asks for none', async () => {
    render(await renderPage())
    expect(screen.getByTestId('plan-view')).toHaveAttribute('data-measures', '')
  })

  it("names the goals the session's habit works toward under the h1, each linked", async () => {
    getEventGoalLabelsMock.mockResolvedValueOnce([{ id: 'goal-1', title: 'Run a marathon' }])
    render(await renderPage())
    expect(getEventGoalLabelsMock).toHaveBeenCalledWith(EVENT_ID)
    const line = screen.getByText(/^for:/)
    expect(line).toHaveTextContent('for: Run a marathon')
    expect(within(line).getByRole('link', { name: 'Run a marathon' })).toHaveAttribute(
      'href',
      '/goals/goal-1',
    )
    const heading = screen.getByRole('heading', { level: 1, name: 'Strength' })
    expect(heading.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows no "for:" line when the habit is linked to no goal', async () => {
    render(await renderPage())
    expect(screen.queryByText(/^for:/)).toBeNull()
  })

  it('redirects to /login when unauthenticated', async () => {
    authMock.mockResolvedValueOnce(null)
    const { redirect } = await import('next/navigation')
    await expect(renderPage()).rejects.toThrow('REDIRECT')
    expect(redirect).toHaveBeenCalledWith('/login?callbackUrl=%2Fsessions%2F' + EVENT_ID)
    expect(getSessionForEventMock).not.toHaveBeenCalled()
  })

  it('is not found when the session query returns null', async () => {
    getSessionForEventMock.mockResolvedValueOnce(null)
    await expect(renderPage()).rejects.toThrow('NOT_FOUND')
  })

  it('reads the session for the route param', async () => {
    await renderPage()
    expect(getSessionForEventMock).toHaveBeenCalledWith(EVENT_ID)
  })

  it('renders the title as the h1 and the description', async () => {
    render(await renderPage())
    expect(screen.getByRole('heading', { level: 1, name: 'Strength' })).toBeInTheDocument()
    expect(screen.getByText('Full body, easy day')).toBeInTheDocument()
  })

  it('marks a fixed session with the lock, named "Fixed", beside the title', async () => {
    getSessionForEventMock.mockResolvedValueOnce(makeView({ fixed: true }))
    render(await renderPage())
    const heading = screen.getByRole('heading', { level: 1, name: 'Strength' })
    expect(within(heading.parentElement!).getByRole('img', { name: 'Fixed' })).toBeInTheDocument()
  })

  it('shows no lock when the session is not fixed', async () => {
    render(await renderPage())
    expect(screen.queryByRole('img', { name: 'Fixed' })).not.toBeInTheDocument()
  })

  it('omits the description paragraph when there is none', async () => {
    getSessionForEventMock.mockResolvedValueOnce(makeView({ description: null }))
    render(await renderPage())
    expect(screen.queryByText('Full body, easy day')).not.toBeInTheDocument()
  })

  it('threads ISO times and the 24h preference to the breadcrumb and eyebrow', async () => {
    render(await renderPage())
    expect(screen.getByTestId('breadcrumb')).toHaveAttribute(
      'data-start-at',
      '2026-11-30T17:15:00.000Z',
    )
    expect(screen.getByTestId('breadcrumb')).toHaveAttribute('data-title', 'Strength')
    const when = screen.getByTestId('when')
    expect(when).toHaveAttribute('data-start-at', '2026-11-30T17:15:00.000Z')
    expect(when).toHaveAttribute('data-end-at', '2026-11-30T18:08:00.000Z')
    expect(when).toHaveAttribute('data-all-day', 'false')
    expect(when).toHaveAttribute('data-use24h', 'true')
  })

  it('links a session that can still move to its place on the calendar', async () => {
    render(await renderPage())
    expect(screen.getByRole('link', { name: 'Move this session' })).toHaveAttribute(
      'href',
      expect.stringMatching(new RegExp(`^/calendar\\?date=2026-\\d\\d-\\d\\d&event=${EVENT_ID}$`)),
    )
  })

  it.each([
    ['a fixed one', { fixed: true }],
    ['one with no start', { startAt: null, endAt: null }],
    ['one with no end, which the calendar does not draw', { endAt: null }],
  ])('offers no Move for %s', async (_name, overrides) => {
    getSessionForEventMock.mockResolvedValueOnce(makeView(overrides))
    render(await renderPage())
    expect(screen.queryByRole('link', { name: 'Move this session' })).not.toBeInTheDocument()
  })

  it('offers no Move for a session already checked in', async () => {
    getCheckInForEventMock.mockResolvedValueOnce({ routeId: 'main', results: [] })
    render(await renderPage())
    expect(screen.queryByRole('link', { name: 'Move this session' })).not.toBeInTheDocument()
  })

  it('defaults to 12-hour times when the user has no prefs row', async () => {
    getCalendarPrefsMock.mockResolvedValueOnce(null)
    render(await renderPage())
    expect(screen.getByTestId('when')).toHaveAttribute('data-use24h', 'false')
  })

  it('passes null times through for an unscheduled event', async () => {
    getSessionForEventMock.mockResolvedValueOnce(makeView({ startAt: null, endAt: null }))
    render(await renderPage())
    expect(screen.getByTestId('when')).toHaveAttribute('data-start-at', '')
    expect(screen.getByTestId('when')).toHaveAttribute('data-end-at', '')
    expect(screen.getByTestId('plan-view')).toHaveAttribute('data-duration', 'none')
    expect(screen.getByTestId('plan-view')).toHaveAttribute('data-start-at', '')
    // No start time, no week to count it in: the view shows no check-in form.
    expect(screen.getByTestId('plan-view')).toHaveAttribute('data-can-check-in', 'false')
  })

  it('passes the plan and duration to the plan view', async () => {
    render(await renderPage())
    const view = screen.getByTestId('plan-view')
    // The title and start let the view's "Ask Cy for a plan" name the session.
    expect(view).toHaveAttribute('data-title', 'Strength')
    expect(view).toHaveAttribute('data-start-at', '2026-11-30T17:15:00.000Z')
    expect(view).toHaveAttribute('data-route-ids', 'main')
    expect(view).toHaveAttribute('data-duration', '53')
  })

  it('passes the event id and no check-in before the first one', async () => {
    render(await renderPage())
    const view = screen.getByTestId('plan-view')
    expect(getCheckInForEventMock).toHaveBeenCalledWith(EVENT_ID)
    expect(view).toHaveAttribute('data-event-id', EVENT_ID)
    expect(view).toHaveAttribute('data-can-check-in', 'true')
    expect(view).toHaveAttribute('data-check-in', 'none')
  })

  it('passes the saved check-in to the plan view', async () => {
    getCheckInForEventMock.mockResolvedValueOnce({
      routeId: 'main',
      results: [{ itemId: 'a', status: 'done' }],
    })
    render(await renderPage())
    expect(screen.getByTestId('plan-view')).toHaveAttribute('data-check-in', 'main:a')
  })

  it('passes a null plan through for the empty state', async () => {
    getSessionForEventMock.mockResolvedValueOnce(makeView({ plan: null }))
    render(await renderPage())
    expect(screen.getByTestId('plan-view')).toHaveAttribute('data-route-ids', 'none')
  })

  it('wraps the page in a reveal ViewTransition with a staggered single-section container', async () => {
    render(await renderPage())
    const viewTransition = screen.getByTestId('view-transition')
    expect(viewTransition).toHaveAttribute('data-enter', 'reveal-enter')
    expect(viewTransition).toHaveAttribute('data-default', 'none')
    const stagger = within(viewTransition).getByTestId('stagger-reveal')
    // Full width, so the plan view's sticky action bar spans the whole main column;
    // the header centres at the plan's own width.
    expect(stagger).toHaveClass('w-full', 'space-y-6')
    expect(stagger).not.toHaveClass('max-w-5xl')
    const header = within(stagger).getByRole('heading', { level: 1 }).closest('.mx-auto')
    expect(header).toHaveClass('w-full', 'max-w-2xl', 'lg:max-w-5xl')
    expect(within(header as HTMLElement).getByTestId('breadcrumb')).toBeInTheDocument()
    expect(within(stagger).getByTestId('plan-view')).toBeInTheDocument()
  })
})

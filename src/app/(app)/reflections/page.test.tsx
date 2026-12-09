import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ReflectionsPage from './page'
import { DEFAULT_UNIT_PREFS } from '@/lib/units'

const authMock = vi.hoisted(() => vi.fn())
const listConversationsMock = vi.hoisted(() => vi.fn())
const getDayReflectionMock = vi.hoisted(() => vi.fn())
const getTokenBalanceMock = vi.hoisted(() => vi.fn())
const getYourDaysMock = vi.hoisted(() => vi.fn())
const getAllDayRatingsMock = vi.hoisted(() => vi.fn())
const getCheckInMeasuresMock = vi.hoisted(() => vi.fn())
const loggerErrorMock = vi.hoisted(() => vi.fn())

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    ViewTransition: ({ children }: { readonly children: React.ReactNode }) => <>{children}</>,
  }
})

vi.mock('@/auth', () => ({ auth: () => authMock() }))
vi.mock('next/navigation', () => ({
  redirect: vi.fn(() => {
    throw new Error('REDIRECT')
  }),
}))
vi.mock('@/server/queries/conversations', () => ({
  listConversations: () => listConversationsMock(),
}))
vi.mock('@/server/queries/day-reflection', () => ({
  getDayReflection: () => getDayReflectionMock(),
}))
vi.mock('@/server/queries/tokens', () => ({
  getTokenBalance: (userId: string) => getTokenBalanceMock(userId),
}))
vi.mock('@/server/queries/day-ratings', () => ({
  getYourDays: () => getYourDaysMock(),
  getAllDayRatings: () => getAllDayRatingsMock(),
}))
vi.mock('@/server/queries/goals', () => ({
  getCheckInMeasures: (ids: readonly string[]) => getCheckInMeasuresMock(ids),
}))
vi.mock('@/lib/logger', () => ({ logger: { error: loggerErrorMock } }))
vi.mock('@/components/day-ratings/your-days', () => ({
  YourDays: ({
    today,
    birthYear,
    ratings,
    notes,
  }: {
    readonly today: string
    readonly birthYear: number | null
    readonly ratings: readonly { readonly date: string; readonly rating: number }[]
    readonly notes?: Readonly<Record<string, string>>
  }) => (
    <section data-testid="your-days" data-notes={JSON.stringify(notes)}>
      {today}, born {String(birthYear)}: {ratings.map((r) => `${r.date}=${r.rating}`).join(' ')}
    </section>
  ),
}))
vi.mock('@/components/reflections/day-check-in', () => ({
  DayCheckIn: ({
    reflection,
    canTalkToCy,
    note,
    measureFields = {},
  }: {
    readonly reflection: { readonly dayLabel: string; readonly events: readonly unknown[] }
    readonly canTalkToCy: boolean
    readonly note?: string | null
    readonly measureFields?: Readonly<
      Record<string, readonly { readonly name: string; readonly inputUnit: string | null }[]>
    >
  }) => (
    <section data-testid="day-check-in" data-note={JSON.stringify(note)}>
      {reflection.dayLabel}: {reflection.events.length} events, Cy: {String(canTalkToCy)}
      {Object.entries(measureFields).map(([id, fields]) => (
        <span key={id}>
          {' '}
          {id}={fields.map((f) => `${f.name}/${String(f.inputUnit)}`).join(',')}
        </span>
      ))}
    </section>
  ),
}))
vi.mock('@/components/reflections/conversation-table', () => ({
  ConversationTable: ({
    conversations,
    filtered,
  }: {
    readonly conversations: readonly unknown[]
    readonly filtered?: boolean
  }) => (
    <p>
      {conversations.length} conversations, filtered: {String(filtered)}
    </p>
  ),
}))
vi.mock('@/components/reflections/conversation-filters', () => ({
  ConversationFilters: () => <p>filters</p>,
}))
vi.mock('@/components/reflections/new-conversation-button', () => ({
  NewConversationButton: () => <button type="button">New conversation</button>,
}))
vi.mock('@/components/ads/member-ad', () => ({
  MemberAd: () => <div data-testid="member-ad" />,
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

describe('ReflectionsPage', () => {
  beforeEach(() => {
    authMock.mockReset().mockResolvedValue({ user: { id: 'user-1' } })
    listConversationsMock.mockReset().mockResolvedValue([])
    getDayReflectionMock
      .mockReset()
      .mockResolvedValue({ dayLabel: 'Monday, December 7', events: [{}, {}] })
    getCheckInMeasuresMock.mockReset().mockResolvedValue({ prefs: DEFAULT_UNIT_PREFS, byEvent: {} })
    loggerErrorMock.mockReset()
    getTokenBalanceMock.mockReset().mockResolvedValue(3)
    getYourDaysMock.mockReset().mockResolvedValue({
      today: '2026-12-07',
      from: '2025-12-09',
      ratings: [{ date: '2026-12-06', rating: 4 }],
      notes: {},
      birthYear: null,
    })
    getAllDayRatingsMock.mockReset().mockResolvedValue([
      { date: '2019-03-02', rating: 2 },
      { date: '2026-12-06', rating: 4 },
    ])
  })

  it('redirects to /login when unauthenticated', async () => {
    authMock.mockResolvedValueOnce(null as never)
    await expect(ReflectionsPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('REDIRECT')
  })

  // axe page-has-heading-one (#104). Outside the stagger: StaggerReveal wraps
  // each child in an in-flow box, so a hidden heading inside would still open
  // a space-y gap above the filters.
  it('names the page with one visually hidden h1 outside the stagger', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    // getByRole throws unless exactly one h1 matches.
    const heading = screen.getByRole('heading', { level: 1 })
    expect(heading).toHaveTextContent('Reflections')
    expect(heading).toHaveClass('sr-only')
    expect(screen.getByTestId('stagger-reveal')).not.toContainElement(heading)
    expect(screen.getByTestId('stagger-reveal')).toHaveClass('mx-auto', 'max-w-5xl')
  })

  // Sections sit 24px apart; within the list section the filter row sits
  // 16px over the table it filters (data surface).
  it('spaces the sections 24px apart and keeps the filter row tight to the table', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    const stagger = screen.getByTestId('stagger-reveal')
    expect(stagger).toHaveClass('space-y-6')
    const list = screen.getByText('filters').closest('.space-y-4')
    expect(list).not.toBeNull()
    expect(list).toHaveTextContent('0 conversations')
    expect(stagger).toContainElement(list as HTMLElement)
  })

  // cybond-specs#29: today's check-in leads the page, above the filters.
  it('leads with the Today check-in, above the filters', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    const today = screen.getByTestId('day-check-in')
    expect(today).toHaveTextContent('Monday, December 7: 2 events, Cy: true')
    expect(screen.getByTestId('stagger-reveal').firstElementChild).toContainElement(today)
    expect(getTokenBalanceMock).toHaveBeenCalledWith('user-1')
  })

  // Reflections is the one home for Cy: the check-in on top, then the
  // conversations with "New conversation" in their control row.
  it('lists the conversations, with New conversation, below the Today check-in', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    const today = screen.getByTestId('day-check-in')
    const newConversation = screen.getByText('New conversation')
    const list = screen.getByText(/conversations, filtered/)
    expect(
      today.compareDocumentPosition(newConversation) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
    expect(
      newConversation.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('offers Cy only with at least one token', async () => {
    getTokenBalanceMock.mockResolvedValueOnce(0)
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByTestId('day-check-in')).toHaveTextContent('Cy: false')
  })

  it('hides Cy when the balance cannot be read, and still renders the page', async () => {
    getTokenBalanceMock.mockRejectedValueOnce(new Error('db down'))
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByTestId('day-check-in')).toHaveTextContent('Cy: false')
    expect(screen.getByText('0 conversations, filtered: false')).toBeInTheDocument()
  })

  // cybond-specs#39: the day's answerable rows ask for their goals' values.
  it('hands the Today check-in the goal fields of its answerable events', async () => {
    getDayReflectionMock.mockResolvedValueOnce({
      dayLabel: 'Monday, December 7',
      events: [
        { id: 'walk', sessionCheckIn: false },
        { id: 'gym', sessionCheckIn: true },
      ],
    })
    getCheckInMeasuresMock.mockResolvedValueOnce({
      prefs: { ...DEFAULT_UNIT_PREFS, distanceUnit: 'mi' },
      byEvent: {
        walk: [
          { id: 'm1', name: 'Run distance', dimension: 'distance', freeUnit: null, saved: null },
        ],
      },
    })
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    // Session rows are answered on their session page, so only the walk is asked about.
    expect(getCheckInMeasuresMock).toHaveBeenCalledWith(['walk'])
    expect(screen.getByTestId('day-check-in')).toHaveTextContent('walk=Run distance/mi')
  })

  it('shows the Today check-in without goal fields when they cannot be read', async () => {
    getCheckInMeasuresMock.mockRejectedValueOnce(new Error('db down'))
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByTestId('day-check-in')).toHaveTextContent(
      'Monday, December 7: 2 events, Cy: true',
    )
    expect(loggerErrorMock).toHaveBeenCalled()
  })

  it('leaves the Today section out when the day cannot be read', async () => {
    getDayReflectionMock.mockResolvedValueOnce(null)
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.queryByTestId('day-check-in')).toBeNull()
    expect(screen.getByText('filters')).toBeInTheDocument()
  })

  // cybond-specs#34: "Your days" closes the page's stagger, under the table.
  it('ends the stagger with Your days: the year of ratings without a birth year', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    const yourDays = screen.getByTestId('your-days')
    expect(yourDays).toHaveTextContent('2026-12-07, born null: 2026-12-06=4')
    expect(screen.getByTestId('stagger-reveal').lastElementChild).toContainElement(yourDays)
    // The whole history is read only for the life-in-weeks grid.
    expect(getAllDayRatingsMock).not.toHaveBeenCalled()
  })

  it('with a birth year, hands Your days every rating for the life in weeks', async () => {
    getYourDaysMock.mockResolvedValueOnce({
      today: '2026-12-07',
      from: '2025-12-09',
      ratings: [{ date: '2026-12-06', rating: 4 }],
      notes: {},
      birthYear: 1990,
    })
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByTestId('your-days')).toHaveTextContent(
      '2026-12-07, born 1990: 2019-03-02=2 2026-12-06=4',
    )
  })

  it('hands Your days the owner’s day notes', async () => {
    getYourDaysMock.mockResolvedValueOnce({
      today: '2026-12-07',
      from: '2025-12-09',
      ratings: [{ date: '2026-12-06', rating: 4 }],
      notes: { '2026-12-06': 'slept well' },
      birthYear: null,
    })
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByTestId('your-days')).toHaveAttribute(
      'data-notes',
      JSON.stringify({ '2026-12-06': 'slept well' }),
    )
  })

  it('hands the Today card today’s own note, and no other day’s', async () => {
    getDayReflectionMock.mockResolvedValueOnce({
      dayLabel: 'Monday, December 7',
      date: '2026-12-07',
      events: [],
    })
    getYourDaysMock.mockResolvedValueOnce({
      today: '2026-12-07',
      from: '2025-12-09',
      ratings: [{ date: '2026-12-07', rating: 4 }],
      notes: { '2026-12-06': 'slept well', '2026-12-07': 'long walk' },
      birthYear: null,
    })
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByTestId('day-check-in')).toHaveAttribute(
      'data-note',
      JSON.stringify('long walk'),
    )
  })

  it('hands the Today card no note when today has none or the ratings cannot be read', async () => {
    getDayReflectionMock.mockResolvedValue({
      dayLabel: 'Monday, December 7',
      date: '2026-12-07',
      events: [],
    })
    const first = render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByTestId('day-check-in')).toHaveAttribute('data-note', 'null')
    first.unmount()
    getYourDaysMock.mockResolvedValueOnce(null)
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByTestId('day-check-in')).toHaveAttribute('data-note', 'null')
  })

  it('falls back to the year of ratings when the full history reads as signed out', async () => {
    getYourDaysMock.mockResolvedValueOnce({
      today: '2026-12-07',
      from: '2025-12-09',
      ratings: [{ date: '2026-12-06', rating: 4 }],
      notes: {},
      birthYear: 1990,
    })
    getAllDayRatingsMock.mockResolvedValueOnce(null)
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByTestId('your-days')).toHaveTextContent('2026-12-07, born 1990: 2026-12-06=4')
  })

  it('leaves Your days out when the ratings cannot be read', async () => {
    getYourDaysMock.mockResolvedValueOnce(null)
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.queryByTestId('your-days')).toBeNull()
    expect(screen.getByText('filters')).toBeInTheDocument()
  })

  // F-02: the table tells "nothing yet" apart from "nothing matches".
  it('marks the table unfiltered with no type or query', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByText('0 conversations, filtered: false')).toBeInTheDocument()
  })

  it('treats an unknown type as unfiltered', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({ type: 'bogus' }) }))
    expect(screen.getByText('0 conversations, filtered: false')).toBeInTheDocument()
  })

  it('marks the table filtered when a type is chosen', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({ type: 'check_in' }) }))
    expect(screen.getByText('0 conversations, filtered: true')).toBeInTheDocument()
  })

  it('marks the table filtered when a query is set', async () => {
    render(await ReflectionsPage({ searchParams: Promise.resolve({ q: 'walk' }) }))
    expect(screen.getByText('0 conversations, filtered: true')).toBeInTheDocument()
  })

  // #129: the ad unit ends the page, outside the stagger, so a member who sees
  // no ad gets no empty stagger box (and no space-y gap) in its place.
  it('ends the page with the member ad, outside the stagger', async () => {
    const { container } = render(await ReflectionsPage({ searchParams: Promise.resolve({}) }))
    const ad = screen.getByTestId('member-ad')
    expect(screen.getByTestId('stagger-reveal')).not.toContainElement(ad)
    expect(container.lastElementChild).toBe(ad)
  })
})

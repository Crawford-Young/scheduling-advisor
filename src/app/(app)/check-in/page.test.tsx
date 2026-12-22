import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import CheckInPage, { metadata } from './page'
import { DEFAULT_UNIT_PREFS } from '@/lib/units'

const authMock = vi.hoisted(() => vi.fn())
const getDayReflectionMock = vi.hoisted(() => vi.fn())
const getTokenBalanceMock = vi.hoisted(() => vi.fn())
const getYourDaysMock = vi.hoisted(() => vi.fn())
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
vi.mock('@/server/queries/day-reflection', () => ({
  getDayReflection: () => getDayReflectionMock(),
}))
vi.mock('@/server/queries/tokens', () => ({
  getTokenBalance: (userId: string) => getTokenBalanceMock(userId),
}))
vi.mock('@/server/queries/day-ratings', () => ({
  getYourDays: () => getYourDaysMock(),
}))
vi.mock('@/server/queries/goals', () => ({
  getCheckInMeasures: (ids: readonly string[]) => getCheckInMeasuresMock(ids),
}))
vi.mock('@/lib/logger', () => ({ logger: { error: loggerErrorMock } }))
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
vi.mock('@/components/day-ratings/your-days', () => ({
  YourDays: ({
    today,
    birthYear,
    ratings,
    notes,
    joined,
  }: {
    readonly today: string
    readonly birthYear: number | null
    readonly ratings: readonly { readonly date: string; readonly rating: number }[]
    readonly notes?: Readonly<Record<string, string>>
    readonly joined?: string | null
  }) => (
    <section
      id="your-days"
      data-testid="your-days"
      data-notes={JSON.stringify(notes)}
      data-joined={joined}
    >
      {today}, born {String(birthYear)}: {ratings.map((r) => `${r.date}=${r.rating}`).join(' ')}
    </section>
  ),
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
  Button: ({ children }: { readonly children: React.ReactNode }) => <>{children}</>,
}))

const YOUR_DAYS = {
  today: '2026-12-07',
  from: '2025-12-09',
  ratings: [{ date: '2026-12-06', rating: 4 }],
  notes: {},
  birthYear: null,
  joined: '2026-01-02',
}

function open(from?: string): ReturnType<typeof CheckInPage> {
  return CheckInPage({ searchParams: Promise.resolve(from === undefined ? {} : { from }) })
}

describe('CheckInPage (#804)', () => {
  beforeEach(() => {
    authMock.mockReset().mockResolvedValue({ user: { id: 'user-1' } })
    getDayReflectionMock.mockReset().mockResolvedValue({
      dayLabel: 'Monday, December 7',
      date: '2026-12-07',
      events: [{}, {}],
    })
    getCheckInMeasuresMock.mockReset().mockResolvedValue({ prefs: DEFAULT_UNIT_PREFS, byEvent: {} })
    loggerErrorMock.mockReset()
    getTokenBalanceMock.mockReset().mockResolvedValue(3)
    getYourDaysMock.mockReset().mockResolvedValue(YOUR_DAYS)
  })

  it('names the browser tab after the page', () => {
    expect(metadata.title).toBe('Daily check-in | Cybond')
  })

  // Next drops the hash while loading.tsx is up, so the page scrolls to it itself.
  it('scrolls Your days into view when the hash asks for it (cybond-specs#55)', async () => {
    const scrolled: string[] = []
    const scrollIntoView = vi
      .spyOn(HTMLElement.prototype, 'scrollIntoView')
      .mockImplementation(function (this: HTMLElement) {
        scrolled.push(this.id)
      })
    window.location.hash = '#your-days'
    try {
      render(await open())
      expect(scrolled).toEqual(['your-days'])
    } finally {
      window.location.hash = ''
      scrollIntoView.mockRestore()
    }
  })

  it('redirects to /login when unauthenticated', async () => {
    authMock.mockResolvedValueOnce(null as never)
    await expect(open()).rejects.toThrow('REDIRECT')
    const { redirect } = await import('next/navigation')
    expect(redirect).toHaveBeenLastCalledWith('/login?callbackUrl=%2Fcheck-in')
  })

  it('redirects to /login when the day reads as signed out', async () => {
    getDayReflectionMock.mockResolvedValueOnce(null)
    await expect(open()).rejects.toThrow('REDIRECT')
    const { redirect } = await import('next/navigation')
    expect(redirect).toHaveBeenLastCalledWith('/login?callbackUrl=%2Fcheck-in')
  })

  it('heads the page with a visible h1 and the way back a link asked for, over today’s check-in', async () => {
    render(await open('calendar'))
    const heading = screen.getByRole('heading', { level: 1 })
    expect(heading).toHaveTextContent('Daily check-in')
    const back = screen.getByRole('link', { name: 'Calendar' })
    expect(back).toHaveAttribute('href', '/calendar')
    const today = screen.getByTestId('day-check-in')
    expect(today).toHaveTextContent('Monday, December 7: 2 events, Cy: true')
    expect(back.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(heading.compareDocumentPosition(today) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(getTokenBalanceMock).toHaveBeenCalledWith('user-1')
  })

  // The card keeps a form's width; Your days takes the wider data column.
  it('is a max-w-5xl page with the title and card in a max-w-2xl column', async () => {
    render(await open('calendar'))
    const page = screen.getByTestId('stagger-reveal')
    expect(page).toHaveClass('mx-auto', 'max-w-5xl', 'space-y-6')
    const column = page.firstElementChild!
    expect(column).toHaveClass('mx-auto', 'max-w-2xl', 'space-y-6')
    expect(column).toContainElement(screen.getByRole('heading', { level: 1 }))
    expect(column).toContainElement(screen.getByTestId('day-check-in'))
    expect(column).not.toContainElement(screen.getByTestId('your-days'))
    expect(page.lastElementChild).toBe(screen.getByTestId('your-days'))
  })

  it('goes back to Me when Me sent the person here', async () => {
    render(await open('me'))
    expect(screen.getByRole('link', { name: 'Me' })).toHaveAttribute('href', '/me')
  })

  it.each([undefined, 'https://example.test'])(
    'has no back link with no known origin (%s)',
    async (from) => {
      render(await open(from))
      expect(screen.queryByRole('link', { name: 'Calendar' })).toBeNull()
      expect(screen.queryByRole('link', { name: 'Me' })).toBeNull()
    },
  )

  it('offers Cy only with at least one token', async () => {
    getTokenBalanceMock.mockResolvedValueOnce(0)
    render(await open())
    expect(screen.getByTestId('day-check-in')).toHaveTextContent('Cy: false')
  })

  it('hides Cy when the balance cannot be read, and still renders the page', async () => {
    getTokenBalanceMock.mockRejectedValueOnce(new Error('db down'))
    render(await open())
    expect(screen.getByTestId('day-check-in')).toHaveTextContent('Cy: false')
    expect(loggerErrorMock).toHaveBeenCalled()
  })

  // cybond-specs#39: the day's answerable rows ask for their goals' values.
  it('hands the check-in the goal fields of its answerable events', async () => {
    getDayReflectionMock.mockResolvedValueOnce({
      dayLabel: 'Monday, December 7',
      date: '2026-12-07',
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
    render(await open())
    // Session rows are answered on their session page, so only the walk is asked about.
    expect(getCheckInMeasuresMock).toHaveBeenCalledWith(['walk'])
    expect(screen.getByTestId('day-check-in')).toHaveTextContent('walk=Run distance/mi')
  })

  it('shows the check-in without goal fields when they cannot be read', async () => {
    getCheckInMeasuresMock.mockRejectedValueOnce(new Error('db down'))
    render(await open())
    expect(screen.getByTestId('day-check-in')).toHaveTextContent(
      'Monday, December 7: 2 events, Cy: true',
    )
    expect(loggerErrorMock).toHaveBeenCalled()
  })

  it('hands the check-in today’s own note, from the one ratings read', async () => {
    getYourDaysMock.mockResolvedValueOnce({
      ...YOUR_DAYS,
      notes: { '2026-12-06': 'slept well', '2026-12-07': 'long walk' },
    })
    render(await open())
    expect(getYourDaysMock).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('day-check-in')).toHaveAttribute(
      'data-note',
      JSON.stringify('long walk'),
    )
  })

  it('hands the check-in no note when today has none', async () => {
    render(await open())
    expect(screen.getByTestId('day-check-in')).toHaveAttribute('data-note', 'null')
  })

  // "Your days" (cybond-specs#55): past check-in days sit under today's card.
  it('ends the stagger with Your days, under the Today check-in', async () => {
    render(await open())
    const yourDays = screen.getByTestId('your-days')
    expect(yourDays).toHaveTextContent('2026-12-07, born null: 2026-12-06=4')
    expect(yourDays).toHaveAttribute('data-joined', '2026-01-02')
    expect(screen.getByTestId('stagger-reveal').lastElementChild).toBe(yourDays)
    expect(
      screen.getByTestId('day-check-in').compareDocumentPosition(yourDays) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  // With a birth year `getYourDays` already holds every rating (the life in
  // weeks), read in the same select: the page makes no second read.
  it('with a birth year, hands Your days every rating and the owner’s notes', async () => {
    getYourDaysMock.mockResolvedValueOnce({
      ...YOUR_DAYS,
      ratings: [
        { date: '2019-03-02', rating: 2 },
        { date: '2026-12-06', rating: 4 },
      ],
      notes: { '2026-12-06': 'slept well' },
      birthYear: 1990,
    })
    render(await open())
    const yourDays = screen.getByTestId('your-days')
    expect(yourDays).toHaveTextContent('2026-12-07, born 1990: 2019-03-02=2 2026-12-06=4')
    expect(yourDays).toHaveAttribute('data-notes', JSON.stringify({ '2026-12-06': 'slept well' }))
  })

  it('redirects to /login when the ratings read as signed out', async () => {
    getYourDaysMock.mockResolvedValueOnce(null)
    await expect(open()).rejects.toThrow('REDIRECT')
    const { redirect } = await import('next/navigation')
    expect(redirect).toHaveBeenLastCalledWith('/login?callbackUrl=%2Fcheck-in')
  })
})

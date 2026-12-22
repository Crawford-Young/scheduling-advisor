import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import CheckInPage, { metadata } from './page'
import { DEFAULT_UNIT_PREFS } from '@/lib/units'

const authMock = vi.hoisted(() => vi.fn())
const getDayReflectionMock = vi.hoisted(() => vi.fn())
const getTokenBalanceMock = vi.hoisted(() => vi.fn())
const getDayNoteMock = vi.hoisted(() => vi.fn())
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
  getDayNote: (date: string) => getDayNoteMock(date),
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
    getDayNoteMock.mockReset().mockResolvedValue(null)
  })

  it('names the browser tab after the page', () => {
    expect(metadata.title).toBe('Daily check-in | Cybond')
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

  // A form page, as Settings and Me: one column, sections 24px apart.
  it('is one max-w-2xl column with its sections 24px apart', async () => {
    render(await open())
    expect(screen.getByTestId('stagger-reveal')).toHaveClass('mx-auto', 'max-w-2xl', 'space-y-6')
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

  it('hands the check-in today’s own note', async () => {
    getDayNoteMock.mockResolvedValueOnce('long walk')
    render(await open())
    expect(getDayNoteMock).toHaveBeenCalledWith('2026-12-07')
    expect(screen.getByTestId('day-check-in')).toHaveAttribute(
      'data-note',
      JSON.stringify('long walk'),
    )
  })

  it('hands the check-in no note when today has none', async () => {
    render(await open())
    expect(screen.getByTestId('day-check-in')).toHaveAttribute('data-note', 'null')
  })
})

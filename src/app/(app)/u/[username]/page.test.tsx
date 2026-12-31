import { render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import ProfilePage from './page'

const authMock = vi.fn()
const getProfileByUsernameMock = vi.fn()
const getProfileWeekEventsMock = vi.fn()
const getFriendPreviewWeekEventsMock = vi.fn()
const getFriendshipBetweenMock = vi.fn()
const getFriendGoalProgressMock = vi.fn()
const getFriendGoalPreviewMock = vi.fn()
const resolveWeekStartMock = vi.fn()
const getCalendarPrefsMock = vi.fn()

vi.mock('@/server/queries/calendar-prefs', () => ({
  getCalendarPrefs: () => getCalendarPrefsMock(),
}))
const notFoundMock = vi.fn(() => {
  throw new Error('NOT_FOUND')
})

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

vi.mock('@/auth', () => ({ auth: () => authMock() }))

vi.mock('next/navigation', () => ({
  redirect: vi.fn(() => {
    throw new Error('REDIRECT')
  }),
  notFound: () => notFoundMock(),
}))

vi.mock('@/server/queries/profile', () => ({
  getProfileByUsername: (...args: unknown[]) => getProfileByUsernameMock(...args),
  getProfileWeekEvents: (...args: unknown[]) => getProfileWeekEventsMock(...args),
  getFriendPreviewWeekEvents: (...args: unknown[]) => getFriendPreviewWeekEventsMock(...args),
}))

vi.mock('@/server/queries/friend-goals', () => ({
  getFriendGoalProgress: (...args: unknown[]) => getFriendGoalProgressMock(...args),
  getFriendGoalPreview: (...args: unknown[]) => getFriendGoalPreviewMock(...args),
}))

vi.mock('@/components/profile/friend-preview-banner', () => ({
  FriendPreviewBanner: () => <div data-testid="friend-preview-banner" />,
}))

vi.mock('@/server/queries/friends', () => ({
  getFriendshipBetween: (...args: unknown[]) => getFriendshipBetweenMock(...args),
}))

vi.mock('@/server/viewer-zone', () => ({
  getViewerTimeZone: () => Promise.resolve('America/Los_Angeles'),
}))

vi.mock('@/lib/calendar-week-param', () => ({
  resolveWeekStart: (...args: unknown[]) => resolveWeekStartMock(...args),
}))

vi.mock('@/components/profile/profile-header', () => ({
  ProfileHeader: ({
    identity,
    action,
  }: {
    identity: { name: string | null; username: string }
    action?: React.ReactNode
  }) => (
    <div data-testid="profile-header">
      {identity.name ?? identity.username}
      {action}
    </div>
  ),
}))

vi.mock('@/components/profile/friend-button', () => ({
  FriendButton: ({
    profileUserId,
    profileName,
    view,
    friendshipId,
  }: {
    profileUserId: string
    profileName: string
    view: string
    friendshipId: string | null
  }) => (
    <div
      data-testid="friend-button"
      data-profile-user-id={profileUserId}
      data-profile-name={profileName}
      data-view={view}
      data-friendship-id={friendshipId ?? ''}
    >
      friend button
    </div>
  ),
}))

vi.mock('@/components/profile/profile-week-view', () => ({
  ProfileWeekView: ({
    events,
    weekStart,
    timeZone,
    use24h,
  }: {
    events: readonly unknown[]
    weekStart: string
    timeZone: string
    use24h?: boolean
  }) => (
    <div
      data-testid="profile-week-view"
      data-week-start={weekStart}
      data-event-count={events.length}
      data-time-zone={timeZone}
      data-use24h={String(use24h)}
    >
      week view
    </div>
  ),
}))

function makeIdentity(overrides: Record<string, unknown> = {}) {
  return {
    id: 'owner-1',
    name: 'Ada Lovelace',
    username: 'ada',
    image: null,
    bio: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    isOwner: false,
    ...overrides,
  }
}

/** Builds the params/searchParams promises ProfilePage expects. */
function pageArgs(username: string, week?: string, as?: string) {
  return {
    params: Promise.resolve({ username }),
    searchParams: Promise.resolve({ week, as }),
  }
}

describe('ProfilePage', () => {
  beforeEach(() => {
    authMock.mockReset()
    getProfileByUsernameMock.mockReset()
    getProfileWeekEventsMock.mockReset()
    getFriendshipBetweenMock.mockReset()
    resolveWeekStartMock.mockReset()
    notFoundMock.mockClear()
    resolveWeekStartMock.mockReturnValue('2026-07-19')
    getProfileWeekEventsMock.mockResolvedValue([])
    getFriendPreviewWeekEventsMock.mockReset().mockResolvedValue([])
    getFriendshipBetweenMock.mockResolvedValue(null)
    getFriendGoalProgressMock.mockReset().mockResolvedValue([])
    getFriendGoalPreviewMock.mockReset().mockResolvedValue([])
  })

  it('redirects to /login when unauthenticated', async () => {
    authMock.mockResolvedValue(null)

    const { redirect } = await import('next/navigation')
    await expect(ProfilePage(pageArgs('ada'))).rejects.toThrow('REDIRECT')
    expect(redirect).toHaveBeenCalledWith('/login?callbackUrl=%2Fu%2Fada')
  })

  it('calls notFound() when the identity lookup returns null', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
    getProfileByUsernameMock.mockResolvedValue(null)

    await expect(ProfilePage(pageArgs('ghost'))).rejects.toThrow('NOT_FOUND')
    expect(notFoundMock).toHaveBeenCalled()
  })

  it('resolves the identity scoped to the viewer session', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
    getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1' }))

    await ProfilePage(pageArgs('ada'))

    expect(getProfileByUsernameMock).toHaveBeenCalledWith('viewer-1', 'ada')
  })

  it('renders the header from the fetched identity', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
    getProfileByUsernameMock.mockResolvedValue(makeIdentity())

    render(await ProfilePage(pageArgs('ada')))

    expect(screen.getByTestId('profile-header')).toHaveTextContent('Ada Lovelace')
  })

  // Header to week view: 24px on phones, 32px from sm (the 4/8/12/16/24/32
  // scale; the old 40px gap was off it and pushed the grid down on a phone).
  it('wraps the page in a reveal ViewTransition with a 24px/32px two-section container', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
    getProfileByUsernameMock.mockResolvedValue(makeIdentity())

    const { container } = render(await ProfilePage(pageArgs('ada')))

    const viewTransition = screen.getByTestId('view-transition')
    expect(viewTransition).toHaveAttribute('data-enter', 'reveal-enter')
    expect(viewTransition).toHaveAttribute('data-default', 'none')
    const outer = container.querySelector('.mx-auto.max-w-5xl')
    expect(outer).toHaveClass('space-y-6', 'sm:space-y-8')
    expect(outer).not.toHaveClass('space-y-10')
  })

  it('resolves weekStart via resolveWeekStart from the ?week= search param', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
    getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1' }))

    await ProfilePage(pageArgs('ada', '2026-07-12'))

    expect(resolveWeekStartMock).toHaveBeenCalledWith('2026-07-12', 'America/Los_Angeles')
  })

  it('fetches the viewer-scoped week of events for the profile owner', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
    getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1' }))
    resolveWeekStartMock.mockReturnValue('2026-07-19')

    await ProfilePage(pageArgs('ada'))

    expect(getProfileWeekEventsMock).toHaveBeenCalledWith(
      'viewer-1',
      'owner-1',
      '2026-07-19',
      'America/Los_Angeles',
    )
  })

  it('renders ProfileWeekView with the fetched events, weekStart and viewer zone, outside StaggerReveal', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
    getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1' }))
    resolveWeekStartMock.mockReturnValue('2026-07-19')
    getProfileWeekEventsMock.mockResolvedValue([{ kind: 'busy', id: 'evt-1' }])

    render(await ProfilePage(pageArgs('ada')))

    const weekView = screen.getByTestId('profile-week-view')
    expect(weekView).toHaveAttribute('data-week-start', '2026-07-19')
    expect(weekView).toHaveAttribute('data-event-count', '1')
    expect(weekView).toHaveAttribute('data-time-zone', 'America/Los_Angeles')

    const staggerReveal = screen.getByTestId('stagger-reveal')
    expect(within(staggerReveal).queryByTestId('profile-week-view')).toBeNull()
    expect(within(staggerReveal).getByTestId('profile-header')).toBeInTheDocument()
  })

  it('does not fetch a friendship or render a FriendButton for the profile owner', async () => {
    authMock.mockResolvedValue({ user: { id: 'owner-1' } })
    getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1', isOwner: true }))

    render(await ProfilePage(pageArgs('ada')))

    expect(getFriendshipBetweenMock).not.toHaveBeenCalled()
    expect(screen.queryByTestId('friend-button')).not.toBeInTheDocument()
  })

  it('renders FriendButton with view "none" when no friendship row exists for a non-owner profile', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
    getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1', isOwner: false }))
    getFriendshipBetweenMock.mockResolvedValue(null)

    render(await ProfilePage(pageArgs('ada')))

    expect(getFriendshipBetweenMock).toHaveBeenCalledWith('viewer-1', 'owner-1')
    const friendButton = screen.getByTestId('friend-button')
    expect(friendButton).toHaveAttribute('data-profile-user-id', 'owner-1')
    expect(friendButton).toHaveAttribute('data-view', 'none')
    expect(friendButton).toHaveAttribute('data-friendship-id', '')
  })

  it('renders FriendButton with view "outgoing" when the viewer sent a pending request', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
    getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1', isOwner: false }))
    getFriendshipBetweenMock.mockResolvedValue({
      id: 'friendship-1',
      requesterId: 'viewer-1',
      addresseeId: 'owner-1',
      status: 'pending',
    })

    render(await ProfilePage(pageArgs('ada')))

    const friendButton = screen.getByTestId('friend-button')
    expect(friendButton).toHaveAttribute('data-view', 'outgoing')
    expect(friendButton).toHaveAttribute('data-friendship-id', 'friendship-1')
  })

  it('renders FriendButton with view "incoming" when the viewer received a pending request', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
    getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1', isOwner: false }))
    getFriendshipBetweenMock.mockResolvedValue({
      id: 'friendship-1',
      requesterId: 'owner-1',
      addresseeId: 'viewer-1',
      status: 'pending',
    })

    render(await ProfilePage(pageArgs('ada')))

    const friendButton = screen.getByTestId('friend-button')
    expect(friendButton).toHaveAttribute('data-view', 'incoming')
    expect(friendButton).toHaveAttribute('data-profile-name', 'Ada Lovelace')
    expect(friendButton).toHaveAttribute('data-friendship-id', 'friendship-1')
  })

  it('renders FriendButton with view "friends" when the friendship is accepted', async () => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
    getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1', isOwner: false }))
    getFriendshipBetweenMock.mockResolvedValue({
      id: 'friendship-1',
      requesterId: 'viewer-1',
      addresseeId: 'owner-1',
      status: 'accepted',
    })

    render(await ProfilePage(pageArgs('ada')))

    const friendButton = screen.getByTestId('friend-button')
    expect(friendButton).toHaveAttribute('data-view', 'friends')
    expect(friendButton).toHaveAttribute('data-friendship-id', 'friendship-1')
  })

  // cybond-specs#17: "Preview as a friend sees it" from the Me tab.
  describe('?as=friend', () => {
    it('shows the owner their own week through the friend-preview resolver', async () => {
      authMock.mockResolvedValue({ user: { id: 'owner-1' } })
      getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1', isOwner: true }))
      getFriendPreviewWeekEventsMock.mockResolvedValue([{ kind: 'busy', id: 'evt-1' }])

      render(await ProfilePage(pageArgs('ada', undefined, 'friend')))

      expect(getFriendPreviewWeekEventsMock).toHaveBeenCalledWith(
        'owner-1',
        '2026-07-19',
        'America/Los_Angeles',
      )
      expect(getProfileWeekEventsMock).not.toHaveBeenCalled()
      expect(screen.getByTestId('profile-week-view')).toHaveAttribute('data-event-count', '1')
      expect(screen.getByTestId('friend-preview-banner')).toBeInTheDocument()
    })

    it('ignores the param for anyone but the owner: their view never widens', async () => {
      authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
      getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1', isOwner: false }))

      render(await ProfilePage(pageArgs('ada', undefined, 'friend')))

      expect(getFriendPreviewWeekEventsMock).not.toHaveBeenCalled()
      expect(getProfileWeekEventsMock).toHaveBeenCalledWith(
        'viewer-1',
        'owner-1',
        '2026-07-19',
        'America/Los_Angeles',
      )
      expect(screen.queryByTestId('friend-preview-banner')).not.toBeInTheDocument()
    })

    it('ignores any other value: the owner gets their own full view', async () => {
      authMock.mockResolvedValue({ user: { id: 'owner-1' } })
      getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1', isOwner: true }))

      render(await ProfilePage(pageArgs('ada', undefined, 'public')))

      expect(getFriendPreviewWeekEventsMock).not.toHaveBeenCalled()
      expect(getProfileWeekEventsMock).toHaveBeenCalled()
      expect(screen.queryByTestId('friend-preview-banner')).not.toBeInTheDocument()
    })
  })
  // cybond-specs#39 slice 5: a shared goal's progress, to accepted friends only.
  describe('Goals section', () => {
    const SHARED = [
      { title: 'Run every week', status: 'On track', progressPercent: 60, targetDate: null },
    ]

    it("reads the owner's shared goals for a non-owner by the profile id alone", async () => {
      authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
      getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1', isOwner: false }))
      getFriendGoalProgressMock.mockResolvedValue(SHARED)

      render(await ProfilePage(pageArgs('ada')))

      expect(getFriendGoalProgressMock).toHaveBeenCalledWith('owner-1')
      expect(getFriendGoalPreviewMock).not.toHaveBeenCalled()
      const section = screen.getByRole('region', { name: 'Goals' })
      expect(within(section).getByText('Run every week')).toBeInTheDocument()
      expect(within(section).getByText('60% there')).toBeInTheDocument()
    })

    it('shows the owner the same section in the ?as=friend preview', async () => {
      authMock.mockResolvedValue({ user: { id: 'owner-1' } })
      getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1', isOwner: true }))
      getFriendGoalPreviewMock.mockResolvedValue(SHARED)

      render(await ProfilePage(pageArgs('ada', undefined, 'friend')))

      expect(getFriendGoalPreviewMock).toHaveBeenCalledWith()
      expect(getFriendGoalProgressMock).not.toHaveBeenCalled()
      expect(screen.getByRole('region', { name: 'Goals' })).toHaveTextContent('Run every week')
    })

    it('never previews for a non-owner who sends ?as=friend', async () => {
      authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
      getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1', isOwner: false }))

      await ProfilePage(pageArgs('ada', undefined, 'friend'))

      expect(getFriendGoalPreviewMock).not.toHaveBeenCalled()
      expect(getFriendGoalProgressMock).toHaveBeenCalledWith('owner-1')
    })

    it('renders no Goals section, heading or placeholder when nothing is shared', async () => {
      authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
      getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1', isOwner: false }))

      render(await ProfilePage(pageArgs('ada')))

      expect(screen.queryByRole('region', { name: 'Goals' })).not.toBeInTheDocument()
      expect(screen.queryByText(/goals/i)).not.toBeInTheDocument()
    })

    it('places the section between the header and the week view', async () => {
      authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
      getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1', isOwner: false }))
      getFriendGoalProgressMock.mockResolvedValue(SHARED)

      render(await ProfilePage(pageArgs('ada')))

      const section = screen.getByRole('region', { name: 'Goals' })
      const header = screen.getByTestId('profile-header')
      const week = screen.getByTestId('profile-week-view')
      expect(
        header.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
      expect(section.compareDocumentPosition(week) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })
  })
})

describe('ProfilePage: the 24-hour preference', () => {
  it.each([
    [{ use24h: true }, 'true'],
    [null, 'false'],
  ])("draws the week with the viewer's own preference %j", async (prefs, expected) => {
    authMock.mockResolvedValue({ user: { id: 'viewer-1' } })
    getProfileByUsernameMock.mockResolvedValue(makeIdentity({ id: 'owner-1' }))
    resolveWeekStartMock.mockReturnValue('2026-07-19')
    getProfileWeekEventsMock.mockResolvedValue([])
    getCalendarPrefsMock.mockResolvedValue(prefs)

    render(await ProfilePage(pageArgs('ada')))

    expect(screen.getByTestId('profile-week-view')).toHaveAttribute('data-use24h', expected)
  })
})

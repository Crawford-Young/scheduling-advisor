import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import * as React from 'react'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KEPT_CHAT_PREFIXES } from '@/lib/chat/kept-chat'
import { useProposalWhen } from '@/components/chat/clock-setting'
import { resetResponsiveSidebarForTests } from '@/components/layout/responsive-sidebar'
import {
  DEVICE_ENDPOINT,
  installPushBrowser,
  removePushBrowser,
} from '../../../tests/mocks/push-browser'
import AppLayout from './layout'

const redirectMock = vi.hoisted(() =>
  vi.fn((url: string): never => {
    throw new Error(`NEXT_REDIRECT:${url}`)
  }),
)
const toasterMounts = vi.hoisted(() => ({ count: 0 }))
const avatarImageProps = vi.hoisted(() => ({ latest: null as Record<string, unknown> | null }))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  AvatarImage: (props: Record<string, unknown>) => {
    avatarImageProps.latest = props
    return null
  },
  Toaster: () => {
    toasterMounts.count += 1
    return null
  },
}))
const SIGNED_IN = { user: { id: 'user-1', name: 'Ada Lovelace', image: null } }
const authMock = vi.hoisted(() => vi.fn())
const unsubscribeFromPush = vi.hoisted(() => vi.fn())
vi.mock('@/server/actions/push-subscriptions', () => ({
  subscribeToPush: vi.fn(),
  unsubscribeFromPush: (endpoint: string) => unsubscribeFromPush(endpoint),
}))
vi.mock('@/auth', () => ({ auth: () => authMock(), signOut: vi.fn() }))
const pathnameHeader = vi.hoisted(() => ({ value: null as string | null }))
vi.mock('next/headers', () => ({
  headers: async () =>
    new Headers(pathnameHeader.value === null ? {} : { 'x-pathname': pathnameHeader.value }),
}))
vi.mock('next/navigation', () => ({
  redirect: (url: string) => redirectMock(url),
  usePathname: () => '/calendar',
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}))
vi.mock('@/server/queries/tokens', () => ({ getTokenBalance: async () => 42 }))
vi.mock('@/db', () => ({
  db: { query: { users: { findFirst: async () => ({ username: 'ada' }) } } },
}))
vi.mock('@/components/layout/brand-mark', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/layout/brand-mark')>()),
  BrandMark: () => <span>Cybond</span>,
}))
vi.mock('@/components/layout/token-chip-live', () => ({ TokenChipLive: () => <span>tokens</span> }))
vi.mock('@/components/chat/chat-popup', () => ({
  ChatPopup: (props: object) => (
    <>
      <p data-testid="chat-popup">{JSON.stringify(props)}</p>
      <p data-testid="popup-times">{useProposalWhen().times('18:00', '18:30')}</p>
    </>
  ),
}))
const prefsMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/queries/calendar-prefs', () => ({
  getCalendarPrefsForUser: (userId: string) => prefsMock(userId),
}))
vi.mock('@/components/feedback/feedback-slot', () => ({ FeedbackSlot: () => null }))
vi.mock('@/components/reminders/session-reminders', () => ({ SessionReminders: () => null }))
vi.mock('@/components/sharing/sharing-setup-gate', () => ({ SharingSetupGate: () => null }))
const storedZoneMock = vi.hoisted(() => vi.fn())
vi.mock('@/server/queries/user-time-zone', () => ({
  getStoredTimeZone: (userId: string) => storedZoneMock(userId),
}))
vi.mock('@/components/layout/time-zone-capture', () => ({
  TimeZoneCapture: ({ storedTimeZone }: { readonly storedTimeZone: string }) => (
    <span data-testid="time-zone-capture">{storedTimeZone}</span>
  ),
}))
vi.mock('@/components/layout/pwa-bootstrap', () => ({
  PwaBootstrap: ({ vapidPublicKey }: { readonly vapidPublicKey: string }) => (
    <span data-testid="pwa-bootstrap" data-vapid-public-key={vapidPublicKey} />
  ),
}))
vi.mock('@/env', () => ({ env: { NEXT_PUBLIC_VAPID_PUBLIC_KEY: 'BAEC_v8' } }))
vi.mock('@/components/search/global-search', () => ({
  GlobalSearch: () => <input aria-label="Global search" />,
}))
vi.mock('@/components/layout/active-sidebar-item', () => ({
  ActiveSidebarItem: ({
    label,
    href,
    activePrefixes,
  }: {
    label: string
    href: string
    activePrefixes?: readonly string[]
  }) => (
    <a href={href} data-prefixes={activePrefixes?.join(' ')}>
      {label}
    </a>
  ),
}))

// A tap target of at least 40px on both axes: h-10/w-10 (2.5rem) or larger,
// min-h/min-w of the same, or an explicit size-10+.
const MIN_TARGET_UTILITY = String.raw`(?:10|11|12|14|16)`
function hasMinTarget(className: string): boolean {
  const height = new RegExp(String.raw`(?:^|\s)(?:min-)?(?:h|size)-${MIN_TARGET_UTILITY}(?:\s|$)`)
  const width = new RegExp(String.raw`(?:^|\s)(?:min-)?(?:w|size)-${MIN_TARGET_UTILITY}(?:\s|$)`)
  return height.test(className) && width.test(className)
}

async function renderLayout(): Promise<void> {
  render(await AppLayout({ children: <p>page body</p> }))
}

beforeEach(() => {
  authMock.mockReset().mockResolvedValue(SIGNED_IN)
  pathnameHeader.value = null
  redirectMock.mockClear()
  storedZoneMock.mockReset().mockResolvedValue('UTC')
  prefsMock.mockReset().mockResolvedValue(null)
  document.documentElement.removeAttribute('data-intro')
  localStorage.clear()
  resetResponsiveSidebarForTests()
})
afterEach(() => vi.restoreAllMocks())

describe('AppLayout signed out (#483)', () => {
  beforeEach(() => authMock.mockResolvedValue(null))

  it('sends the person to /login to come back to the page the proxy saw', async () => {
    pathnameHeader.value = '/calendar?view=week&date=2026-12-10'
    await expect(renderLayout()).rejects.toThrow('NEXT_REDIRECT')
    const url = new URL(redirectMock.mock.calls[0]?.[0] as string, 'https://x.test')
    expect(url.pathname).toBe('/login')
    expect(url.searchParams.get('callbackUrl')).toBe('/calendar?view=week&date=2026-12-10')
  })

  it.each(['//evil.test', 'https://evil.test', '/api/health'])(
    'falls back to bare /login for an unsafe address: %s',
    async (unsafe) => {
      pathnameHeader.value = unsafe
      await expect(renderLayout()).rejects.toThrow('NEXT_REDIRECT:/login')
    },
  )

  it('falls back to bare /login when there is no address header', async () => {
    await expect(renderLayout()).rejects.toThrow('NEXT_REDIRECT:/login')
  })
})

describe('AppLayout installable app (cybond-specs#5)', () => {
  it('mounts the service worker and install-prompt bootstrap in the app shell', async () => {
    await renderLayout()
    expect(screen.getByTestId('pwa-bootstrap')).toBeInTheDocument()
  })

  it('hands the bootstrap the current VAPID public key, to renew a rotated subscription', async () => {
    await renderLayout()
    expect(screen.getByTestId('pwa-bootstrap')).toHaveAttribute('data-vapid-public-key', 'BAEC_v8')
  })
})

describe('AppLayout stored time zone (#362)', () => {
  it('still renders, with no capture, when the stored zone cannot be read', async () => {
    const failure = new Error('db down')
    storedZoneMock.mockRejectedValueOnce(failure)
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await renderLayout()
    // reportError prints a copy rebuilt from the log allowlist, never the error itself (#267).
    expect(report).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Error', message: 'db down', stack: failure.stack }),
    )
    expect(screen.getByText('page body')).toBeInTheDocument()
    expect(screen.queryByTestId('time-zone-capture')).toBeNull()
  })

  it("hands the session user's stored zone to the capture", async () => {
    storedZoneMock.mockResolvedValueOnce('Europe/Paris')
    await renderLayout()
    expect(storedZoneMock).toHaveBeenCalledExactlyOnceWith('user-1')
    expect(screen.getByTestId('time-zone-capture')).toHaveTextContent('Europe/Paris')
  })
})

describe('AppLayout clock setting for the chat cards', () => {
  function Times(): React.JSX.Element {
    return <p data-testid="times">{useProposalWhen().times('18:00', '18:30')}</p>
  }
  const renderTimes = async (): Promise<void> => {
    render(await AppLayout({ children: <Times /> }))
  }

  it("follows the session user's 24-hour setting", async () => {
    prefsMock.mockResolvedValueOnce({ use24h: true })
    await renderTimes()
    expect(prefsMock).toHaveBeenCalledExactlyOnceWith('user-1')
    expect(screen.getByTestId('times')).toHaveTextContent('18:00 – 18:30')
    expect(screen.getByTestId('popup-times')).toHaveTextContent('18:00 – 18:30')
  })

  it('uses AM and PM for a person who never saved settings', async () => {
    await renderTimes()
    expect(screen.getByTestId('times')).toHaveTextContent('6:00 PM – 6:30 PM')
  })

  it('still renders, with AM and PM, when the setting cannot be read', async () => {
    prefsMock.mockRejectedValueOnce(new Error('db down'))
    const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await renderTimes()
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: 'db down' }))
    expect(screen.getByTestId('times')).toHaveTextContent('6:00 PM – 6:30 PM')
  })
})

describe('AppLayout sidebar footer', () => {
  it('keeps a reachable Sign out control when the sidebar is collapsed', async () => {
    localStorage.setItem('sidebar-collapsed', 'true')
    await renderLayout()

    expect(screen.getByLabelText('Main sidebar').className).toContain('w-14')
    const signOut = screen.getByRole('button', { name: 'Sign out' })
    expect(signOut).toBeVisible()
    expect(signOut.getAttribute('type')).toBe('submit')
  })

  it('gives the collapsed Sign out button a hit target of at least 40x40px', async () => {
    localStorage.setItem('sidebar-collapsed', 'true')
    await renderLayout()

    const signOut = screen.getByRole('button', { name: 'Sign out' })
    expect(hasMinTarget(signOut.className)).toBe(true)
  })

  it.each(['true', 'false'])(
    "clears this tab's kept chat data on Sign out (sidebar collapsed: %s)",
    async (collapsed) => {
      localStorage.setItem('sidebar-collapsed', collapsed)
      const keptKey = `${KEPT_CHAT_PREFIXES[0]}conv-1`
      sessionStorage.setItem(keptKey, '[]')
      await renderLayout()
      await act(async () => screen.getByRole('button', { name: 'Sign out' }).click())
      expect(sessionStorage.getItem(keptKey)).toBeNull()
    },
  )

  it.each(['true', 'false'])(
    'shows a focus ring on Sign out (collapsed: %s)',
    async (collapsed) => {
      localStorage.setItem('sidebar-collapsed', collapsed)
      await renderLayout()

      const signOut = screen.getByRole('button', { name: 'Sign out' })
      expect(signOut).toHaveClass(
        'focus-visible:ring-ring',
        'focus-visible:ring-2',
        'focus-visible:outline-none',
      )
      expect(signOut.className).toMatch(/(^| )rounded/)
    },
  )

  it.each([
    ['expanded', 'false'],
    ['collapsed', 'true'],
  ])('takes this device off push when Sign out is pressed (%s)', async (_state, collapsed) => {
    localStorage.setItem('sidebar-collapsed', collapsed)
    installPushBrowser()
    unsubscribeFromPush.mockReset().mockResolvedValue({ data: { success: true } })
    await renderLayout()
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(unsubscribeFromPush).toHaveBeenCalledWith(DEVICE_ENDPOINT))
    removePushBrowser()
  })

  it('keeps avatar, name and Sign out in the expanded sidebar', async () => {
    await renderLayout()

    const sidebar = screen.getByLabelText('Main sidebar')
    expect(sidebar.className).toContain('w-64')
    expect(within(sidebar).getByText('Ada Lovelace')).toBeInTheDocument()
    expect(within(sidebar).getByText('A')).toBeInTheDocument()
    expect(within(sidebar).getByRole('button', { name: 'Sign out' })).toBeInTheDocument()
  })
})

describe('AppLayout avatar and the feedback screenshot (#673)', () => {
  it('keeps the shell avatar out of the capture, so the CSP never refuses its fetch', async () => {
    await renderLayout()

    expect(avatarImageProps.latest).toMatchObject({ 'data-feedback-widget': '' })
  })
})

describe('AppLayout sidebar brand (cybond-specs#12)', () => {
  function crestIn(root: HTMLElement): SVGSVGElement {
    const crest = root.querySelector<SVGSVGElement>(
      'svg[aria-hidden="true"][viewBox="0 0 500 500"]',
    )
    if (!crest) throw new Error('no Twin Link crest')
    return crest
  }

  it('shows the Twin Link crest in the accent text tone beside the wordmark, no raster logo', async () => {
    await renderLayout()

    const sidebar = screen.getByLabelText('Main sidebar')
    const crest = crestIn(sidebar)
    expect(crest.getAttribute('class')?.split(/\s+/)).toEqual(
      expect.arrayContaining(['size-7', 'shrink-0', 'text-accent-text']),
    )
    expect(crest.nextElementSibling?.textContent).toBe('Cybond')
    expect(sidebar.querySelector('img[src*="cybond"]')).toBeNull()
  })

  it('keeps the crest and an accessible Cybond name on the collapsed rail', async () => {
    localStorage.setItem('sidebar-collapsed', 'true')
    await renderLayout()

    const sidebar = screen.getByLabelText('Main sidebar')
    expect(sidebar.className).toContain('w-14')
    crestIn(sidebar)
    expect(within(sidebar).getByText('Cybond')).toHaveClass('sr-only')
    expect(sidebar.querySelector('img[src*="cybond"]')).toBeNull()
  })
})

describe('AppLayout topbar and shell', () => {
  it('does not reserve symmetric 1fr flanks around search on every viewport', async () => {
    await renderLayout()

    const header = screen.getByRole('banner')
    const tokens = header.className.split(/\s+/)
    expect(tokens).not.toContain('grid-cols-[1fr_minmax(0,28rem)_1fr]')
  })

  it('pads the shell p-4 (16px gutters) on phones and sm:p-6 from sm up', async () => {
    await renderLayout()

    const body = screen.getByText('page body').parentElement as HTMLElement
    const tokens = body.className.split(/\s+/)
    expect(tokens).toContain('p-4')
    expect(tokens).toContain('sm:p-6')
    expect(tokens).not.toContain('p-3')
    expect(tokens).not.toContain('p-6')
  })

  it('grows the padded wrapper with its page, so the bottom gutter follows long content', async () => {
    await renderLayout()

    const body = screen.getByText('page body').parentElement as HTMLElement
    expect(body.parentElement).toBe(screen.getByRole('main'))
    expect(body).toHaveAttribute('data-app-content')
    // The skip link's address, for a press made before the page hydrates.
    expect(body).toHaveAttribute('id', 'main-content')
    const tokens = body.className.split(/\s+/)
    // At least main's height, never shrunk below its content: a fixed h-full
    // let a long page overflow past its own bottom padding.
    expect(tokens).toContain('flex-[1_0_auto]')
    expect(tokens).not.toContain('h-full')
  })

  it('clears the desktop Cy fab under the last row, except where the fab is hidden', async () => {
    await renderLayout()

    const tokens = (screen.getByText('page body').parentElement as HTMLElement).className.split(
      /\s+/,
    )
    // 96px: the fab's 56px, its 24px inset and a 16px gap. Phones have no fab.
    expect(tokens).toContain('md:pb-24')
    expect(tokens).toContain('md:has-[[data-no-fab]]:pb-6')
  })

  it('makes main a column flex box around the wrapper, so the wrapper fills it', () => {
    const css = readFileSync(path.resolve(__dirname, '../globals.css'), 'utf8')
    const rule = /main:has\(> \[data-app-content\]\)\s*\{([^}]*)\}/.exec(css)
    expect(rule).not.toBeNull()
    expect(rule![1]).toMatch(/display:\s*flex;/)
    expect(rule![1]).toMatch(/flex-direction:\s*column;/)
    // The scroller holds its absolute boxes (sr-only live regions), or they
    // overflow the fixed shell and a scroll-into-view shifts the whole app.
    expect(rule![1]).toMatch(/position:\s*relative;/)
  })

  it('pins the shell to the viewport by its insets, which AdSense never rewrites (#152)', async () => {
    await renderLayout()

    // AdSense writes `height: auto !important` on every ancestor of its slot
    // (and `min-height: 0px !important` on one with a min-height). A fixed box
    // with all four insets at 0 resolves an auto height to the viewport.
    const root = screen.getByRole('main').parentElement?.parentElement as HTMLElement
    const tokens = root.className.split(/\s+/)
    expect(tokens).toEqual(expect.arrayContaining(['fixed', 'inset-0', 'h-auto']))
    expect(tokens).not.toContain('h-screen')
  })

  it('keeps the top bar’s empty left flank before search, in the 1fr / search / 1fr grid', async () => {
    await renderLayout()

    const header = screen.getByRole('banner')
    expect(header.className.split(/\s+/)).toContain('sm:grid-cols-[1fr_minmax(0,28rem)_1fr]')
    const [flank, search] = Array.from(header.children)
    expect(flank).toBeEmptyDOMElement()
    expect(flank!.className).toBe('hidden sm:block')
    expect(search).toBe(within(header).getByLabelText('Global search'))
    expect(within(header).queryByRole('button', { name: /\(Next quote\)$/ })).toBeNull()
  })

  it('puts the quote line directly under the top bar, above the scrolling page (cybond-specs#35)', async () => {
    await renderLayout()

    const line = screen.getByRole('banner').nextElementSibling as HTMLElement
    expect(line).toHaveAttribute('data-quote-line')
    expect(within(line).getByRole('button', { name: /\(Next quote\)$/ })).toBeInTheDocument()
    expect(line.nextElementSibling).toBe(screen.getByRole('main'))
    expect(line).toHaveClass('max-md:hidden')
  })

  it('pads the topbar px-4 at every width, so search lines up with the page gutter', async () => {
    await renderLayout()

    const tokens = screen.getByRole('banner').className.split(/\s+/)
    expect(tokens).toContain('px-4')
    expect(tokens).not.toContain('px-3')
  })
})

describe('AppLayout navigation (company-ops#31 track 1b)', () => {
  const NAV = [
    ['Calendar', '/calendar'],
    ['Events', '/events'],
    ['Chat', '/reflections'],
    ['Friends', '/friends'],
    ['Me', '/me'],
  ]

  it('lists the five destinations plus Templates, Goals, Daily check-in and Settings in the sidebar, and nothing else', async () => {
    await renderLayout()

    const sidebar = screen.getByLabelText('Main sidebar')
    const links = within(sidebar).getAllByRole('link')
    expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ...NAV.slice(0, 2),
      ['Templates', '/templates'],
      ['Goals', '/goals'],
      ['Daily check-in', '/check-in'],
      ...NAV.slice(2),
      ['Settings', '/settings'],
    ])
  })

  it('keeps the sidebar’s Me lit on Tokens and the member’s own profile, not Settings or the check-in', async () => {
    await renderLayout()

    const me = within(screen.getByLabelText('Main sidebar')).getByRole('link', { name: 'Me' })
    expect(me).toHaveAttribute('data-prefixes', '/me /tokens /u/ada')
  })

  it('shows the five, without Goals, as a tab bar for phones', async () => {
    await renderLayout()

    const bar = screen.getByRole('navigation', { name: 'Main' })
    expect(
      within(bar)
        .getAllByRole('link')
        .map((link) => [link.textContent, link.getAttribute('href')]),
    ).toEqual(NAV)
    expect(within(bar).getByRole('link', { name: 'Calendar' })).toHaveAttribute(
      'aria-current',
      'page',
    )
  })

  it('hides the sidebar on phones, where the tab bar takes over', async () => {
    await renderLayout()

    expect(screen.getByLabelText('Main sidebar').className.split(/\s+/)).toContain('max-md:hidden')
  })

  it('ends the shell above the tab bar on phones', async () => {
    await renderLayout()

    const root = screen.getByRole('main').parentElement?.parentElement as HTMLElement
    expect(root.className.split(/\s+/)).toContain('max-md:bottom-(--tab-bar-clearance)')
  })

  it('keeps the shell out of the notch: top, left and right safe-area padding (landscape)', async () => {
    await renderLayout()

    const root = screen.getByRole('main').parentElement?.parentElement as HTMLElement
    expect(root.className.split(/\s+/)).toEqual(
      expect.arrayContaining([
        'pt-[env(safe-area-inset-top)]',
        'pl-[env(safe-area-inset-left)]',
        'pr-[env(safe-area-inset-right)]',
      ]),
    )
  })

  it('leaves toasts to the root layout, so a page never shows each one twice', async () => {
    toasterMounts.count = 0
    await renderLayout()

    expect(toasterMounts.count).toBe(0)
  })

  it('lets the page run under the iOS home indicator so the safe-area inset is real', async () => {
    const { viewport } = await import('./layout')
    expect(viewport).toEqual({ viewportFit: 'cover' })
  })
})

describe('AppLayout chat popup', () => {
  it('names no deal to the chat popup (cybond-specs#21)', async () => {
    await renderLayout()
    expect(screen.getByTestId('chat-popup')).toHaveTextContent(/^\{\}$/)
  })
})

describe('AppLayout intro splash (#128)', () => {
  it('plays the intro on an app page when the <head> gate marked this load', async () => {
    document.documentElement.setAttribute('data-intro', 'pending')
    await act(async () => {
      await renderLayout()
    })

    expect(screen.getByRole('status', { name: /cybond/i })).toBeInTheDocument()
  })

  it('shows no intro when this load is not marked', async () => {
    await act(async () => {
      await renderLayout()
    })

    expect(screen.queryByRole('status', { name: /cybond/i })).not.toBeInTheDocument()
    expect(document.querySelector('[data-intro-cover]')).toBeNull()
  })
})

describe('AppLayout sidebar initial', () => {
  it('draws the whole first grapheme of the name', async () => {
    authMock.mockResolvedValue({ user: { id: 'user-1', name: '🌻 Sunny', image: null } })
    render(await AppLayout({ children: null }))
    const sidebar = within(screen.getByLabelText('Main sidebar'))
    expect(sidebar.getAllByText('🌻').length).toBeGreaterThan(0)
  })
})

describe('AppLayout skip link', () => {
  it('puts "Skip to content" before everything else that takes focus', async () => {
    authMock.mockResolvedValue(SIGNED_IN)
    storedZoneMock.mockResolvedValue(null)
    prefsMock.mockResolvedValue(null)
    const { container } = render(await AppLayout({ children: <p>page</p> }))
    expect(container.querySelector('a[href], button, input')).toHaveTextContent('Skip to content')
  })
})

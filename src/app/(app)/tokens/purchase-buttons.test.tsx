import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { axe } from 'jest-axe'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { BillingButton, CheckoutButton } from './purchase-buttons'

const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: (...args: unknown[]) => toastErrorMock(...args) },
}))

// The real module but for the navigation itself, which a test must not run.
const redirectToLoginMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/login-callback', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/login-callback')>()),
  redirectToLogin: redirectToLoginMock,
}))

const originalLocation = window.location

beforeEach(() => {
  Object.defineProperty(window, 'location', {
    value: { href: '' },
    writable: true,
  })
})

afterEach(() => {
  toastErrorMock.mockReset()
  redirectToLoginMock.mockReset()
  Object.defineProperty(window, 'location', {
    value: originalLocation,
    writable: true,
  })
  vi.restoreAllMocks()
})

describe('CheckoutButton', () => {
  it('renders the provided label', () => {
    render(
      <CheckoutButton payload={{ type: 'subscription', tier: 'starter' }} label="Get Starter" />,
    )
    expect(screen.getByRole('button', { name: /get starter/i })).toBeInTheDocument()
  })

  it('is a 44px control, full width only from lg, so an offer row stays compact on phones', () => {
    render(
      <CheckoutButton payload={{ type: 'subscription', tier: 'starter' }} label="Get Starter" />,
    )
    expect(screen.getByRole('button')).toHaveClass('min-h-11', 'lg:w-full')
  })

  it('posts the correct subscription payload to /api/stripe/checkout', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      json: () => Promise.resolve({ url: 'https://checkout.stripe.com/pay/cs_test' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<CheckoutButton payload={{ type: 'subscription', tier: 'growth' }} label="Get Growth" />)
    fireEvent.click(screen.getByRole('button'))

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/stripe/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'subscription', tier: 'growth' }),
      })
    })
  })

  it('posts the correct pack payload to /api/stripe/checkout', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      json: () => Promise.resolve({ url: 'https://checkout.stripe.com/pay/cs_test' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<CheckoutButton payload={{ type: 'pack', pack: 'medium' }} label="Medium pack" />)
    fireEvent.click(screen.getByRole('button'))

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/stripe/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'pack', pack: 'medium' }),
      })
    })
  })

  it('redirects to stripe url on success', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        json: () => Promise.resolve({ url: 'https://checkout.stripe.com/pay/cs_test' }),
      }),
    )

    render(<CheckoutButton payload={{ type: 'subscription', tier: 'pro' }} label="Get Pro" />)
    fireEvent.click(screen.getByRole('button'))

    await vi.waitFor(() => {
      expect(window.location.href).toBe('https://checkout.stripe.com/pay/cs_test')
    })
  })

  it('does not redirect when no url returned', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve({ json: () => Promise.resolve({ error: 'Unauthorized' }) }),
    )

    render(<CheckoutButton payload={{ type: 'pack', pack: 'small' }} label="Small pack" />)
    fireEvent.click(screen.getByRole('button'))

    await vi.waitFor(() => {
      expect(screen.getByRole('button', { name: /small pack/i })).not.toBeDisabled()
    })
    expect(window.location.href).toBe('')
  })

  // #461: the proxy answers a signed-out call with 401; the person is sent to
  // sign in and comes back to this page, with no "Try again" that cannot work.
  it('sends a signed-out person to sign in when checkout answers 401', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ error: 'Unauthorized' }),
      }),
    )

    render(<CheckoutButton payload={{ type: 'pack', pack: 'small' }} label="Small pack" />)
    fireEvent.click(screen.getByRole('button'))

    await vi.waitFor(() => expect(redirectToLoginMock).toHaveBeenCalledExactlyOnceWith())
    expect(toastErrorMock).not.toHaveBeenCalled()
    expect(window.location.href).toBe('')
  })

  // A 401 is never trusted to carry a redirect of its own.
  it('ignores a url in a 401 answer', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ url: 'https://evil.example/' }),
      }),
    )

    render(<CheckoutButton payload={{ type: 'pack', pack: 'small' }} label="Small pack" />)
    fireEvent.click(screen.getByRole('button'))

    await vi.waitFor(() => expect(redirectToLoginMock).toHaveBeenCalledOnce())
    expect(window.location.href).toBe('')
  })

  it('toasts a generic error, never the server text, when checkout returns no url', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ error: 'Invalid request' }),
      }),
    )

    render(<CheckoutButton payload={{ type: 'pack', pack: 'small' }} label="Small pack" />)
    fireEvent.click(screen.getByRole('button'))

    await vi.waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith('Could not start checkout. Try again.')
    })
    expect(toastErrorMock).toHaveBeenCalledTimes(1)
    expect(window.location.href).toBe('')
  })

  it('toasts and re-enables the button when the checkout request throws', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')))

    render(<CheckoutButton payload={{ type: 'pack', pack: 'small' }} label="Small pack" />)
    fireEvent.click(screen.getByRole('button'))

    await vi.waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith('Could not start checkout. Try again.')
    })
    expect(screen.getByRole('button', { name: /small pack/i })).not.toBeDisabled()
  })

  it('does not toast when checkout returns a url', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ url: 'https://checkout.stripe.com/pay/cs_test' }),
      }),
    )

    render(<CheckoutButton payload={{ type: 'pack', pack: 'small' }} label="Small pack" />)
    fireEvent.click(screen.getByRole('button'))

    await vi.waitFor(() => {
      expect(window.location.href).toBe('https://checkout.stripe.com/pay/cs_test')
    })
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  it('shows loading state while fetching', async () => {
    let resolveJson!: (v: unknown) => void
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        json: () =>
          new Promise((res) => {
            resolveJson = res
          }),
      }),
    )

    render(
      <CheckoutButton payload={{ type: 'subscription', tier: 'starter' }} label="Get Starter" />,
    )
    fireEvent.click(screen.getByRole('button'))

    expect(await screen.findByRole('button', { name: /redirecting/i })).toBeDisabled()
    resolveJson({ url: undefined })
  })

  it('is disabled while loading', async () => {
    let resolveJson!: (v: unknown) => void
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        json: () =>
          new Promise((res) => {
            resolveJson = res
          }),
      }),
    )

    render(<CheckoutButton payload={{ type: 'pack', pack: 'large' }} label="Large pack" />)
    fireEvent.click(screen.getByRole('button'))

    const btn = await screen.findByRole('button', { name: /redirecting/i })
    expect(btn).toBeDisabled()
    resolveJson({ url: undefined })
  })
})

// The checkout route answers 409 to a person who has a subscription.
describe('CheckoutButton for a person with a subscription', () => {
  const PORTAL_URL = 'https://billing.stripe.com/p/session/1'
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<unknown>>()

  const answer = (status: number, body: unknown): Promise<unknown> =>
    Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) })

  /** Presses the plan button; checkout answers 409 and the portal route `portal`. */
  async function openDialog(portal: () => Promise<unknown>, label = 'Get Pro'): Promise<void> {
    fetchMock.mockReset()
    fetchMock.mockImplementation((url) =>
      url === '/api/stripe/portal' ? portal() : answer(409, { error: 'Already subscribed' }),
    )
    vi.stubGlobal('fetch', fetchMock)
    render(<CheckoutButton payload={{ type: 'subscription', tier: 'pro' }} label={label} />)
    const opener = screen.getByRole('button', { name: label })
    opener.focus()
    fireEvent.click(opener)
    await screen.findByRole('alertdialog')
  }

  it.each(['Get Pro', 'Switch to Pro'])('%s says so and offers billing', async (label) => {
    await openDialog(() => answer(200, { url: PORTAL_URL }), label)
    const dialog = screen.getByRole('alertdialog', { name: 'You already have a subscription' })
    expect(dialog).toHaveAccessibleDescription('You can manage it in billing.')
    expect(toastErrorMock).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    // The library's action button is red, for a delete; this one is an ordinary step.
    const action = screen.getByRole('button', { name: 'Open billing' })
    expect(action).toHaveClass('bg-primary')
    expect(action).not.toHaveClass('bg-destructive')
    expect(await axe(dialog)).toHaveNoViolations()
  })

  it('opens the billing portal and holds the dialog until it answers', async () => {
    let arrive!: (answer: unknown) => void
    await openDialog(() => new Promise((resolve) => (arrive = resolve)))
    fireEvent.click(screen.getByRole('button', { name: 'Open billing' }))
    expect(await screen.findByRole('button', { name: 'Redirecting…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Not now' })).toBeDisabled()
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' })
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()

    arrive({ ok: true, status: 200, json: () => Promise.resolve({ url: PORTAL_URL }) })
    await waitFor(() => expect(window.location.href).toBe(PORTAL_URL))
    expect(fetchMock).toHaveBeenLastCalledWith('/api/stripe/portal', { method: 'POST' })
  })

  it.each([
    ['Not now', () => fireEvent.click(screen.getByRole('button', { name: 'Not now' }))],
    ['Escape', () => fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' })],
  ])('closes on %s, opens nothing and gives focus back', async (_label, close) => {
    await openDialog(() => answer(200, { url: PORTAL_URL }))
    close()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Get Pro' })).toHaveFocus())
  })

  it('closes and says to try again when billing does not open', async () => {
    await openDialog(() => answer(503, { error: 'Unavailable' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open billing' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not open billing. Try again.'),
    )
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(window.location.href).toBe('')
  })

  it('shows the try-again message, not the dialog, when checkout answers 503', async () => {
    vi.stubGlobal('fetch', () => answer(503, { error: 'Unavailable' }))
    render(<CheckoutButton payload={{ type: 'subscription', tier: 'pro' }} label="Get Pro" />)
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not start checkout. Try again.'),
    )
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })
})

describe('BillingButton', () => {
  it('is a 44px tap target on phones', () => {
    render(<BillingButton label="Manage Growth" />)
    expect(screen.getByRole('button', { name: 'Manage Growth' })).toHaveClass('min-h-11')
  })

  it('takes the size of the offer it stands in', () => {
    render(<BillingButton label="Manage Growth" className="shrink-0 lg:w-full" />)
    expect(screen.getByRole('button')).toHaveClass('min-h-11', 'shrink-0', 'lg:w-full')
  })

  it('renders the provided label', () => {
    render(<BillingButton label="Manage Growth" />)
    expect(screen.getByRole('button', { name: 'Manage Growth' })).toBeInTheDocument()
  })

  it('calls /api/stripe/portal on click', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      json: () => Promise.resolve({ url: 'https://billing.stripe.com/portal/test' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<BillingButton label="Manage Growth" />)
    fireEvent.click(screen.getByRole('button'))

    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith('/api/stripe/portal', { method: 'POST' })
    })
  })

  it('redirects to portal url on success', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        json: () => Promise.resolve({ url: 'https://billing.stripe.com/portal/test' }),
      }),
    )

    render(<BillingButton label="Manage Growth" />)
    fireEvent.click(screen.getByRole('button'))

    await vi.waitFor(() => {
      expect(window.location.href).toBe('https://billing.stripe.com/portal/test')
    })
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  it('sends a signed-out person to sign in when the portal answers 401', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        ok: false,
        status: 401,
        json: () => Promise.resolve({ error: 'Unauthorized' }),
      }),
    )

    render(<BillingButton label="Manage Growth" />)
    fireEvent.click(screen.getByRole('button'))

    await vi.waitFor(() => expect(redirectToLoginMock).toHaveBeenCalledExactlyOnceWith())
    expect(toastErrorMock).not.toHaveBeenCalled()
    expect(window.location.href).toBe('')
  })

  it('toasts a generic error, never the server text, when the portal returns no url', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        ok: false,
        status: 400,
        json: () => Promise.resolve({ error: 'No subscription found' }),
      }),
    )

    render(<BillingButton label="Manage Growth" />)
    fireEvent.click(screen.getByRole('button'))

    await vi.waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith('Could not open billing. Try again.')
    })
    expect(window.location.href).toBe('')
  })

  it('toasts and re-enables the button when the portal response is not JSON', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        ok: false,
        status: 502,
        json: () => Promise.reject(new SyntaxError('Unexpected token <')),
      }),
    )

    render(<BillingButton label="Manage Growth" />)
    fireEvent.click(screen.getByRole('button'))

    await vi.waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith('Could not open billing. Try again.')
    })
    expect(screen.getByRole('button', { name: 'Manage Growth' })).not.toBeDisabled()
  })

  it('shows loading state while fetching', async () => {
    let resolveJson!: (v: unknown) => void
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        json: () =>
          new Promise((res) => {
            resolveJson = res
          }),
      }),
    )

    render(<BillingButton label="Manage Growth" />)
    fireEvent.click(screen.getByRole('button'))

    expect(await screen.findByRole('button', { name: /redirecting/i })).toBeDisabled()
    resolveJson({ url: undefined })
  })
})

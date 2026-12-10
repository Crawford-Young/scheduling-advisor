import { render, screen, fireEvent } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { CheckoutButton, ManageSubscriptionButton } from './purchase-buttons'

const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/ui', () => ({
  toast: { error: (...args: unknown[]) => toastErrorMock(...args) },
  Button: ({
    children,
    onClick,
    disabled,
    ...rest
  }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} disabled={disabled} {...rest}>
      {children}
    </button>
  ),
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

  it('is a 44px control, full width only from sm, so an offer row stays compact on phones', () => {
    render(
      <CheckoutButton payload={{ type: 'subscription', tier: 'starter' }} label="Get Starter" />,
    )
    expect(screen.getByRole('button')).toHaveClass('min-h-11', 'sm:w-full')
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

describe('ManageSubscriptionButton', () => {
  it('is a 44px tap target on phones', () => {
    render(<ManageSubscriptionButton />)
    expect(screen.getByRole('button', { name: /manage subscription/i })).toHaveClass('min-h-11')
  })

  it('renders manage subscription label', () => {
    render(<ManageSubscriptionButton />)
    expect(screen.getByRole('button', { name: /manage subscription/i })).toBeInTheDocument()
  })

  it('calls /api/stripe/portal on click', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      json: () => Promise.resolve({ url: 'https://billing.stripe.com/portal/test' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<ManageSubscriptionButton />)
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

    render(<ManageSubscriptionButton />)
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

    render(<ManageSubscriptionButton />)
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

    render(<ManageSubscriptionButton />)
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

    render(<ManageSubscriptionButton />)
    fireEvent.click(screen.getByRole('button'))

    await vi.waitFor(() => {
      expect(toastErrorMock).toHaveBeenCalledWith('Could not open billing. Try again.')
    })
    expect(screen.getByRole('button', { name: /manage subscription/i })).not.toBeDisabled()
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

    render(<ManageSubscriptionButton />)
    fireEvent.click(screen.getByRole('button'))

    expect(await screen.findByRole('button', { name: /redirecting/i })).toBeDisabled()
    resolveJson({ url: undefined })
  })
})

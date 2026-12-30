import { render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi, beforeAll, beforeEach } from 'vitest'
import { axe } from 'jest-axe'

// ── react mock ────────────────────────────────────────────────────────────────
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

// ── db mock ───────────────────────────────────────────────────────────────────
const mockFindFirst = vi.fn()

vi.mock('@/db', () => ({
  db: {
    query: {
      users: {
        findFirst: mockFindFirst,
      },
    },
  },
}))

vi.mock('@/db/schema', () => ({
  users: {},
}))

vi.mock('drizzle-orm', () => ({
  eq: vi.fn((_col, val) => val),
}))

// ── auth mock ─────────────────────────────────────────────────────────────────
vi.mock('@/auth', () => ({
  auth: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  redirect: vi.fn(),
}))

// ── query mocks ───────────────────────────────────────────────────────────────
vi.mock('@/server/queries/tokens', () => ({
  getTokenBalance: vi.fn(),
}))

vi.mock('@/server/queries/token-ledger', () => ({
  getTokenLedger: vi.fn(),
}))

// ── component mocks ───────────────────────────────────────────────────────────
// The ledger's Table primitives stay real: its markup and scroll container
// are what the a11y and overflow checks read.
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  Card: ({ children, ...rest }: React.HTMLAttributes<HTMLDivElement>) => (
    <div data-testid="card" {...rest}>
      {children}
    </div>
  ),
  CardContent: ({ children }: React.HTMLAttributes<HTMLDivElement>) => <div>{children}</div>,
  TokenChip: ({ balance }: { balance: number }) => (
    <span data-testid="token-chip">{balance} tokens</span>
  ),
  Badge: ({ children }: React.HTMLAttributes<HTMLDivElement>) => (
    <span data-testid="badge">{children}</span>
  ),
  Separator: () => <hr />,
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

vi.mock('./purchase-buttons', () => ({
  CheckoutButton: ({
    label,
    payload,
  }: {
    label: string
    payload: { type: string; tier?: string; pack?: string }
  }) => (
    // Flat attributes, not JSON: axe builds selectors from attribute values and
    // happy-dom rejects one holding quotes.
    <button
      data-testid="checkout-button"
      data-payload-type={payload.type}
      data-payload-item={payload.tier ?? payload.pack}
    >
      {label}
    </button>
  ),
  BillingButton: ({ label }: { label: string }) => (
    <button data-testid="billing-button">{label}</button>
  ),
}))

vi.mock('./token-banners', () => ({
  TokenBanners: ({ success, canceled }: { success: boolean; canceled: boolean }) => (
    <div
      data-testid="token-banners"
      data-success={String(success)}
      data-canceled={String(canceled)}
    >
      {success && <span>Thanks.</span>}
      {canceled && <span>Checkout canceled.</span>}
    </div>
  ),
}))

vi.mock('./plan-line', () => ({
  PlanLine: (props: { planName: string; customerId: string | null; timeZone: string }) => (
    <p data-testid="plan-line">{JSON.stringify(props)}</p>
  ),
  SwitchNote: ({ customerId }: { customerId: string }) => (
    <p data-testid="switch-note">{customerId}</p>
  ),
  LatePaymentLine: (props: { customerId: string; plans: readonly unknown[] }) => (
    <p data-testid="late-payment-line">{JSON.stringify(props)}</p>
  ),
}))

vi.mock('@/env', () => ({
  env: {
    STRIPE_PRICE_ID_STARTER: 'price_starter',
    STRIPE_PRICE_ID_GROWTH: 'price_growth',
    STRIPE_PRICE_ID_PRO: 'price_pro',
  },
}))

vi.mock('@/server/viewer-zone', () => ({
  getKnownViewerTimeZone: async () => 'America/New_York',
}))

vi.mock('./redeem-form', () => ({
  RedeemForm: () => <form data-testid="redeem-form" aria-label="Redeem" />,
}))

// ── helpers ───────────────────────────────────────────────────────────────────
import { auth } from '@/auth'
import { getTokenBalance } from '@/server/queries/tokens'
import { getTokenLedger } from '@/server/queries/token-ledger'

const mockLedger = [
  {
    id: 'led-1',
    type: 'monthly_grant' as const,
    amount: 100,
    createdAt: new Date('2026-06-10T12:00:00Z'),
  },
  {
    id: 'led-2',
    type: 'usage' as const,
    amount: -5,
    createdAt: new Date('2026-06-09T08:00:00Z'),
  },
]

beforeEach(() => {
  vi.mocked(auth).mockResolvedValue({ user: { id: 'user-1' } } as never)
  vi.mocked(getTokenBalance).mockResolvedValue(250)
  vi.mocked(getTokenLedger).mockResolvedValue(mockLedger)
  mockFindFirst.mockResolvedValue({
    id: 'user-1',
    plan: 'growth',
    tokenResetAt: new Date('2026-07-01'),
    stripeCustomerId: 'cus_test',
  })
})

describe('TokensPage', () => {
  // The page pulls in the library table and cards; a cold import in a clean CI worker can take
  // longer than a test's 5 s default, so pay for it once here instead of in whichever test is first.
  beforeAll(async () => {
    await import('./page')
  }, 30_000)

  // axe page-has-heading-one and heading-order (#104): one hidden h1 outside
  // the stagger (which would open a space-y gap for it), then no skipped level.
  it('names the page with one visually hidden h1 and skips no heading level', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    // getByRole throws unless exactly one h1 matches.
    const heading = screen.getByRole('heading', { level: 1 })
    expect(heading).toHaveTextContent('Tokens')
    expect(heading).toHaveClass('sr-only')
    expect(screen.getByTestId('stagger-reveal')).not.toContainElement(heading)
    expect(screen.getByRole('heading', { level: 2, name: 'Your balance' })).toBeInTheDocument()
    const levels = screen.getAllByRole('heading').map((h) => Number(h.tagName.slice(1)))
    levels.slice(1).forEach((level, index) => {
      expect(level - (levels[index] ?? level)).toBeLessThanOrEqual(1)
    })
  })

  it('offers a promotion code field in its own section after the packs', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    const section = screen.getByRole('region', { name: 'Redeem a code' })
    expect(within(section).getByTestId('redeem-form')).toBeInTheDocument()
    const packs = screen.getByRole('region', { name: 'One-time token packs' })
    expect(packs.compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('renders the token balance via TokenChip', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByTestId('token-chip')).toHaveTextContent('250')
  })

  it('says what tokens, a plan and no plan mean', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    expect(
      screen.getByText(
        'Tokens pay for chats with Cy. Letting other apps use your account needs a plan. The rest is free, with ads for people without a plan.',
      ),
    ).toBeInTheDocument()
  })

  it('renders all three tier names', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByRole('heading', { name: /starter/i })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /growth/i })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /pro/i })).toBeInTheDocument()
  })

  it('renders all three pack names', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByRole('heading', { name: /small pack/i })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /medium pack/i })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /large pack/i })).toBeInTheDocument()
  })

  it('scrolls the ledger table horizontally instead of overflowing the page', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))

    // The library Table's own wrapper is the scroller; a second one around it
    // would never overflow.
    const table = screen.getByRole('table')
    expect(table.parentElement).toHaveClass('overflow-auto')
  })

  it('renders ledger rows, naming chat spend after Cy', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    const table = screen.getByRole('table')
    expect(within(table).getByRole('columnheader', { name: 'Amount' })).toBeInTheDocument()
    expect(within(table).getByRole('cell', { name: 'Monthly grant' })).toBeInTheDocument()
    expect(within(table).getByRole('cell', { name: 'Cy chat' })).toBeInTheDocument()
    expect(within(table).getByRole('cell', { name: '+100' })).toBeInTheDocument()
    expect(within(table).getByRole('cell', { name: '-5' })).toBeInTheDocument()
    expect(screen.queryByText(/\bAI\b/)).not.toBeInTheDocument()
  })

  it('keeps the library table spacing on the ledger, with no override', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    const table = screen.getByRole('table')
    for (const head of within(table).getAllByRole('columnheader')) {
      expect(head).toHaveClass('h-10', 'px-3')
    }
    for (const cell of within(table).getAllByRole('cell')) {
      expect(cell).toHaveClass('h-12', 'px-3', 'py-1.5')
    }
    // The cell carries the 48px height, so no row sets its own.
    for (const row of within(table).getAllByRole('row')) {
      expect(row).not.toHaveClass('h-12')
    }
  })

  // The tone-as-text shades clear 4.5:1 in both themes; the base tones and the
  // raw palette (green-500 measured 2.2:1 on the light card) do not.
  it('colours credits and debits with the tone-as-text tokens', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByRole('cell', { name: '+100' })).toHaveClass('text-success-text')
    expect(screen.getByRole('cell', { name: '-5' })).toHaveClass('text-destructive-text')
  })

  it('lists a refund, and one with nothing left to take back as a plain zero', async () => {
    const createdAt = new Date('2026-06-10T12:00:00Z')
    vi.mocked(getTokenLedger).mockResolvedValue([
      { id: 'led-3', type: 'refund', amount: -180, createdAt },
      { id: 'led-4', type: 'refund', amount: 0, createdAt },
    ])
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getAllByRole('cell', { name: 'Refund' })).toHaveLength(2)
    expect(screen.getByRole('cell', { name: '-180' })).toHaveClass('text-destructive-text')
    expect(screen.getByRole('cell', { name: '0' })).toHaveClass('text-muted-foreground')
  })

  it('has no axe violations with a ledger', async () => {
    const { default: TokensPage } = await import('./page')
    render(<main>{await TokensPage({ searchParams: Promise.resolve({}) })}</main>)
    expect(await axe(document.body)).toHaveNoViolations()
  })

  it('passes success=true to TokenBanners when ?success=1', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({ success: '1' }) }))
    const banners = screen.getByTestId('token-banners')
    expect(banners).toHaveAttribute('data-success', 'true')
    expect(screen.getByText('Thanks.')).toBeInTheDocument()
  })

  it('passes success=false to TokenBanners when no success param', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    const banners = screen.getByTestId('token-banners')
    expect(banners).toHaveAttribute('data-success', 'false')
  })

  it('passes canceled=true to TokenBanners when ?canceled=1', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({ canceled: '1' }) }))
    const banners = screen.getByTestId('token-banners')
    expect(banners).toHaveAttribute('data-canceled', 'true')
  })

  it('highlights the current plan tier with Current badge', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByTestId('badge')).toHaveTextContent('Current')
  })

  const buttonsIn = (region: string): (string | null)[] =>
    within(screen.getByRole('region', { name: region }))
      .getAllByRole('button')
      .map((button) => button.textContent)

  it('opens billing from the current plan and offers a switch to the others', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    expect(buttonsIn('Monthly subscriptions')).toEqual([
      'Switch to Starter',
      'Manage Growth',
      'Switch to Pro',
      'Billing and receipts',
    ])
    expect(screen.getAllByTestId('billing-button').map((button) => button.textContent)).toEqual([
      'Manage Growth',
      'Billing and receipts',
    ])
  })

  it.each([null, 'comped'])(
    'offers every plan, and billing with a Stripe customer, to a person with the plan %j',
    async (plan) => {
      mockFindFirst.mockResolvedValueOnce({ id: 'user-1', plan, stripeCustomerId: 'cus_test' })
      const { default: TokensPage } = await import('./page')
      render(await TokensPage({ searchParams: Promise.resolve({}) }))
      expect(buttonsIn('Monthly subscriptions')).toEqual([
        'Get Starter',
        'Get Growth',
        'Get Pro',
        'Billing and receipts',
      ])
    },
  )

  it('offers no billing without a Stripe customer', async () => {
    mockFindFirst.mockResolvedValueOnce({ id: 'user-1', plan: 'comped', stripeCustomerId: null })
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    expect(screen.queryByTestId('billing-button')).not.toBeInTheDocument()
  })

  it("hands the plan line the plan, the row's own customer and the viewer's zone", async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    const line = within(screen.getByRole('region', { name: 'Your balance' })).getByTestId(
      'plan-line',
    )
    expect(JSON.parse(line.textContent)).toEqual({
      planName: 'Growth',
      customerId: 'cus_test',
      timeZone: 'America/New_York',
    })
  })

  // A comp is given once: no date of its own, even beside one left from an older plan.
  it.each([null, 'comped'])('shows no plan line to a person with the plan %j', async (plan) => {
    mockFindFirst.mockResolvedValueOnce({
      id: 'user-1',
      plan,
      tokenResetAt: new Date('2027-01-23'),
      stripeCustomerId: 'cus_test',
    })
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    expect(screen.queryByTestId('plan-line')).not.toBeInTheDocument()
    expect(screen.queryByText(/January/)).not.toBeInTheDocument()
  })

  it("hands the note on switching plans the row's own customer, beside the plans", async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    const plans = screen.getByRole('region', { name: 'Monthly subscriptions' })
    expect(within(plans).getByTestId('switch-note')).toHaveTextContent(/^cus_test$/)
  })

  it.each([
    [null, 'cus_test'],
    ['comped', 'cus_test'],
    ['growth', null],
  ])('says nothing of a switch with the plan %j and customer %j', async (plan, customer) => {
    mockFindFirst.mockResolvedValueOnce({ id: 'user-1', plan, stripeCustomerId: customer })
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    expect(screen.queryByTestId('switch-note')).not.toBeInTheDocument()
  })

  it.each([null, 'comped', 'growth'])(
    "looks for a late payment of the row's own customer with the plan %j",
    async (plan) => {
      mockFindFirst.mockResolvedValueOnce({ id: 'user-1', plan, stripeCustomerId: 'cus_test' })
      const { default: TokensPage } = await import('./page')
      render(await TokensPage({ searchParams: Promise.resolve({}) }))
      const line = within(screen.getByRole('region', { name: 'Your balance' })).getByTestId(
        'late-payment-line',
      )
      expect(JSON.parse(line.textContent)).toEqual({
        customerId: 'cus_test',
        hasPlan: plan !== null,
        plans: [
          expect.objectContaining({ name: 'Starter', priceId: 'price_starter' }),
          expect.objectContaining({ name: 'Growth', priceId: 'price_growth' }),
          expect.objectContaining({ name: 'Pro', priceId: 'price_pro' }),
        ],
      })
    },
  )

  it('looks for no late payment without a Stripe customer', async () => {
    mockFindFirst.mockResolvedValueOnce({ id: 'user-1', plan: null, stripeCustomerId: null })
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    expect(screen.queryByTestId('late-payment-line')).not.toBeInTheDocument()
  })

  it('shows empty ledger message when no entries', async () => {
    vi.mocked(getTokenLedger).mockResolvedValueOnce([])
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByText(/no token transactions yet/i)).toBeInTheDocument()
    expect(screen.getByText(/no token transactions yet/i).previousElementSibling?.tagName).toBe(
      'svg',
    )
  })

  it('redirects to /login when not authenticated', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    const { redirect } = await import('next/navigation')
    vi.mocked(redirect).mockImplementationOnce(() => {
      throw new Error('NEXT_REDIRECT')
    })
    const { default: TokensPage } = await import('./page')
    await expect(TokensPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('NEXT_REDIRECT')
    expect(redirect).toHaveBeenCalledWith('/login?callbackUrl=%2Ftokens')
  })

  // Layout (track 1b area 7): the balance is a header line, not a card, and
  // the offers are rows on phones (a 3-up grid from lg), never a card each.
  it('shows the balance as a header line beside its heading, not in a card', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    const header = screen.getByRole('heading', { level: 2, name: 'Your balance' }).parentElement
    expect(header).toContainElement(screen.getByTestId('token-chip'))
    expect(screen.getByRole('region', { name: 'Your balance' })).toBeInTheDocument()
    expect(header).toHaveClass('flex', 'items-center', 'justify-between')
    // Only the ledger keeps a card.
    expect(screen.getAllByTestId('card')).toHaveLength(1)
  })

  it.each([
    ['Monthly subscriptions', ['Starter', 'Growth', 'Pro']],
    ['One-time token packs', ['Small pack', 'Medium pack', 'Large pack']],
  ])('lists the %s offers as rows that become a 3-up grid from lg', async (name, offers) => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    const section = screen.getByRole('region', { name })
    const list = within(section).getByRole('list')
    expect(list).toHaveClass('lg:grid', 'lg:grid-cols-3')
    const items = within(list).getAllByRole('listitem')
    expect(items.map((item) => within(item).getByRole('heading').textContent)).toEqual(offers)
    items.forEach((item) => {
      expect(item).toHaveClass('min-h-12')
      expect(within(item).getAllByRole('button')).toHaveLength(1)
    })
  })

  it('separates sections with the 24px gap, not rules', async () => {
    const { default: TokensPage } = await import('./page')
    const { container } = render(await TokensPage({ searchParams: Promise.resolve({}) }))
    expect(container.querySelector('hr')).toBeNull()
    expect(screen.getByTestId('stagger-reveal')).toHaveClass('space-y-6')
  })

  it('wraps the page in a reveal ViewTransition with a StaggerReveal container', async () => {
    const { default: TokensPage } = await import('./page')
    render(await TokensPage({ searchParams: Promise.resolve({}) }))
    const viewTransition = screen.getByTestId('view-transition')
    expect(viewTransition).toHaveAttribute('data-enter', 'reveal-enter')
    expect(viewTransition).toHaveAttribute('data-default', 'none')
    const staggerReveal = screen.getByTestId('stagger-reveal')
    expect(staggerReveal).toHaveClass('mx-auto', 'max-w-5xl', 'space-y-6')
  })
})

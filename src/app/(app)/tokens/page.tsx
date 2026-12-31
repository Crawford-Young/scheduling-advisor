import type { Metadata } from 'next'
import { ViewTransition } from 'react'
import { auth } from '@/auth'
import { redirectToLoginAt } from '@/server/login-redirect'
import { db } from '@/db'
import { users } from '@/db/schema'
import { eq } from 'drizzle-orm'
import {
  Card,
  CardContent,
  TokenChip,
  Badge,
  StaggerReveal,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/lib/ui'
import { ReceiptText } from 'lucide-react'
import { EmptyPanel } from '@/components/common/empty-panel'
import { getTokenBalance } from '@/server/queries/tokens'
import { getTokenLedger, type LedgerEntry } from '@/server/queries/token-ledger'
import { getKnownViewerTimeZone } from '@/server/viewer-zone'
import { LatePaymentLine, PlanLine, SwitchNote } from './plan-line'
import { BillingButton, CheckoutButton } from './purchase-buttons'
import { TokenBanners } from './token-banners'
import { RedeemForm } from './redeem-form'
import { CARD_TITLE_CLASS } from '@/lib/card-heading'
import { cn } from '@/lib/utils'
import { env } from '@/env'

export const metadata: Metadata = { title: 'Tokens | Cybond' }

const TIERS = [
  {
    tier: 'starter',
    name: 'Starter',
    price: '$5/mo',
    credits: 200,
    priceId: env.STRIPE_PRICE_ID_STARTER,
  },
  {
    tier: 'growth',
    name: 'Growth',
    price: '$12/mo',
    credits: 600,
    priceId: env.STRIPE_PRICE_ID_GROWTH,
  },
  { tier: 'pro', name: 'Pro', price: '$25/mo', credits: 1500, priceId: env.STRIPE_PRICE_ID_PRO },
] as const

const PACKS = [
  { pack: 'small', name: 'Small pack', price: '$3', credits: 100 },
  { pack: 'medium', name: 'Medium pack', price: '$8', credits: 300 },
  { pack: 'large', name: 'Large pack', price: '$18', credits: 750 },
] as const

const LEDGER_TYPE_LABELS: Record<LedgerEntry['type'], string> = {
  monthly_grant: 'Monthly grant',
  purchase: 'Purchase',
  usage: 'Cy chat',
  promotion: 'Promotion',
  refund: 'Refund',
}

// By the amount's sign: a refund with nothing left to take back is a zero.
const AMOUNT_CLASS: Readonly<Record<number, string>> = {
  [-1]: 'text-destructive-text',
  0: 'text-muted-foreground',
  1: 'text-success-text',
}

// Offers: hairline-separated 48px+ rows on phones; from lg a 3-up grid of
// bordered cards (repeated comparable objects), one button each.
const OFFER_LIST_CLASS = 'divide-border divide-y lg:grid lg:grid-cols-3 lg:gap-4 lg:divide-y-0'
const OFFER_CLASS =
  'flex min-h-12 items-center justify-between gap-3 py-2 max-[20rem]:flex-col max-[20rem]:items-start lg:flex-col lg:items-stretch lg:rounded-xl lg:border lg:bg-card lg:p-4'

interface TokensPageProps {
  readonly searchParams: Promise<{ success?: string; canceled?: string }>
}

export default async function TokensPage({ searchParams }: TokensPageProps) {
  const session = await auth()
  if (!session?.user?.id) redirectToLoginAt('/tokens')
  const { success, canceled } = await searchParams

  const [balance, ledger, user, timeZone] = await Promise.all([
    getTokenBalance(session.user.id),
    getTokenLedger(session.user.id),
    db.query.users.findFirst({ where: eq(users.id, session.user.id) }),
    getKnownViewerTimeZone(),
  ])
  // Undefined without a plan and for a comp, which has no renewal.
  const paidTier = TIERS.find(({ tier }) => tier === user?.plan)

  return (
    <ViewTransition enter="reveal-enter" default="none">
      {/* The hidden h1 sits outside StaggerReveal, which would wrap it in an
          in-flow box and open a space-y gap for it. */}
      <div>
        <h1 className="sr-only">Tokens</h1>
        <StaggerReveal className="mx-auto max-w-5xl space-y-6">
          <TokenBanners success={success === '1'} canceled={canceled === '1'} />

          {/* Balance: a header line, not a card */}
          <section aria-labelledby="balance-heading" className="space-y-2">
            <div className="flex items-center justify-between gap-3">
              <h2 id="balance-heading" className={CARD_TITLE_CLASS}>
                Your balance
              </h2>
              <TokenChip balance={balance} className="text-2xl" />
            </div>
            {user?.stripeCustomerId && (
              <LatePaymentLine
                customerId={user.stripeCustomerId}
                hasPlan={user.plan !== null}
                plans={TIERS}
              />
            )}
            {paidTier && (
              <PlanLine
                planName={paidTier.name}
                customerId={user?.stripeCustomerId ?? null}
                timeZone={timeZone}
              />
            )}
            <p className="text-muted-foreground text-sm">
              Tokens pay for chats with Cy. Letting other apps use your account needs a plan. The
              rest is free, with ads for people without a plan.
            </p>
          </section>

          {/* Subscription tiers */}
          <section aria-labelledby="tiers-heading">
            <h2 id="tiers-heading" className="text-foreground mb-2 text-lg font-semibold">
              Monthly subscriptions
            </h2>
            <ul className={OFFER_LIST_CLASS}>
              {TIERS.map(({ tier, name, price, credits }) => {
                const isCurrent = paidTier?.tier === tier
                return (
                  <li
                    key={tier}
                    className={cn(OFFER_CLASS, isCurrent && 'lg:ring-primary lg:ring-2')}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <h3 className="text-base font-semibold">{name}</h3>
                        {isCurrent && (
                          <Badge variant="default" className="text-xs">
                            Current
                          </Badge>
                        )}
                      </div>
                      <p className="text-muted-foreground text-sm">
                        {price} · {credits} tokens / month
                      </p>
                    </div>
                    {isCurrent ? (
                      <BillingButton label={`Manage ${name}`} className="shrink-0 lg:w-full" />
                    ) : (
                      <CheckoutButton
                        payload={{ type: 'subscription', tier }}
                        label={paidTier ? `Switch to ${name}` : `Get ${name}`}
                      />
                    )}
                  </li>
                )
              })}
            </ul>
            {user?.stripeCustomerId && (
              <div className="mt-4 space-y-2">
                <BillingButton label="Billing and receipts" />
                {paidTier && <SwitchNote customerId={user.stripeCustomerId} />}
              </div>
            )}
          </section>

          {/* Token packs */}
          <section aria-labelledby="packs-heading">
            <h2 id="packs-heading" className="text-foreground mb-2 text-lg font-semibold">
              One-time token packs
            </h2>
            <ul className={OFFER_LIST_CLASS}>
              {PACKS.map(({ pack, name, price, credits }) => (
                <li key={pack} className={OFFER_CLASS}>
                  <div className="min-w-0 flex-1">
                    <h3 className="text-base font-semibold">{name}</h3>
                    <p className="text-muted-foreground text-sm">
                      {price} · {credits} tokens
                    </p>
                  </div>
                  <CheckoutButton payload={{ type: 'pack', pack }} label={`Buy ${name}`} />
                </li>
              ))}
            </ul>
          </section>

          {/* Promotion codes (cybond-specs#21) */}
          <section aria-labelledby="redeem-heading">
            <h2 id="redeem-heading" className="text-foreground mb-2 text-lg font-semibold">
              Redeem a code
            </h2>
            <RedeemForm />
          </section>

          {/* Ledger */}
          <section aria-labelledby="ledger-heading">
            <h2 id="ledger-heading" className="text-foreground mb-2 text-lg font-semibold">
              Token history
            </h2>
            {ledger.length === 0 ? (
              <EmptyPanel icon={ReceiptText} title="No token transactions yet." className="py-6" />
            ) : (
              <Card>
                <CardContent className="p-0">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Type</TableHead>
                        <TableHead className="text-right">Amount</TableHead>
                        <TableHead className="text-right">Date</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {ledger.map((entry) => (
                        <TableRow key={entry.id}>
                          <TableCell>{LEDGER_TYPE_LABELS[entry.type]}</TableCell>
                          <TableCell
                            className={`text-right font-mono tabular-nums ${
                              AMOUNT_CLASS[Math.sign(entry.amount)]
                            }`}
                          >
                            {entry.amount > 0 ? `+${entry.amount}` : entry.amount}
                          </TableCell>
                          <TableCell className="text-muted-foreground text-right font-mono whitespace-nowrap tabular-nums">
                            {new Date(entry.createdAt).toLocaleDateString(undefined, {
                              month: 'short',
                              day: 'numeric',
                              year: 'numeric',
                            })}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              </Card>
            )}
          </section>
        </StaggerReveal>
      </div>
    </ViewTransition>
  )
}

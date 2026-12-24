import Stripe from 'stripe'

// An in-memory Stripe with state, for tests only. The real SDK talks to it
// through a fetch function, so the parameters on the wire, the paging and the
// error objects are the SDK's own and nothing reaches the network. A list
// answers newest first, as Stripe does, and never more than `pageSize` a page.

export interface FakeSession {
  readonly id: string
  readonly object: 'checkout.session'
  readonly created: number
  readonly mode: string
  readonly client_reference_id: string | null
  readonly metadata: Readonly<Record<string, string>>
  readonly url: string | null
  status: 'open' | 'complete' | 'expired'
  customer: string | null
  customer_details: { readonly email: string | null } | null
  subscription: string | null
  payment_intent: string | null
}

export interface FakeSubscription {
  readonly id: string
  readonly object: 'subscription'
  readonly created: number
  readonly customer: string
  readonly metadata: Readonly<Record<string, string>>
  status: string
  cancel_at_period_end: boolean
  cancel_at: number | null
  items: FakeItems
}

export interface FakeItems {
  readonly data: readonly {
    readonly price: { readonly id: string }
    readonly current_period_end: number
  }[]
}

/** What a payment paid for. Only with `expand` is the invoice itself sent, else its id. */
interface FakeInvoicePayment {
  readonly id: string
  readonly object: 'invoice_payment'
  readonly payment_intent: string
  readonly invoice: Readonly<{ id: string } & Record<string, unknown>>
}

interface FakeCustomer {
  readonly id: string
  readonly object: 'customer'
  readonly email: string | null
  readonly metadata: Readonly<Record<string, string>>
  deleted?: true
}

export interface StripeCall {
  readonly method: string
  readonly path: string
  readonly params: Readonly<Record<string, string>>
  readonly idempotencyKey: string | null
}

interface ApiErrorBody {
  readonly type: string
  readonly message: string
  readonly code?: string
  readonly param?: string
}

/** Thrown from a hook (or a handler), it becomes the HTTP error answer Stripe would send. */
export class FakeApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: ApiErrorBody,
  ) {
    super(body.message)
  }
}

const BAD_REQUEST = 400
const NOT_FOUND = 404
const DEFAULT_PAGE_SIZE = 100
const FIRST_CREATED = 1_790_000_000
const PERIOD_END = 1_800_000_000

/** A subscription's one item, on this price. */
export function itemsOn(price: string): FakeItems {
  return { data: [{ price: { id: price }, current_period_end: PERIOD_END }] }
}

function noSuch(kind: string, id: string, param: string, status: number): FakeApiError {
  return new FakeApiError(status, {
    type: 'invalid_request_error',
    code: 'resource_missing',
    param,
    message: `No such ${kind}: '${id}'`,
  })
}

/** `metadata[tier]=pro` and the like, read back out of the form encoding. */
function nested(params: Readonly<Record<string, string>>, name: string): Record<string, string> {
  const found: Record<string, string> = {}
  for (const [key, value] of Object.entries(params)) {
    if (key.startsWith(`${name}[`) && key.endsWith(']')) {
      found[key.slice(name.length + 1, -1)] = value
    }
  }
  return found
}

export class FakeStripe {
  readonly customers = new Map<string, FakeCustomer>()
  /** Oldest first. */
  readonly sessions: FakeSession[] = []
  /** Oldest first. */
  readonly subscriptions: FakeSubscription[] = []
  /** Oldest first. */
  readonly invoicePayments: FakeInvoicePayment[] = []
  /** Every request, in the order it reached the fake. */
  readonly calls: StripeCall[] = []
  pageSize = DEFAULT_PAGE_SIZE
  /**
   * Runs before a request takes effect: awaited, so a test can hold it. A
   * thrown FakeApiError is Stripe's answer, anything else a lost connection.
   */
  before: (call: StripeCall) => void | Promise<void> = () => undefined
  /** Runs once the request has taken effect: a throw here loses only the answer. */
  after: (call: StripeCall) => void | Promise<void> = () => undefined
  readonly client: Stripe

  private count = 0

  constructor() {
    this.client = new Stripe('sk_test_fake', {
      httpClient: Stripe.createFetchHttpClient((url, init) => this.fetch(String(url), init)),
      maxNetworkRetries: 0,
      telemetry: false,
    })
  }

  addCustomer(email: string | null = null, metadata: Record<string, string> = {}): string {
    const id = this.nextId('cus')
    this.customers.set(id, { id, object: 'customer', email, metadata })
    return id
  }

  addSubscription(
    customer: string,
    status = 'active',
    over: Partial<FakeSubscription> = {},
  ): FakeSubscription {
    const subscription: FakeSubscription = {
      id: this.nextId('sub'),
      object: 'subscription',
      created: this.nextCreated(),
      customer,
      metadata: {},
      status,
      cancel_at_period_end: false,
      cancel_at: null,
      items: itemsOn('price_pro'),
      ...over,
    }
    this.subscriptions.push(subscription)
    return subscription
  }

  addSession(over: Partial<FakeSession> = {}): FakeSession {
    const id = this.nextId('cs')
    const session: FakeSession = {
      id,
      object: 'checkout.session',
      created: this.nextCreated(),
      mode: 'subscription',
      client_reference_id: null,
      metadata: {},
      url: `https://checkout.stripe.com/c/pay/${id}`,
      status: 'open',
      customer: null,
      customer_details: null,
      subscription: null,
      payment_intent: null,
      ...over,
    }
    this.sessions.push(session)
    return session
  }

  addInvoicePayment(paymentIntent: string, invoice: FakeInvoicePayment['invoice']): void {
    this.invoicePayments.push({
      id: this.nextId('inpay'),
      object: 'invoice_payment',
      payment_intent: paymentIntent,
      invoice,
    })
  }

  /** The person pays on the session's page. False when the page no longer takes a payment. */
  pay(id: string, email = 'person@example.com'): boolean {
    const session = this.sessions.find((s) => s.id === id)
    if (session?.status !== 'open') return false
    session.status = 'complete'
    session.customer_details = { email }
    if (session.mode === 'subscription') {
      session.customer ??= this.addCustomer(email)
      session.subscription = this.addSubscription(session.customer).id
    }
    return true
  }

  private nextId(prefix: string): string {
    this.count += 1
    return `${prefix}_${this.count}`
  }

  private nextCreated(): number {
    return FIRST_CREATED + this.count
  }

  private async fetch(url: string, init?: RequestInit): Promise<Response> {
    const { pathname, searchParams } = new URL(url)
    const method = init?.method ?? 'GET'
    const sent = method === 'GET' ? searchParams : new URLSearchParams(String(init?.body ?? ''))
    const call: StripeCall = {
      method,
      path: pathname.replace('/v1/', ''),
      params: Object.fromEntries(sent),
      idempotencyKey: new Headers(init?.headers).get('Idempotency-Key'),
    }
    this.calls.push(call)
    try {
      await this.before(call)
      const body = JSON.stringify(this.answer(call))
      await this.after(call)
      return new Response(body, { status: 200 })
    } catch (error) {
      if (!(error instanceof FakeApiError)) throw error
      return new Response(JSON.stringify({ error: error.body }), { status: error.status })
    }
  }

  private answer(call: StripeCall): unknown {
    const [resource, ...rest] = call.path.split('/')
    if (resource === 'checkout') return this.checkout(call, rest[1], rest[2])
    if (resource === 'subscriptions') {
      return rest[0] === undefined
        ? this.listSubscriptions(call)
        : this.oneSubscription(call, rest[0])
    }
    if (resource === 'invoice_payments') {
      const intent = call.params['payment[payment_intent]']
      return this.page(
        call,
        this.invoicePayments
          .filter((payment) => payment.payment_intent === intent)
          .map((payment) =>
            call.params['expand[0]'] === 'data.invoice'
              ? payment
              : { ...payment, invoice: payment.invoice.id },
          ),
      )
    }
    if (resource === 'customers') return this.customer(call, rest[0])
    if (resource === 'billing_portal') {
      this.liveCustomer(call.params.customer!)
      return { url: `https://billing.stripe.com/p/session/${call.params.customer}` }
    }
    throw new Error(`fake Stripe has no ${call.method} ${call.path}`)
  }

  private checkout(call: StripeCall, id?: string, action?: string): unknown {
    const { method, params } = call
    if (id === undefined && method === 'GET') {
      const email = params['customer_details[email]']
      return this.page(
        call,
        this.sessions.filter(
          (s) =>
            (params.status === undefined || s.status === params.status) &&
            (params.subscription === undefined || s.subscription === params.subscription) &&
            (params.payment_intent === undefined || s.payment_intent === params.payment_intent) &&
            (email === undefined || s.customer_details?.email === email),
        ),
      )
    }
    if (id === undefined) {
      if (params.customer !== undefined) this.liveCustomer(params.customer)
      return this.addSession({
        mode: params.mode,
        client_reference_id: params.client_reference_id ?? null,
        customer: params.customer ?? null,
        metadata: nested(params, 'metadata'),
      })
    }
    const session = this.sessions.find((s) => s.id === id)
    if (!session) throw noSuch('checkout.session', id, 'session', NOT_FOUND)
    if (action === 'expire') {
      if (session.status !== 'open') {
        throw new FakeApiError(BAD_REQUEST, {
          type: 'invalid_request_error',
          message: `Only Checkout Sessions with a status in ["open"] can be expired. This one is ${session.status}.`,
        })
      }
      session.status = 'expired'
    }
    return session
  }

  private listSubscriptions(call: StripeCall): unknown {
    const { customer, status } = call.params
    this.liveCustomer(customer!)
    return this.page(
      call,
      this.subscriptions.filter(
        (s) =>
          s.customer === customer &&
          (status === 'all' ||
            (status === undefined ? s.status !== 'canceled' : s.status === status)),
      ),
    )
  }

  /** Reads one, or cancels it with a DELETE. An ended one cannot be cancelled again. */
  private oneSubscription(call: StripeCall, id: string): FakeSubscription {
    const subscription = this.subscriptions.find((s) => s.id === id)
    const canceling = call.method === 'DELETE'
    if (!subscription || (canceling && subscription.status === 'canceled')) {
      throw noSuch('subscription', id, 'id', NOT_FOUND)
    }
    if (canceling) subscription.status = 'canceled'
    return subscription
  }

  private customer(call: StripeCall, id?: string): unknown {
    if (id !== undefined) {
      const customer = this.customers.get(id)
      if (!customer) throw noSuch('customer', id, 'id', NOT_FOUND)
      return customer.deleted ? { id, object: 'customer', deleted: true } : customer
    }
    const created = this.addCustomer(call.params.email ?? null, nested(call.params, 'metadata'))
    return this.customers.get(created)
  }

  private liveCustomer(id: string): void {
    const customer = this.customers.get(id)
    if (!customer || customer.deleted) throw noSuch('customer', id, 'customer', BAD_REQUEST)
  }

  private page(call: StripeCall, oldestFirst: readonly { readonly id: string }[]): unknown {
    const newestFirst = [...oldestFirst].reverse()
    const cursor = call.params.starting_after
    const start = cursor === undefined ? 0 : newestFirst.findIndex((row) => row.id === cursor) + 1
    const size = Math.min(this.pageSize, Number(call.params.limit ?? this.pageSize))
    return {
      object: 'list',
      url: `/v1/${call.path}`,
      data: newestFirst.slice(start, start + size),
      has_more: start + size < newestFirst.length,
    }
  }
}

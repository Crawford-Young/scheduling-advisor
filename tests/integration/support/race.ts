// Playing a race against a core write on a real Postgres (neon-http has no
// interactive transactions): the helpers wrap the fetch every statement leaves
// through, the Neon driver's, sent on to the shim. Shared by the pg suites
// (docs/agents/testing-and-qa.md, "Postgres integration tests"); each suite
// calls `restoreFetch()` in its own `afterEach`.

/** The fetch every statement leaves through: the Neon driver's, sent on to the shim. */
const send = globalThis.fetch

/** Puts back the plain fetch: whatever a helper below installed is gone. */
export function restoreFetch(): void {
  globalThis.fetch = send
}

/**
 * The SQL of every statement in a request the Neon driver is about to send,
 * each without its leading indent: one for a query, each of a batch's in
 * order, none for any other request.
 */
export function statementsOf(init: RequestInit | undefined): string[] {
  if (typeof init?.body !== 'string') return []
  const body = JSON.parse(init.body) as { query?: unknown; queries?: unknown }
  const queries = Array.isArray(body.queries) ? (body.queries as unknown[]) : [body]
  return queries.flatMap((query) => {
    const text = (query as { query?: unknown } | null)?.query
    return typeof text === 'string' ? [text.trimStart()] : []
  })
}

/**
 * Plays the race a write's own WHERE (or lock) is there for: `change` runs
 * once, after every read in front of the write has answered and just before
 * the first request holding a statement that begins with `statement` is sent,
 * alone or in a batch (a batch is one transaction: nothing lands between its
 * statements from here). That request then reaches Postgres exactly as it was
 * built; nothing of it is mocked. Answers whether the change ran.
 */
export function justBefore(statement: string, change: () => Promise<unknown>): () => boolean {
  let ran = false
  globalThis.fetch = async (input, init) => {
    if (statementsOf(init).some((sql) => sql.startsWith(statement))) {
      // Back to the plain fetch first: the change's own statements pass through.
      globalThis.fetch = send
      await change()
      ran = true
    }
    return send(input, init)
  }
  return () => ran
}

/**
 * Plays the race between two reads sent side by side: `change` runs once, when
 * the statement `first` picks has answered and before the one `second` picks is
 * sent, whichever of the two left first. Answers whether the change ran.
 */
export function betweenReads(
  first: (sql: string) => boolean,
  second: (sql: string) => boolean,
  change: () => Promise<unknown>,
): () => boolean {
  let ran = false
  let release = (): void => undefined
  const answered = new Promise<void>((resolve) => {
    release = resolve
  })
  globalThis.fetch = async (input, init) => {
    const sent = statementsOf(init)
    if (sent.some(first)) {
      try {
        return await send(input, init)
      } finally {
        release()
      }
    }
    if (sent.some(second)) {
      await answered
      // Back to the plain fetch first: the change's own statements pass through.
      globalThis.fetch = send
      await change()
      ran = true
    }
    return send(input, init)
  }
  return () => ran
}

/** How the wait of a held transaction begins, for a read of `pg_stat_activity`. */
export const HOLD_STATEMENT = 'do $$'
/**
 * A held transaction's own `deadlock_timeout` (a superuser setting, as the
 * e2e database's user is). The side whose timer runs out first aborts ITSELF,
 * and the other side keeps the server's 1s: the held one is the survivor.
 */
const HELD_DEADLOCK_TIMEOUT = '10s'
const HOLD_POLL_SECONDS = 0.02
/** About 8 seconds, inside a test's own timeout. */
const HOLD_POLLS = 400

/**
 * Waits inside Postgres until `waiters` other connections to this database wait
 * on a lock, whichever statement they are in; raises when they never do, so a
 * race that was not played fails instead of passing.
 */
const holdSql = (waiters: number): string => `${HOLD_STATEMENT}
  declare polls integer := 0;
  begin
    while (
      select count(*) from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock'
    ) < ${waiters} loop
      polls := polls + 1;
      if polls > ${HOLD_POLLS} then
        raise exception 'fewer than ${waiters} other connections ever waited on a lock';
      end if;
      perform pg_sleep(${HOLD_POLL_SECONDS});
      -- pg_stat_activity is read once per transaction unless the snapshot is cleared.
      perform pg_stat_clear_snapshot();
    end loop;
  end $$`

interface HeldTransaction {
  /** Whether the transaction was sent. */
  readonly sent: () => boolean
  /**
   * The SQLSTATE of every request Postgres refused since, a deadlock the app
   * answered for included.
   */
  readonly refused: readonly string[]
}

/** Sends one request, and adds its SQLSTATE to `refused` when Postgres refuses it. */
async function sendRecording(
  refused: string[],
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const response = await send(input, init)
  if (!response.ok) {
    const { code } = (await response.clone().json()) as { code?: string }
    refused.push(code ?? 'no SQLSTATE')
  }
  return response
}

/**
 * Holds one transaction of the app's own open in its middle. The first request
 * with a statement that begins with `request` keeps every statement it has,
 * and right after the first one `after` picks it waits, its locks held, until
 * `waiters` other connections wait on a lock (`holdSql`). A single query is
 * sent as a batch of one. The results of what was added are taken out of the
 * answer, so the app reads its own.
 */
export function holdAfter(
  request: string,
  after: (sql: string) => boolean,
  waiters = 1,
): HeldTransaction {
  let sent = false
  const refused: string[] = []
  const recorded = (input: RequestInfo | URL, init?: RequestInit) =>
    sendRecording(refused, input, init)
  globalThis.fetch = async (input, init) => {
    const statements = statementsOf(init)
    if (sent || !statements.some((sql) => sql.startsWith(request))) return recorded(input, init)
    sent = true
    const at = statements.findIndex(after)
    if (at === -1) throw new Error(`no statement to hold after in the request with ${request}`)

    const body = JSON.parse(init!.body as string) as { queries?: unknown[] }
    const own = body.queries ?? [body]
    const queries = [
      {
        query: `select set_config('deadlock_timeout', '${HELD_DEADLOCK_TIMEOUT}', true)`,
        params: [],
      },
      ...own.slice(0, at + 1),
      { query: holdSql(waiters), params: [] },
      ...own.slice(at + 1),
    ]
    const response = await recorded(input, { ...init, body: JSON.stringify({ queries }) })
    if (!response.ok) return response
    const { results } = (await response.json()) as { results: unknown[] }
    const kept = [...results.slice(1, at + 2), ...results.slice(at + 3)]
    return Response.json(body.queries === undefined ? kept[0] : { results: kept })
  }
  return { sent: () => sent, refused }
}

/** Records the SQL of every statement sent from now on; the list fills as they go. */
export function recordSql(): string[] {
  const sent: string[] = []
  globalThis.fetch = async (input, init) => {
    sent.push(...statementsOf(init))
    return send(input, init)
  }
  return sent
}

/** Records the SQLSTATE of every request Postgres refuses from now on; the list fills as they go. */
export function recordRefused(): string[] {
  const refused: string[] = []
  globalThis.fetch = (input, init) => sendRecording(refused, input, init)
  return refused
}

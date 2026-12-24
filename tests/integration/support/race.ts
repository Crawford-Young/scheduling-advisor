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

/** Records the SQL of every statement sent from now on; the list fills as they go. */
export function recordSql(): string[] {
  const sent: string[] = []
  globalThis.fetch = async (input, init) => {
    sent.push(...statementsOf(init))
    return send(input, init)
  }
  return sent
}

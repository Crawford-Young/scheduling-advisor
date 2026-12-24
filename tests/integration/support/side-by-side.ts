// Two writes at once on a real Postgres, the first held in its middle. Shared
// by the pg suites; each calls `restoreFetch()` in its own `afterEach`.
import { sql } from 'drizzle-orm'
import { db } from '@/db'
import { HOLD_STATEMENT, holdAfter } from './race'

const POLL_MS = 20
const POLL_ATTEMPTS = 100

/** Answers once the held transaction is in its wait, its locks taken; throws when it never is. */
export async function untilHeld(): Promise<void> {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const { rows } = await db.execute(
      sql`select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state = 'active' and starts_with(ltrim(query), ${HOLD_STATEMENT})`,
    )
    if (rows.length > 0) return
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
  throw new Error('the held transaction never reached its wait')
}

/** Holds `first` right after its statement that begins with `after`, then runs `second` beside it. */
export async function sideBySide<First, Second>(
  { request, after = request }: { readonly request: string; readonly after?: string },
  first: () => Promise<First>,
  second: () => Promise<Second>,
) {
  const { refused } = holdAfter(request, (statement) => statement.startsWith(after))
  const holding = first()
  // Handled from the start: `second` can fail the hold before it is awaited.
  const settled = Promise.allSettled([holding])
  await untilHeld()
  const [other] = await Promise.allSettled([second()])
  const [one] = await settled
  return { one, other, refused }
}

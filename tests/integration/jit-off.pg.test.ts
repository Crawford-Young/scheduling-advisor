import { describe, expect, it, vi } from 'vitest'

// Postgres JIT-compiles a statement whose planner cost passes `jit_above_cost`.
// The "All in series" occurrences UPDATE (`updateSeriesOccurrencesFor`) nests its
// wall-clock resolution so deep that its plan costs millions and JIT then
// compiles about 3,300 functions: 20 s or more on a CI runner, for 16 rows. The
// cost estimate depends on the table's statistics, which autovacuum's ANALYZE
// changes mid-run, so the race suites timed out only now and then (#936). The
// suite's connections therefore run with JIT off, whatever the server's setting.

vi.mock('server-only', () => ({}))

import { sql } from 'drizzle-orm'
import { db } from '@/db'

describe('the integration suite’s Postgres connections', () => {
  it('run with JIT off, so a statement’s time never depends on the table statistics', async () => {
    const { rows } = await db.execute(sql`select current_setting('jit') as jit`)

    expect(rows).toEqual([{ jit: 'off' }])
  })
})

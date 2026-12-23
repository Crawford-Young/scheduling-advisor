import { neon, neonConfig } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import * as schema from '@/db/schema'

// The app's own database client, answered from a list instead of by Postgres:
// for the paths a unit test needs through a module whose SQL is proven on a
// real Postgres in tests/integration.

export interface SentStatement {
  readonly query: string
  readonly params: readonly unknown[]
}

/** The rows one statement returns, each value in the order it was selected. */
export type FakeRows = readonly Readonly<Record<string, unknown>>[]

const TEXT_OID = 25
const INTEGER_OID = 23

const typeOf = (value: unknown): number => (typeof value === 'number' ? INTEGER_OID : TEXT_OID)

export interface FakeNeon {
  readonly db: ReturnType<typeof drizzle<typeof schema>>
  /** Every statement sent, in order; a batch adds each of its own. */
  readonly sent: SentStatement[]
  /** The rows for the next statements, one entry each. A statement with none left finds nothing. */
  readonly answer: (...rows: FakeRows[]) => void
  readonly reset: () => void
}

export function fakeNeon(): FakeNeon {
  const sent: SentStatement[] = []
  const answers: FakeRows[] = []
  const resultOf = (statement: SentStatement) => {
    sent.push(statement)
    const rows = answers.shift() ?? []
    return {
      command: '',
      rowCount: rows.length,
      fields: Object.entries(rows[0] ?? {}).map(([name, value]) => ({
        name,
        dataTypeID: typeOf(value),
      })),
      rows: rows.map((row) => Object.values(row)),
    }
  }
  neonConfig.fetchFunction = async (_url: string, init: { readonly body: string }) => {
    const body = JSON.parse(init.body) as SentStatement | { readonly queries: SentStatement[] }
    return Response.json(
      'queries' in body ? { results: body.queries.map(resultOf) } : resultOf(body),
    )
  }
  return {
    db: drizzle(neon('postgresql://nobody:nothing@db.example.test/none'), { schema }),
    sent,
    answer: (...rows) => void answers.push(...rows),
    reset: () => {
      sent.length = 0
      answers.length = 0
    },
  }
}

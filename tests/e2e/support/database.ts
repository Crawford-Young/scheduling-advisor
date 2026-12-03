import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { neon, neonConfig } from '@neondatabase/serverless'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/neon-http'
import { migrate } from 'drizzle-orm/neon-http/migrator'
import * as schema from '@/db/schema'
import {
  E2E_DATABASE_URL,
  NEON_SHIM_SQL_URL,
  SEEDED_TODAY_EVENT_TITLE,
  SEEDED_USER,
} from './e2e-config'

/**
 * Test-process access to the signed-in database, through the same Neon HTTP
 * driver and drizzle schema the app uses, pointed at the local shim.
 * `neonConfig` is module state of THIS Playwright worker only; the app's dev
 * server is a separate process.
 */
neonConfig.fetchEndpoint = NEON_SHIM_SQL_URL

const db = drizzle(neon(E2E_DATABASE_URL), { schema })

const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../../src/db/migrations', import.meta.url))
const SESSION_TTL_MS = 24 * 60 * 60 * 1000
const NOON_UTC_HOUR = 12
const HALF_HOUR_MS = 30 * 60 * 1000
const TWO_HOURS_MS = 2 * 60 * 60 * 1000

/**
 * Wipes the database and applies every migration in journal order with
 * drizzle's neon-http migrator, the path production migrations take.
 */
export async function resetDatabase(): Promise<void> {
  await db.execute(sql.raw('DROP SCHEMA IF EXISTS drizzle CASCADE'))
  await db.execute(sql.raw('DROP SCHEMA IF EXISTS public CASCADE'))
  await db.execute(sql.raw('CREATE SCHEMA public'))
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER })
}

/** Today's noon UTC: always inside the default 9-17 calendar window. */
export function seededNoon(now: Date = new Date()): Date {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), NOON_UTC_HOUR),
  )
}

/** One user with a username, and three events today (10:00, 12:00, 14:00 UTC). */
export async function seedBaseline(): Promise<void> {
  await db.insert(schema.users).values(SEEDED_USER)
  const noon = seededNoon()
  const at = (offsetMs: number): Date => new Date(noon.getTime() + offsetMs)
  await db.insert(schema.events).values([
    {
      userId: SEEDED_USER.id,
      title: 'E2E seeded focus block',
      startAt: at(-TWO_HOURS_MS),
      endAt: at(-TWO_HOURS_MS + HALF_HOUR_MS),
    },
    {
      userId: SEEDED_USER.id,
      title: SEEDED_TODAY_EVENT_TITLE,
      startAt: noon,
      endAt: at(HALF_HOUR_MS),
    },
    {
      userId: SEEDED_USER.id,
      title: 'E2E seeded review',
      startAt: at(TWO_HOURS_MS),
      endAt: at(TWO_HOURS_MS + HALF_HOUR_MS),
    },
  ])
}

/** A fresh Auth.js database session for the seeded user; returns its token. */
export async function createSession(): Promise<string> {
  const sessionToken = randomUUID()
  await db.insert(schema.sessions).values({
    sessionToken,
    userId: SEEDED_USER.id,
    expires: new Date(Date.now() + SESSION_TTL_MS),
  })
  return sessionToken
}

export async function deleteSession(sessionToken: string): Promise<void> {
  await db.delete(schema.sessions).where(eq(schema.sessions.sessionToken, sessionToken))
}

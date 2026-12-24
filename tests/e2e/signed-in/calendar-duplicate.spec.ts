import { neon, neonConfig } from '@neondatabase/serverless'
import { test, expect } from '../support/signed-in'
import { createSession, deleteSession, deleteUser, seedUnansweredUser } from '../support/database'
import { E2E_DATABASE_URL, NEON_SHIM_SQL_URL, SESSION_COOKIE } from '../support/e2e-config'
import { openCalendar } from '../support/calendar'

// Duplicate keeps the source's sharing, against the real database: the create
// action would otherwise fill all three from the account defaults, which differ
// from the source's here. The test signs in as its own fresh user, so those prefs and
// rows touch no other spec.
const TITLE = 'E2E duplicate source'
const DESKTOP_VIEWPORT = { width: 1280, height: 800 }
const COLD_ROUTE_TIMEOUT_MS = 90_000
const SETTLE_TIMEOUT_MS = 10_000
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const START_HOUR_UTC = 14

test.use({ viewport: DESKTOP_VIEWPORT })

interface StoredSharing {
  readonly visibility: string
  readonly location_visible: boolean
  readonly description_visible: boolean
}

test('a duplicate of a private event is stored with the same sharing', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(COLD_ROUTE_TIMEOUT_MS)
  neonConfig.fetchEndpoint = NEON_SHIM_SQL_URL
  const sql = neon(E2E_DATABASE_URL)
  const userId = await seedUnansweredUser('e2e-duplicate')
  const token = await createSession(userId)
  try {
    const today = Math.floor(Date.now() / DAY_MS) * DAY_MS
    const startAt = new Date(today + START_HOUR_UTC * HOUR_MS)
    const endAt = new Date(startAt.getTime() + HOUR_MS)
    await sql`insert into calendar_prefs
      (id, user_id, default_visibility, share_details_by_default, sharing_setup_at)
      values (gen_random_uuid(), ${userId}, 'public', true, now())`
    await sql`insert into events
      (id, user_id, title, start_at, end_at, location, description,
       visibility, location_visible, description_visible)
      values (gen_random_uuid(), ${userId}, ${TITLE}, ${startAt.toISOString()},
              ${endAt.toISOString()}, 'Studio', 'practice', 'private', false, true)`
    // Same cookie name and url as the fixture's: this replaces it.
    await context.addCookies([
      { name: SESSION_COOKIE, value: token, url: baseURL, httpOnly: true, sameSite: 'Lax' },
    ])

    const region = await openCalendar(page, 'day', today, { settleNetwork: true })
    // The chip's name carries the location too, so it is found by its title text.
    await region.getByText(TITLE, { exact: true }).click()
    await page
      .getByRole('dialog', { name: TITLE, exact: true })
      .getByRole('button', { name: 'Duplicate', exact: true })
      .click()
    await page.getByRole('button', { name: 'Create', exact: true }).click()

    const stored = async (): Promise<StoredSharing[]> =>
      (await sql`select visibility, location_visible, description_visible
        from events where user_id = ${userId} and title = ${TITLE}`) as StoredSharing[]
    await expect.poll(async () => (await stored()).length, { timeout: SETTLE_TIMEOUT_MS }).toBe(2)
    const source = { visibility: 'private', location_visible: false, description_visible: true }
    expect(await stored()).toEqual([source, source])
  } finally {
    await deleteSession(token)
    await deleteUser(userId)
  }
})

import { test as setup, expect } from '@playwright/test'
import {
  CHAT_FIXTURE_ID,
  createSession,
  deleteSession,
  deleteUser,
  executeRaw,
  resetDatabase,
  seedBaseline,
  seedChatFixtures,
  seedGoalsUser,
  seedRunningGoal,
} from './support/database'
import {
  SEEDED_USER,
  SEEDED_SESSION_EVENT_ID,
  SESSION_COOKIE,
  SIGNED_IN_ENABLED,
  SIGNED_IN_SKIP_REASON,
} from './support/e2e-config'

// Signed-in routes the specs visit or wait for. Requesting each once here compiles it in
// the dev server, so no spec spends its own timeout on a cold compile.
const WARM_ROUTES = [
  '/calendar',
  // Month renders MonthCalendarView, a client chunk the other views never load.
  '/calendar?view=month',
  '/events',
  // Templates (#828): the owner's list, with the a11y fixture's template once seeded.
  '/templates',
  '/templates/browse',
  '/friends',
  '/settings',
  '/tokens',
  '/reflections',
  // The daily check-in's own page (#804).
  '/check-in',
  '/me',
  // Goals (cybond-specs#39): the list and the builder. A goal's own pages are
  // warmed below, on a throwaway user's goal, so the seeded user keeps none.
  '/goals',
  '/goals/new',
  `/u/${SEEDED_USER.username}`,
  // The owner's friend preview (cybond-specs#17), the profile page's other branch.
  `/u/${SEEDED_USER.username}?as=friend`,
  `/sessions/${SEEDED_SESSION_EVENT_ID}`,
  `/chat/${CHAT_FIXTURE_ID}`,
  // MCP OAuth (cybond-specs#37): with no consent cookie it renders its problem view.
  '/oauth/consent',
  // Signed in, /login offers Continue and Sign out (one Google account per person).
  '/login',
  // The count of upcoming sessions: the forms wait 5 seconds for it. An id with no series answers 0.
  '/api/series/opened-count?seriesId=00000000-0000-4000-8000-000000000000&visibility=public',
]
const SETUP_TIMEOUT_MS = 240000
const HTTP_OK = 200

/** A goal's page and its edit page, warmed on a throwaway user's seeded goal and then dropped. */
async function warmGoalPages(
  get: (route: string, token: string) => Promise<number>,
): Promise<void> {
  const user = await seedGoalsUser()
  try {
    const { goalId } = await seedRunningGoal(user.id, {
      title: 'Warm-up goal',
      measureName: 'Warm-up runs',
      archived: false,
    })
    const token = await createSession(user.id)
    for (const route of [`/goals/${goalId}`, `/goals/${goalId}/edit`]) {
      expect(await get(route, token), `${route} should render for its owner`).toBe(HTTP_OK)
    }
  } finally {
    await deleteUser(user.id)
  }
}

// Runs once before the signed-in project (a project dependency): an empty
// database, every migration, the baseline user and events, then a signed-in
// request per route, which also proves the session cookie is honoured.
setup('reset, migrate, seed and warm the signed-in routes', async ({ request }) => {
  setup.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
  setup.setTimeout(SETUP_TIMEOUT_MS)
  await resetDatabase()
  await seedBaseline()
  await seedChatFixtures()
  const get = async (route: string, session: string): Promise<number> => {
    const response = await request.get(route, {
      headers: { cookie: `${SESSION_COOKIE}=${session}` },
      maxRedirects: 0,
    })
    return response.status()
  }
  const token = await createSession()
  try {
    for (const route of WARM_ROUTES) {
      expect(await get(route, token), `${route} should render for a signed-in session`).toBe(
        HTTP_OK,
      )
    }
  } finally {
    await deleteSession(token)
  }
  // The goal specs reach a goal page by client navigation from the builder:
  // warm, its first visit there is not also its compile.
  await warmGoalPages(get)
})

// Neon's HTTP endpoint runs one statement per request, so a migration missing a
// `--> statement-breakpoint` fails in production. The shim must fail it too, or
// the reset above would pass a migration production rejects.
setup('the Neon shim refuses a multi-statement request, as Neon does', async () => {
  setup.skip(!SIGNED_IN_ENABLED, SIGNED_IN_SKIP_REASON)
  const failure = await executeRaw('SELECT 1; SELECT 2').then(
    () => null,
    (error: unknown) => error,
  )
  expect(failure, 'a two-statement request must be refused').toBeInstanceOf(Error)
  const cause = failure instanceof Error ? failure.cause : undefined
  expect(String(cause ?? failure)).toMatch(/multiple commands/)
})

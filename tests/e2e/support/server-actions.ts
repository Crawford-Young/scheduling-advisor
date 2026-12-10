import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'

/**
 * Recording of the server actions a page calls. A Server Action is a POST
 * carrying a `Next-Action` header (its id), the arguments the JSON body.
 *
 * The app shell polls `fetchDueReminders()` (no arguments) on mount, on every
 * route change and on window focus, so a spec counting calls would see that
 * poll as an extra `[]`. It is told apart by its action id, read from the
 * server reference manifest (`exportedName` + `filename`), not by its empty
 * argument list: other no-argument actions (deleteExpiredEvents,
 * completeFirstRun, disconnectGoogleCalendar) are writes a spec must still see.
 */
const REMINDERS_FILE = 'src/server/actions/reminders.ts'
const REMINDERS_EXPORT = 'fetchDueReminders'
// `next dev` writes `.next/dev/server`, `next build` writes `.next/server`.
const MANIFEST_PATHS = [
  ['.next', 'dev', 'server', 'server-reference-manifest.json'],
  ['.next', 'server', 'server-reference-manifest.json'],
] as const

interface ManifestEntry {
  readonly filename?: string
  readonly exportedName?: string
}

function manifestEntries(): Readonly<Record<string, ManifestEntry>> {
  for (const segments of MANIFEST_PATHS) {
    try {
      const manifest = JSON.parse(readFileSync(join(process.cwd(), ...segments), 'utf8')) as {
        readonly node?: Record<string, ManifestEntry>
      }
      if (manifest.node !== undefined) return manifest.node
    } catch {
      // Not written (yet) at this path: try the next.
    }
  }
  return {}
}

const classified = new Map<string, boolean>()

/** Whether this action id is `fetchDueReminders`. An id the manifest lacks counts as a real call. */
function isReminderAction(actionId: string): boolean {
  const known = classified.get(actionId)
  if (known !== undefined) return known
  const entry = manifestEntries()[actionId]
  if (entry === undefined) return false
  const isReminder =
    entry.exportedName === REMINDERS_EXPORT && (entry.filename ?? '').endsWith(REMINDERS_FILE)
  classified.set(actionId, isReminder)
  return isReminder
}

/**
 * Every server action the page calls from now on, as its argument list, except
 * the app shell's reminder poll. The returned array fills as calls are made.
 */
export function recordServerActions(page: Page): unknown[][] {
  const calls: unknown[][] = []
  page.on('request', (request) => {
    if (request.method() !== 'POST') return
    const actionId = request.headers()['next-action']
    if (actionId === undefined || isReminderAction(actionId)) return
    calls.push(JSON.parse(request.postData() ?? '[]') as unknown[])
  })
  return calls
}

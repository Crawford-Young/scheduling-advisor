import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from '@playwright/test'

/**
 * Recording of the server actions a page calls. A Server Action is a POST
 * carrying a `Next-Action` header (its id), the arguments the JSON body.
 *
 * The app shell polls `fetchDueReminders()` and `fetchMyReset()` (no arguments)
 * on mount and on window focus, the first on every route change too, so a spec
 * counting calls would see each poll as an extra `[]`. They are told apart by
 * their action ids, read from the
 * server reference manifest (`exportedName` + `filename`), not by its empty
 * argument list: other no-argument actions (deleteExpiredEvents,
 * completeFirstRun, disconnectGoogleCalendar) are writes a spec must still see.
 */
const SHELL_POLLS: Readonly<Record<string, string>> = {
  fetchDueReminders: 'src/server/actions/reminders.ts',
  fetchMyReset: 'src/server/actions/mfa-reset.ts',
}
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

/** Whether this action id is one of the shell's polls. An id the manifest lacks counts as a real call. */
function isShellPoll(actionId: string): boolean {
  const known = classified.get(actionId)
  if (known !== undefined) return known
  const entry = manifestEntries()[actionId]
  if (entry === undefined) return false
  const file = SHELL_POLLS[entry.exportedName ?? '']
  const isPoll = file !== undefined && (entry.filename ?? '').endsWith(file)
  classified.set(actionId, isPoll)
  return isPoll
}

/**
 * Every server action the page calls from now on, as its argument list, except
 * the app shell's polls. The returned array fills as calls are made.
 */
export function recordServerActions(page: Page): unknown[][] {
  const calls: unknown[][] = []
  page.on('request', (request) => {
    if (request.method() !== 'POST') return
    const actionId = request.headers()['next-action']
    if (actionId === undefined || isShellPoll(actionId)) return
    calls.push(JSON.parse(request.postData() ?? '[]') as unknown[])
  })
  return calls
}

import { vi } from 'vitest'

/**
 * Import this first in a test file for its side effect: `fsyncSync` becomes a
 * no-op. The ledger syncs the file and its directory on every persist, and a
 * loaded CI disk can take seconds over the dozens of syncs one test makes
 * (#596). Only files that do not test disk durability import it.
 */
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, fsyncSync: (): void => undefined }
})

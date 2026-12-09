import { closeSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs'
import { z } from 'zod'

/**
 * The lock a spending run holds on its results directory. The file is created
 * with the exclusive flag, so of two processes that start at the same moment
 * exactly one gets it; the other is refused before it reads the ledger. There
 * is no automatic takeover: a lock left by a killed process is removed by hand,
 * after checking the process id written in it.
 */

const EXCLUSIVE_CREATE = 'wx'
const EXISTS = 'EEXIST'

const ownerSchema = z.object({ pid: z.number(), startedAt: z.string() })

export type LockOwner = z.infer<typeof ownerSchema>

function describeHolder(lockPath: string): string {
  try {
    const owner = ownerSchema.parse(JSON.parse(readFileSync(lockPath, 'utf8')))
    return `pid ${owner.pid}, started ${owner.startedAt}`
  } catch {
    return 'pid unknown'
  }
}

/** Takes the lock or throws naming its holder; the returned function releases it (safe to call twice). */
export function acquireLock(lockPath: string, owner: LockOwner): () => void {
  let handle: number
  try {
    handle = openSync(lockPath, EXCLUSIVE_CREATE)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === EXISTS)) throw error
    throw new Error(
      `Another run holds ${lockPath} (${describeHolder(lockPath)}). If that process is no longer running, delete ${lockPath} and run again.`,
    )
  }
  writeSync(handle, JSON.stringify(owner))
  closeSync(handle)
  return () => rmSync(lockPath, { force: true })
}

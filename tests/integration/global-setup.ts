import { spawn, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { E2E_PG_URL, NEON_SHIM_PORT } from '../e2e/support/e2e-config'
import { assertDisposableDatabaseUrl } from '../e2e/support/disposable-database.mjs'

// Starts the e2e suite's Neon shim (tests/e2e/support/neon-shim.mjs) over the
// disposable Postgres that E2E_PG_URL names, for the Postgres integration
// suite. The shim refuses any URL the guard refuses; so does this, first.
const SHIM = fileURLToPath(new URL('../e2e/support/neon-shim.mjs', import.meta.url))
const HEALTH_URL = `http://127.0.0.1:${NEON_SHIM_PORT}/health`
const HEALTH_ATTEMPTS = 100
const HEALTH_INTERVAL_MS = 100

async function healthy(): Promise<boolean> {
  try {
    return (await fetch(HEALTH_URL)).ok
  } catch {
    return false
  }
}

async function waitForShim(shim: ChildProcess): Promise<void> {
  for (let attempt = 0; attempt < HEALTH_ATTEMPTS; attempt += 1) {
    if (shim.exitCode !== null) throw new Error(`neon-shim exited with code ${shim.exitCode}`)
    if (await healthy()) return
    await new Promise((resolve) => setTimeout(resolve, HEALTH_INTERVAL_MS))
  }
  throw new Error(`neon-shim did not answer ${HEALTH_URL}`)
}

/**
 * Stops the shim and answers once its process has gone, so the port is free:
 * a later run on the same machine (a local `just integration` then `just e2e`)
 * starts its own shim on this port. In CI each job has its own container.
 */
function stopped(shim: ChildProcess): Promise<void> {
  if (shim.exitCode !== null || shim.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    shim.once('exit', () => resolve())
    shim.kill()
  })
}

export default async function setup(): Promise<() => Promise<void>> {
  assertDisposableDatabaseUrl(E2E_PG_URL)
  if (await healthy()) throw new Error(`port ${NEON_SHIM_PORT} is taken: set E2E_NEON_SHIM_PORT`)
  const shim = spawn(process.execPath, [SHIM], {
    env: { ...process.env, E2E_PG_URL, E2E_NEON_SHIM_PORT: String(NEON_SHIM_PORT) },
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  try {
    await waitForShim(shim)
  } catch (error) {
    await stopped(shim)
    throw error
  }
  return () => stopped(shim)
}

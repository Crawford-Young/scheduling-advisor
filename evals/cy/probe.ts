import type { ModelRequest } from './request'
import { EvalRequestError, type EvalClient } from './runner'

/**
 * `probe`: whether the harness reaches the provider's API from where it runs.
 * It sends one request through the client a sweep uses, with a credential that
 * is not a key, and reads the answer: the API refusing that credential (401)
 * proves the request got out and back. It can spend nothing, reserves nothing
 * and writes no file.
 */

export const PROBE_MODE = 'probe'
/** Sent in place of a key. It is not one, so the probe can carry nothing real off the machine. */
export const PROBE_CREDENTIAL = 'cy-eval-probe-not-a-key'
export const PROBE_MAX_OUTPUT_TOKENS = 1
/** The probe did not run: a credential or a base URL is in the environment. */
export const EXIT_PROBE_REFUSED = 2
const EXIT_PROBE_PASSED = 0
const EXIT_PROBE_FAILED = 1
const HTTP_UNAUTHORIZED = 401
const BASE_URL_ENV = 'ANTHROPIC_BASE_URL'
/**
 * The shape of a variable a provider credential lives in: the harness's own
 * and the ones other tooling reads. Matched by shape, so none is spelled here
 * and one this file was never told about is refused too.
 */
const CREDENTIAL_NAME = /(?:^|_)ANTHROPIC_(?:[A-Z0-9]+_)*(?:KEY|TOKEN)$/
const DOCS = 'See "Probe" in docs/agents/cy-eval.md.'
/** Nothing is reserved for the probe, so the estimate a request carries for the ledger is unused. */
const NO_ESTIMATE = 0

export interface ProbeDeps {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly out: (line: string) => void
  readonly createClient: (credential: string) => EvalClient
  /** The model the one request names; the answer wanted comes before any model is looked up. */
  readonly model: string
}

/** The variables that stop the probe, by name: a value is checked for being blank and goes nowhere. */
function blockingNames(env: ProbeDeps['env']): string[] {
  return Object.keys(env)
    .filter((name) => name === BASE_URL_ENV || CREDENTIAL_NAME.test(name))
    .filter((name) => env[name]?.trim())
    .sort()
}

function probeRequest(model: string): ModelRequest {
  return {
    model,
    instructions: [],
    messages: [{ role: 'user', content: 'ping' }],
    tools: {},
    maxOutputTokens: PROBE_MAX_OUTPUT_TOKENS,
    estimatedInputTokens: NO_ESTIMATE,
  }
}

/** What came back where a 401 was expected, in words. */
function failure(error: unknown): string {
  if (!(error instanceof EvalRequestError)) return `no HTTP answer (${String(error)})`
  if (error.status !== undefined)
    return `expected HTTP ${HTTP_UNAUTHORIZED}, got HTTP ${error.status}`
  return `no HTTP answer (error class ${error.errorClass}: ${error.message})`
}

/** Runs the probe and returns its exit code: 0 passed, 1 failed, 2 refused before any request. */
export async function runProbe(deps: ProbeDeps): Promise<number> {
  const blocking = blockingNames(deps.env)
  if (blocking.length > 0) {
    deps.out(
      `Refused: ${blocking.join(', ')} ${blocking.length === 1 ? 'is' : 'are'} set. The probe sends a credential that is not a key, and runs only with no provider credential and no ${BASE_URL_ENV} in the environment, so nothing real can leave with it and the request goes to the provider's own host. Nothing was sent. Drop ${blocking.length === 1 ? 'it' : 'them'} for this one command: env ${blocking.map((name) => `-u ${name}`).join(' ')} just cy-eval probe. ${DOCS}`,
    )
    return EXIT_PROBE_REFUSED
  }
  let outcome: string
  try {
    await deps.createClient(PROBE_CREDENTIAL).send(probeRequest(deps.model))
    outcome = `expected HTTP ${HTTP_UNAUTHORIZED}, got a reply: something accepted a credential that is not a key, so this was not the provider's API`
  } catch (error) {
    if (error instanceof EvalRequestError && error.status === HTTP_UNAUTHORIZED) {
      deps.out(
        `Probe passed: the API host answered ${HTTP_UNAUTHORIZED} from here to a credential that is not a key. Nothing was spent and nothing was written.`,
      )
      return EXIT_PROBE_PASSED
    }
    outcome = failure(error)
  }
  deps.out(
    `Probe FAILED: ${outcome}. The harness does not reach the provider's API from here; do not start a spending run. ${DOCS}`,
  )
  return EXIT_PROBE_FAILED
}

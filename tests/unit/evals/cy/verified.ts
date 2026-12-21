import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { EvalConfig } from '../../../../evals/cy/config'

/**
 * A confirmed smoke, sweep or grade is refused unless `measure` verified every model it pays for. A test
 * of what such a run does after that gate adds a measurement file that sizes nothing and records
 * every model of `config` as verified, unless it names its own file or the results directory holds one.
 */
export function withVerifiedMeasurement(argv: readonly string[], config: EvalConfig): string[] {
  const results = argv[argv.indexOf('--results') + 1]
  const paying = argv[0] === 'smoke' || argv[0] === 'sweep' || argv[0] === 'grade'
  if (
    !paying ||
    !argv.includes('--confirm-spend') ||
    argv.includes('--measurement') ||
    results === undefined ||
    existsSync(path.join(results, 'measurement.json'))
  ) {
    return [...argv]
  }
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'cy-verified-')), 'verified.json')
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      models: {},
      probe: { failures: [], verified: [...config.sweepModels, config.graderModel] },
    }),
  )
  return [...argv, '--measurement', file]
}

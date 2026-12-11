import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  SRC,
  descendants,
  dynamicSpecifier,
  parse,
  resolveSpecifier,
  staticSpecifier,
} from '../support/source-scan'

// src/lib/stored-time-zone.ts ships in every signed-in page's client bundle
// (`TimeZoneCapture` in the (app) layout), so it stays light (#369): nothing it
// imports by value, at any depth, may reach zod or the series schemas.

const STORED_TIME_ZONE = path.join(SRC, 'lib', 'stored-time-zone.ts')
const USER_TIME_ZONE = path.join(SRC, 'lib', 'user-time-zone.ts')
const SERIES_SCHEMAS = path.join(SRC, 'lib', 'schemas', 'series.ts')
/** `zod` itself or any of its entry points (`zod/v4`, `zod/mini`). */
const ZOD = /^zod(?:\/|$)/

interface Reach {
  /** Every source file the walk loaded, the start included. */
  readonly files: ReadonlySet<string>
  /** Every package specifier those files import by value. */
  readonly packages: ReadonlySet<string>
}

/** Everything `start` loads through value imports (static, dynamic and `require`). */
function reachOf(start: string): Reach {
  const files = new Set<string>()
  const packages = new Set<string>()
  const queue = [start]
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (files.has(file)) continue
    files.add(file)
    for (const node of descendants(parse(file, readFileSync(file, 'utf8')))) {
      const specifier = staticSpecifier(node) ?? dynamicSpecifier(node)
      if (specifier === null) continue
      const resolved = resolveSpecifier(file, specifier)
      if (resolved.length === 0) packages.add(specifier)
      queue.push(...resolved)
    }
  }
  return { files, packages }
}

function reachesZodOrSeries({ files, packages }: Reach): readonly string[] {
  return [
    ...[...packages].filter((specifier) => ZOD.test(specifier)),
    ...[...files].filter((file) => file === SERIES_SCHEMAS).map((file) => path.relative(SRC, file)),
  ]
}

describe('src/lib/stored-time-zone.ts stays light', () => {
  it('imports nothing that reaches zod or the series schemas', () => {
    expect(reachesZodOrSeries(reachOf(STORED_TIME_ZONE))).toEqual([])
  })

  // The walk sees through `@/` imports to both: the server-side helper beside
  // it imports zod and the series schemas, so the check above can fail.
  it('finds zod and the series schemas from src/lib/user-time-zone.ts', () => {
    expect(reachesZodOrSeries(reachOf(USER_TIME_ZONE))).toEqual(['zod', 'lib/schemas/series.ts'])
  })
})

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// Gear is OWNER-ONLY (docs/agents/gear.md): it is never in a friend, profile or
// search shape, Cy does not read it, and it is not offered over MCP. Every
// module that builds one of those must not name the table or its read, and
// must not import a gear module at all. The owner-only read lives in
// src/server/queries/gear.ts and the writes in src/server/actions/gear.ts.

const ROOT = path.resolve(__dirname, '../..')

const CROSS_USER_CY_AND_MCP_PATHS = [
  // Profiles, friends and search (docs/agents/profiles-visibility-friends.md).
  'src/server/queries/profile.ts',
  'src/server/queries/friends.ts',
  'src/server/actions/friends.ts',
  'src/server/actions/search.ts',
  'src/app/(app)/u',
  'src/app/(app)/friends',
  'src/components/profile',
  'src/components/friends',
  'src/components/search',
  // Cy: the chat route, its prompt, tools and context, and the chat surfaces.
  'src/app/api/chat',
  'src/lib/chat',
  'src/app/(app)/chat',
  'src/components/chat',
  // MCP: the server and the userId-parameter core behind it (docs/agents/mcp-core.md).
  'src/lib/mcp',
  'src/server/core',
] as const

// The only modules, outside tests, that may name the table or its read.
// `src/lib/gear.ts` holds no data access: a comment there names the table its
// length cap is a CHECK on.
const GEAR_OWNER_MODULES = [
  'src/app/(app)/me/page.tsx',
  'src/db/schema.ts',
  'src/lib/gear.ts',
  'src/server/actions/gear.ts',
  'src/server/queries/gear.ts',
]

const GEAR_DATA_NAMES = /\b(?:userGear|user_gear|getMyGear)\b/
// A module specifier ending in `/gear` or `/my-gear`: `@/lib/gear`,
// `@/server/queries/gear`, `@/server/actions/gear`, `@/components/me/my-gear`,
// or a relative path to one of them.
const GEAR_MODULE_SPECIFIER = /['"`][^'"`\s]*\/(?:my-)?gear['"`]/

function sourceFiles(relative: string): string[] {
  const full = path.join(ROOT, relative)
  if (statSync(full).isFile()) return [full]
  return readdirSync(full, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
    .filter((entry) => !/\.test\.tsx?$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
}

function linesMatching(files: readonly string[], pattern: RegExp): string[] {
  return files.flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .flatMap((line, index) =>
        pattern.test(line) ? [`${path.relative(ROOT, file)}:${index + 1}`] : [],
      ),
  )
}

describe('gear privacy', () => {
  const scanned = CROSS_USER_CY_AND_MCP_PATHS.flatMap(sourceFiles)

  it.each(CROSS_USER_CY_AND_MCP_PATHS)('%s exists (the scan is not vacuous)', (relative) => {
    expect(existsSync(path.join(ROOT, relative))).toBe(true)
    expect(sourceFiles(relative).length).toBeGreaterThan(0)
  })

  it('the patterns match the real gear modules (the scan is not vacuous)', () => {
    expect(
      linesMatching([path.join(ROOT, 'src/server/queries/gear.ts')], GEAR_DATA_NAMES),
    ).not.toEqual([])
    expect(
      linesMatching([path.join(ROOT, 'src/app/(app)/me/page.tsx')], GEAR_MODULE_SPECIFIER),
    ).toHaveLength(2)
    for (const specifier of [
      "import { groupGear } from '@/lib/gear'",
      "import { getMyGear } from '@/server/queries/gear'",
      "import { addGear } from '@/server/actions/gear'",
      "import { MyGear } from '@/components/me/my-gear'",
      "const gear = await import('../queries/gear')",
    ]) {
      expect(GEAR_MODULE_SPECIFIER.test(specifier)).toBe(true)
    }
    expect(GEAR_MODULE_SPECIFIER.test("import { x } from '@/lib/gearbox'")).toBe(false)
  })

  it('no profile, friends, search, Cy or MCP module names the gear table or its read', () => {
    expect(linesMatching(scanned, GEAR_DATA_NAMES)).toEqual([])
  })

  it('no profile, friends, search, Cy or MCP module imports a gear module', () => {
    expect(linesMatching(scanned, GEAR_MODULE_SPECIFIER)).toEqual([])
  })

  it('only the owner-only modules name the gear table or its read, anywhere in src', () => {
    const naming = new Set(
      linesMatching(sourceFiles('src'), GEAR_DATA_NAMES).map((hit) => hit.replace(/:\d+$/, '')),
    )
    expect([...naming].sort()).toEqual(GEAR_OWNER_MODULES)
  })

  it('neither gear server module takes a user id from its caller', () => {
    const signatures = linesMatching(
      ['src/server/actions/gear.ts', 'src/server/queries/gear.ts'].map((file) =>
        path.join(ROOT, file),
      ),
      /^export (?:async )?function \w+\([^)]*\buser(?:Id|_id)\b/,
    )
    expect(signatures).toEqual([])
  })
})

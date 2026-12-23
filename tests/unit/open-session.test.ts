import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { ROOT, TEST_FILE, allFiles, descendants, parse } from './support/source-scan'

// `openSession`, `openPasskeySession` and `openEmailSession` (src/auth.ts) are
// not for every caller: the first gives a session that has not passed the second
// step, the second makes one that has, and the third makes one for any address
// it is given (docs/agents/mfa.md, docs/agents/auth-and-google.md). Each file that uses one is named here with
// what it uses, so a page or action never reaches for them by accident.

const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  'src/app/login/page.tsx': ['openSession'],
  'src/app/(app)/settings/security/page.tsx': ['openSession'],
  'src/app/login/reset/page.tsx': ['openSession'],
  'src/app/login/setup/page.tsx': ['openSession'],
  'src/app/login/verify/page.tsx': ['openSession'],
  'src/app/page.tsx': ['openSession'],
  'src/server/actions/mfa-reset.ts': ['openSession'],
  'src/server/actions/sign-in-email.ts': ['openEmailSession'],
  'src/server/actions/sign-in-mfa.ts': ['openPasskeySession', 'openSession'],
  'src/server/mfa/actor.ts': ['openSession'],
}

const GUARDED = ['openEmailSession', 'openPasskeySession', 'openSession'] as const
const AUTH = path.join('src', 'auth.ts')
/** Where the engine defines them; src/auth.ts is the one caller. */
const ENGINE: readonly string[] = ['email-sign-in', 'engine', 'passkey-sign-in', 'session'].map(
  (name) => path.join('src', 'server', 'auth', `${name}.ts`),
)
const SCAN_TIMEOUT_MS = 60_000

function used(source: string, file = 'probe.ts'): string[] {
  const names = descendants(parse(file, source))
    .filter((node) => ts.isIdentifier(node) || ts.isStringLiteralLike(node))
    .map((node) => node.text)
  return GUARDED.filter((name) => names.includes(name))
}

describe('who may see a session before its second step', () => {
  it('sees an import, a renamed one and a computed one', () => {
    expect(used("import { openSession as s } from '@/auth'")).toEqual(['openSession'])
    expect(used("(await import('@/auth'))['openPasskeySession']")).toEqual(['openPasskeySession'])
    expect(used("import { auth } from '@/auth'")).toEqual([])
  })

  it(
    'is only the files listed here',
    () => {
      const found = allFiles
        .filter((file) => !TEST_FILE.test(file))
        .map((file) => path.relative(ROOT, file))
        .filter((file) => file !== AUTH && !ENGINE.includes(file))
        .map((file) => [file, used(readFileSync(path.join(ROOT, file), 'utf8'), file)] as const)
        .filter(([, names]) => names.length > 0)
      expect(Object.fromEntries(found)).toEqual(ALLOWED)
    },
    SCAN_TIMEOUT_MS,
  )
})

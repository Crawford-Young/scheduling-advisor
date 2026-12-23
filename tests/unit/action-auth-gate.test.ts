// @vitest-environment node
import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ROOT, TEST_FILE, allFiles, descendants, parse } from './support/source-scan'

// Every server action is an address anyone can post to, from any page, so the
// proxy alone does not guard it. This file walks the action FILES and calls
// each export with no session, which is also what `auth()` answers while a
// second step is still to pass: it must ask who is there before it asks the
// database anything. A new action is checked the day it is added.

const seen = vi.hoisted(() => ({ order: [] as string[] }))

vi.mock('server-only', () => ({}))
vi.mock('@/env', () => ({
  env: {
    NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
    TOKEN_ENC_KEY: `${'A'.repeat(43)}=`,
    AUTH_SECRET: 'x'.repeat(43),
  },
}))
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}))
vi.mock('@/lib/redis', () => {
  const allowed = { limit: async () => ({ success: true, reset: 0 }) }
  return new Proxy(
    {},
    { has: () => true, get: (_module, name) => (name === 'then' ? undefined : allowed) },
  )
})
vi.mock('@/auth', () => {
  const nobody = async (): Promise<null> => {
    seen.order.push('session')
    return null
  }
  return {
    auth: nobody,
    openSession: async () => ({ session: await nobody(), pending: false }),
    openPasskeySession: vi.fn(),
    signInWithGoogle: vi.fn(),
    signOut: vi.fn(),
  }
})
vi.mock('@/db', () => ({
  db: new Proxy(
    {},
    {
      get: (_db, name) => {
        seen.order.push('database')
        throw new Error(`The database was asked: ${String(name)}`)
      },
    },
  ),
}))

/** Signing in with a passkey: nobody is signed in yet, and the passkey says who it is. */
const BEFORE_A_SESSION: readonly string[] = [
  'sign-in-mfa.ts askForPasskey',
  'sign-in-mfa.ts signInWithPasskey',
]

/** Files with an action written inline: each one only signs in or out. */
const INLINE: readonly string[] = [
  'src/app/(app)/layout.tsx',
  'src/app/(app)/me/page.tsx',
  'src/app/login/page.tsx',
  'src/app/login/verify/page.tsx',
]

const SCAN_TIMEOUT_MS = 60_000

/** Whether the file, or one function in it, carries the directive. */
function directive(file: string): 'file' | 'inline' | null {
  const source = readFileSync(file, 'utf8')
  if (!source.includes('use server')) return null
  const tree = parse(file, source)
  const isDirective = (node: ts.Node | undefined): boolean =>
    node !== undefined &&
    ts.isExpressionStatement(node) &&
    ts.isStringLiteral(node.expression) &&
    node.expression.text === 'use server'
  if (isDirective(tree.statements[0])) return 'file'
  return descendants(tree).some(isDirective) ? 'inline' : null
}

const marked = allFiles
  .filter((file) => !TEST_FILE.test(file))
  .map((file) => ({ file, kind: directive(file) }))
const actionFiles = marked.filter(({ kind }) => kind === 'file').map(({ file }) => file)

/** Calls `action` as a bare request would, and answers what it asked, in order. */
async function askedBy(action: () => unknown): Promise<readonly string[]> {
  seen.order = []
  try {
    await action()
  } catch {
    // A refusal may be thrown; what it asked first is what counts.
  }
  return seen.order
}

beforeEach(() => {
  seen.order = []
})

describe('server actions without a session', () => {
  it('finds the action files', () => {
    expect(actionFiles.length).toBeGreaterThan(30)
  })

  it.each(actionFiles.map((file) => path.basename(file)).sort())(
    '%s asks for the session and nothing else',
    async (name) => {
      const file = actionFiles.find((candidate) => path.basename(candidate) === name)!
      const exports = Object.entries((await import(file)) as Record<string, unknown>)
      expect(exports.length).toBeGreaterThan(0)
      for (const [key, action] of exports) {
        const label = `${name} ${key}`
        if (BEFORE_A_SESSION.includes(label)) continue
        expect(action, label).toBeTypeOf('function')
        const asked = await askedBy(action as () => unknown)
        expect(asked.length, `${label} never asked for the session`).toBeGreaterThan(0)
        expect(asked, `${label} went on without one`).not.toContain('database')
      }
    },
    SCAN_TIMEOUT_MS,
  )

  it('names each file with an action written inline', () => {
    const inline = marked.filter(({ kind }) => kind === 'inline')
    expect(inline.map(({ file }) => path.relative(ROOT, file)).sort()).toEqual(INLINE)
  })
})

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
// database anything, and answer with a refusal. Asking and then going on is
// caught by the answer, not only by a database call: an action that writes
// elsewhere first, or stops for its missing input, does not pass for one that
// refused. A new action is checked the day it is added.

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
    startGoogleLink: vi.fn(),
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

/** Nobody is signed in: the passkey, or the secret or code from an email, says whose it is. */
const BEFORE_A_SESSION: readonly string[] = [
  'mfa-reset.ts cancelResetByLink',
  'sign-in-email.ts askForSignInCode',
  'sign-in-email.ts sendSignInCodeAgain',
  'sign-in-email.ts signInWithEmailedCode',
  'sign-in-mfa.ts askForPasskey',
  'sign-in-mfa.ts signInWithPasskey',
]

/** Files with an action written inline: each one only signs in or out. */
const INLINE: Readonly<Record<string, number>> = {
  'src/app/(app)/layout.tsx': 1,
  'src/app/(app)/me/page.tsx': 1,
  'src/app/login/page.tsx': 1,
  'src/components/login/sign-in-again.tsx': 2,
}

/** What a refusal says, whether returned as `error` or thrown. */
const REFUSALS: readonly string[] = [
  'Unauthorized',
  'unauthorized',
  'Sign in to continue',
  'Your sign-in ended. Sign in again.',
]

/** What answers nobody with nothing, which gives nothing away. */
const EMPTY_ANSWER: Readonly<Record<string, unknown>> = {
  'day-events.ts getEventsForDay': [],
  'event-generation.ts safeGenerateEvents': undefined,
  'event-ttl.ts safeDeleteExpiredEvents': undefined,
  'mfa-reset.ts fetchMyReset': null,
  'reminders.ts fetchDueReminders': [],
  // Signing out needs nobody to be signed in.
  'security.ts endEveryDevice': undefined,
}

const SCAN_TIMEOUT_MS = 60_000

interface Marked {
  readonly file: string
  /** The whole file is actions, or this many functions in it are. */
  readonly whole: boolean
  readonly inline: number
}

function directives(file: string): Marked {
  const source = readFileSync(file, 'utf8')
  if (!source.includes('use server')) return { file, whole: false, inline: 0 }
  const tree = parse(file, source)
  const isDirective = (node: ts.Node | undefined): boolean =>
    node !== undefined &&
    ts.isExpressionStatement(node) &&
    ts.isStringLiteral(node.expression) &&
    node.expression.text === 'use server'
  if (isDirective(tree.statements[0])) return { file, whole: true, inline: 0 }
  return { file, whole: false, inline: descendants(tree).filter(isDirective).length }
}

const marked = allFiles.filter((file) => !TEST_FILE.test(file)).map(directives)
const actionFiles = marked
  .filter(({ whole }) => whole)
  .map(({ file }) => path.relative(ROOT, file))
  .sort()

interface Outcome {
  /** What it asked, in order. */
  readonly asked: readonly string[]
  readonly answer: unknown
}

/** What a returned or thrown refusal says, else the answer itself. */
function said(answer: unknown): unknown {
  if (answer instanceof Error) return answer.message
  if (typeof answer === 'object' && answer !== null && 'error' in answer) return answer.error
  return answer
}

/** Calls `action` as a bare request would. */
async function outcomeOf(action: () => unknown): Promise<Outcome> {
  seen.order = []
  try {
    return { answer: said(await action()), asked: seen.order }
  } catch (error) {
    return { answer: said(error), asked: seen.order }
  }
}

beforeEach(() => {
  seen.order = []
})

describe('server actions without a session', () => {
  it('finds the action files', () => {
    expect(actionFiles.length).toBeGreaterThan(30)
  })

  it('tells a refusal from any other answer', async () => {
    const went = await outcomeOf(async () => ({ saved: true }))
    expect(REFUSALS).not.toContain(went.answer)
    expect((await outcomeOf(async () => ({ error: 'Unauthorized' }))).answer).toBe('Unauthorized')
    const threw = await outcomeOf(async () => {
      throw new Error('Invalid input')
    })
    expect(REFUSALS).not.toContain(threw.answer)
  })

  it.each(actionFiles)(
    '%s refuses, having asked for the session and nothing else',
    async (file) => {
      const loaded = (await import(path.join(ROOT, file))) as Record<string, unknown>
      const exports = Object.entries(loaded)
      expect(exports.length).toBeGreaterThan(0)
      for (const [key, action] of exports) {
        const label = `${path.basename(file)} ${key}`
        if (BEFORE_A_SESSION.includes(label)) continue
        expect(action, label).toBeTypeOf('function')
        const { asked, answer } = await outcomeOf(action as () => unknown)
        expect(asked.length, `${label} never asked for the session`).toBeGreaterThan(0)
        expect(asked, `${label} went on without one`).not.toContain('database')
        if (label in EMPTY_ANSWER) expect(answer, label).toEqual(EMPTY_ANSWER[label])
        else expect(REFUSALS, `${label} answered ${JSON.stringify(answer)}`).toContain(answer)
      }
    },
    SCAN_TIMEOUT_MS,
  )

  it('counts the actions written inline', () => {
    const inline = marked.filter((found) => found.inline > 0)
    expect(
      Object.fromEntries(inline.map((found) => [path.relative(ROOT, found.file), found.inline])),
    ).toEqual(INLINE)
  })
})

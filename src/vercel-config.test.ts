import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

interface VercelConfig {
  readonly ignoreCommand: string
}

const config = JSON.parse(
  readFileSync(resolve(process.cwd(), 'vercel.json'), 'utf8'),
) as VercelConfig

/** Vercel skips the build when the ignore command exits 0 and builds on any other code. */
function exitCodeFor(branch: string): number {
  try {
    execFileSync('sh', ['-c', config.ignoreCommand], {
      env: { ...process.env, VERCEL_GIT_COMMIT_REF: branch },
    })
    return 0
  } catch (error) {
    return (error as { readonly status: number }).status
  }
}

describe('vercel.json ignoreCommand', () => {
  it('skips builds for every branch except main', () => {
    expect(exitCodeFor('claude/some-feature')).toBe(0)
    expect(exitCodeFor('feature/main')).toBe(0)
    expect(exitCodeFor('')).toBe(0)
  })

  it('builds main', () => {
    expect(exitCodeFor('main')).toBe(1)
  })
})

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

interface VercelCron {
  readonly path: string
  readonly schedule: string
}

interface VercelConfig {
  readonly ignoreCommand: string
  readonly crons: readonly VercelCron[]
  readonly git: {
    readonly deploymentEnabled: Readonly<Record<string, boolean>>
  }
}

const config = JSON.parse(
  readFileSync(resolve(process.cwd(), 'vercel.json'), 'utf8'),
) as VercelConfig

/** Vercel skips the build when the ignore command exits 0 and builds on any other code. */
function exitCodeFor(branch: string | undefined): number {
  const env = { ...process.env, VERCEL_GIT_COMMIT_REF: branch }
  if (branch === undefined) delete env.VERCEL_GIT_COMMIT_REF
  try {
    execFileSync('sh', ['-c', config.ignoreCommand], { env })
    return 0
  } catch (error) {
    return (error as { readonly status: number }).status
  }
}

describe('vercel.json ignoreCommand', () => {
  it('skips builds for every named branch except main', () => {
    expect(exitCodeFor('claude/some-feature')).toBe(0)
    expect(exitCodeFor('feature/main')).toBe(0)
  })

  it('builds main', () => {
    expect(exitCodeFor('main')).toBe(1)
  })

  it('builds when the ref is empty or unset, so a deploy without git metadata is never skipped', () => {
    expect(exitCodeFor('')).toBe(1)
    expect(exitCodeFor(undefined)).toBe(1)
  })
})

describe('vercel.json git.deploymentEnabled', () => {
  const rules = config.git.deploymentEnabled

  it('lets main create deployments', () => {
    expect(rules.main).toBe(true)
  })

  it('turns every other rule off, so main is the only branch that deploys', () => {
    const enabled = Object.keys(rules).filter((pattern) => rules[pattern])
    expect(enabled).toEqual(['main'])
  })

  it('covers branch names with and without a slash, since `*` alone stops at one', () => {
    expect(rules['*']).toBe(false)
    expect(rules['**']).toBe(false)
    expect(rules['claude/**']).toBe(false)
  })

  it('keeps the ignore command as a second guard', () => {
    expect(config.ignoreCommand).toContain('VERCEL_GIT_COMMIT_REF')
  })
})

describe('vercel.json crons (#405)', () => {
  it('schedules the daily OAuth sweep and the weekly conversation clean-up, nothing else', () => {
    expect(config.crons).toEqual([
      { path: '/api/cron/oauth-sweep', schedule: '30 3 * * *' },
      { path: '/api/cron/cleanup-conversations', schedule: '0 3 * * 0' },
    ])
  })

  it('points every cron at a route handler that exists', () => {
    for (const { path } of config.crons) {
      expect(existsSync(resolve(process.cwd(), 'src/app', `.${path}`, 'route.ts'))).toBe(true)
    }
  })
})

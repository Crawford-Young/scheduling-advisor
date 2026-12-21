import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { REFUSED_FINISH_REASON } from '@/lib/chat/finish-reason'

const SRC = path.join(process.cwd(), 'src')
const MODULE = path.join(SRC, 'lib', 'chat', 'finish-reason.ts')

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)
    if (statSync(full).isDirectory()) return sourceFiles(full)
    return /\.tsx?$/.test(name) ? [full] : []
  })

describe('REFUSED_FINISH_REASON', () => {
  it('is the AI SDK finish reason for a refusal', () => {
    expect(REFUSED_FINISH_REASON).toBe('content-filter')
  })

  it('is defined once, in the client-safe module', () => {
    const definers = sourceFiles(SRC).filter((file) =>
      /(?:const|let|var)\s+REFUSED_FINISH_REASON\b/.test(readFileSync(file, 'utf8')),
    )
    expect(definers).toEqual([MODULE])
  })

  it('is the only place src spells the refusal literal outside tests', () => {
    const spellers = sourceFiles(SRC).filter(
      (file) =>
        file !== MODULE &&
        !/\.test\.tsx?$/.test(file) &&
        readFileSync(file, 'utf8').includes(`'${REFUSED_FINISH_REASON}'`),
    )
    expect(spellers).toEqual([])
  })

  it('stays pure: the module imports and re-exports nothing', () => {
    const text = readFileSync(MODULE, 'utf8')
    expect(text).not.toMatch(/^\s*import\b/m)
    expect(text).not.toMatch(/\bfrom\s+['"]/)
  })
})

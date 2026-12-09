// @vitest-environment node
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, it, expect, vi } from 'vitest'
import { createResolveHook, resolveTsSpecifier } from '../../../../evals/cy/resolve-hook'

const ROOT = path.resolve(__dirname, '../../../..')
const SRC = path.join(ROOT, 'src')
const PARENT = pathToFileURL(path.join(ROOT, 'evals/cy/request.ts')).href

function url(relative: string): string {
  return pathToFileURL(path.join(ROOT, relative)).href
}

describe('resolveTsSpecifier', () => {
  it('maps the @/ alias and an extensionless relative import to the .ts file', () => {
    expect(resolveTsSpecifier('@/lib/chat/request-parts', PARENT, SRC)).toBe(
      url('src/lib/chat/request-parts.ts'),
    )
    expect(resolveTsSpecifier('./case-schema', PARENT, SRC)).toBe(url('evals/cy/case-schema.ts'))
    expect(resolveTsSpecifier('../cy/ledger', PARENT, SRC)).toBe(url('evals/cy/ledger.ts'))
  })

  it('maps a directory import to its index.ts', () => {
    expect(resolveTsSpecifier('@/lib/chat/modes', PARENT, SRC)).toBe(
      url('src/lib/chat/modes/index.ts'),
    )
  })

  it('leaves packages, node builtins and anything it cannot find to Node', () => {
    expect(resolveTsSpecifier('zod', PARENT, SRC)).toBeNull()
    expect(resolveTsSpecifier('node:fs', PARENT, SRC)).toBeNull()
    expect(resolveTsSpecifier('./no-such-module', PARENT, SRC)).toBeNull()
    expect(resolveTsSpecifier('@/no/such/module', PARENT, SRC)).toBeNull()
  })

  it('never rewrites an import made from inside node_modules or with no file parent', () => {
    const dependency = url('node_modules/zod/index.js')
    expect(resolveTsSpecifier('./case-schema', dependency, SRC)).toBeNull()
    expect(resolveTsSpecifier('./case-schema', undefined, SRC)).toBeNull()
    expect(resolveTsSpecifier('./case-schema', 'data:text/javascript,0', SRC)).toBeNull()
  })
})

describe('createResolveHook', () => {
  it('hands Node the rewritten URL, or the specifier untouched', () => {
    const next = vi.fn((specifier: string) => ({ url: specifier }))
    const hook = createResolveHook(SRC)
    const context = { parentURL: PARENT }

    expect(hook('./ledger', context, next)).toEqual({ url: url('evals/cy/ledger.ts') })
    expect(hook('zod', context, next)).toEqual({ url: 'zod' })
    expect(next).toHaveBeenNthCalledWith(1, url('evals/cy/ledger.ts'), context)
    expect(next).toHaveBeenNthCalledWith(2, 'zod', context)
  })
})

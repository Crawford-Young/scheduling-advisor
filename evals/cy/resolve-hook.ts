import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * Lets Node run the eval's TypeScript directly (built-in type stripping) with
 * no extra dependency. Node resolves neither the `@/` alias nor an import with
 * no extension, which the app's modules use throughout; this hook resolves
 * both to the `.ts` file. `run.mjs` registers it. Keep this file free of
 * anything but erasable type syntax and `node:` imports: it loads before the
 * hook exists.
 */

const ALIAS_PREFIX = '@/'
const FILE_PROTOCOL = 'file:'
const DEPENDENCY_SEGMENT = '/node_modules/'

/** The file URL a specifier should load, or null to leave it to Node. */
export function resolveTsSpecifier(
  specifier: string,
  parentURL: string | undefined,
  srcDir: string,
): string | null {
  if (!parentURL?.startsWith(FILE_PROTOCOL) || parentURL.includes(DEPENDENCY_SEGMENT)) return null
  let base: string
  if (specifier.startsWith(ALIAS_PREFIX)) {
    base = path.join(srcDir, specifier.slice(ALIAS_PREFIX.length))
  } else if (specifier.startsWith('./') || specifier.startsWith('../')) {
    base = path.resolve(path.dirname(fileURLToPath(parentURL)), specifier)
  } else {
    return null
  }
  const found = [`${base}.ts`, path.join(base, 'index.ts')].find((file) => existsSync(file))
  return found === undefined ? null : pathToFileURL(found).href
}

interface ResolveContext {
  readonly parentURL?: string
}

/** The shape of a synchronous `resolve` hook, as `module.registerHooks` calls it. */
export type ResolveHook = <Context extends ResolveContext, Result>(
  specifier: string,
  context: Context,
  nextResolve: (specifier: string, context: Context) => Result,
) => Result

/** A synchronous `resolve` hook for `module.registerHooks`. */
export function createResolveHook(srcDir: string): ResolveHook {
  return function resolve<Context extends ResolveContext, Result>(
    specifier: string,
    context: Context,
    nextResolve: (specifier: string, context: Context) => Result,
  ): Result {
    return nextResolve(
      resolveTsSpecifier(specifier, context.parentURL, srcDir) ?? specifier,
      context,
    )
  }
}

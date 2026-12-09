// Entry shim for `just cy-eval`: process wiring only, no logic (excluded from
// coverage for that reason). Node strips the types itself; the resolve hook
// supplies the `@/` alias and extensionless imports, so no runner is installed.
import { registerHooks } from 'node:module'
import path from 'node:path'
import { createResolveHook } from './resolve-hook.ts'

const evalDir = import.meta.dirname
registerHooks({ resolve: createResolveHook(path.resolve(evalDir, '../../src')) })

const { main } = await import('./cli.ts')
const { createAnthropicEvalClient } = await import('./client.ts')
process.exitCode = await main({
  argv: process.argv.slice(2),
  env: process.env,
  out: (line) => process.stdout.write(`${line}\n`),
  createClient: (apiKey) => createAnthropicEvalClient(apiKey),
  evalDir,
  proc: process,
})

// Entry shim for `just cy-eval-export <email> <out-file>`: process wiring only,
// no logic (excluded from coverage for that reason). The owner runs it on their
// own machine with DATABASE_URL in the environment; it is never an argument and
// never printed. Everything else lives in ./chat-export.ts.
import { registerHooks } from 'node:module'
import path from 'node:path'
import { neon } from '@neondatabase/serverless'
import { createResolveHook } from './resolve-hook.ts'

const evalDir = import.meta.dirname
registerHooks({ resolve: createResolveHook(path.resolve(evalDir, '../../src')) })

const { exportChats } = await import('./chat-export.ts')
process.exitCode = await exportChats({
  argv: process.argv.slice(2),
  env: process.env,
  out: (line) => process.stdout.write(`${line}\n`),
  connect: (databaseUrl) => {
    const sql = neon(databaseUrl)
    return (text, params) => sql.query(text, [...params])
  },
  repoRoot: path.resolve(evalDir, '../..'),
  cwd: process.cwd(),
})

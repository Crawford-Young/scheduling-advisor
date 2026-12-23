// Writes auth-schema.mjs with Better Auth's own drizzle schema generator (the
// one `npx auth generate` runs), fed the same options the check uses. The
// generator is not a public export, so it is loaded from the installed dist.
import { readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { authOptions } from './auth.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const adapterDist = path.dirname(fileURLToPath(import.meta.resolve('@better-auth/drizzle-adapter')))
const chunk = readdirSync(adapterDist).find((name) => name.startsWith('generate-drizzle-schema-'))
if (!chunk) throw new Error(`no generate-drizzle-schema chunk in ${adapterDist}`)
const { generateDrizzleSchema } = await import(pathToFileURL(path.join(adapterDist, chunk)).href)

const out = path.join(here, 'auth-schema.mjs')
const { code } = await generateDrizzleSchema({
  options: authOptions(),
  file: out,
  provider: 'pg',
  adapterConfig: {},
})
// The installed adapter ships only the relations-v2 generator (drizzle 1.x
// `defineRelationsPart`), which drizzle-orm 0.45 (the repo's) lacks. The table
// definitions are the same in both; the relations only serve the adapter's
// experimental joins, which this check leaves off. Keep the tables only.
const RELATIONS_START = '\nexport const authRelations'
const tablesOnly = code
  .slice(0, code.includes(RELATIONS_START) ? code.indexOf(RELATIONS_START) : undefined)
  .replace('import { defineRelationsPart } from "drizzle-orm";\n', '')
writeFileSync(out, `${tablesOnly.trimEnd()}\n`)
process.stdout.write(`wrote ${out} (${tablesOnly.length} bytes) from ${chunk}\n`)

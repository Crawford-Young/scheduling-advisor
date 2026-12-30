// Entry shim for the extension build: process wiring only, no logic (outside the
// coverage list for that reason).
import path from 'node:path'
import { build } from './build/bundle.mjs'

await build(process.argv.slice(2), path.join(import.meta.dirname, 'dist'), (line) =>
  process.stdout.write(`${line}\n`),
)

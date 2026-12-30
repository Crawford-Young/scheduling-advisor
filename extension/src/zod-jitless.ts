import { config } from 'zod'

// Zod compiles object parsers with `new Function` where it can, which the
// extension's CSP refuses. Imported before any module that makes a schema.
config({ jitless: true })

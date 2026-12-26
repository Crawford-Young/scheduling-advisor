import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

// The import tables have no provider column: a stored calendar id says whose
// calendar it is, and only `calendar-provider.ts` knows how (cybond-specs#62).
// So no other file may spell the prefix, a calendar service is read only
// through `readerFor`, and every file that names an import table is listed here
// with how it treats a calendar's provider, so a new one is decided, not missed.

const ROOT = path.resolve(__dirname, '../..')
const SOURCE = /\.(ts|tsx)$/
const TEST = /\.test\.(ts|tsx)$/
const PREFIX = /['"`]outlook:|OUTLOOK_ID_PREFIX/
const TABLES =
  /\b(googleImportCalendars|googleEventLinks|google_import_calendars|google_event_links)\b/
const GOOGLE_READ =
  /\b(listGoogleCalendars|listGoogleEvents|listGoogleEventsByUid|getGoogleEvent|listGoogleInstances)\b/

function sources(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = `${dir}/${entry.name}`
    if (entry.isDirectory()) return sources(file)
    return SOURCE.test(entry.name) && !TEST.test(entry.name) ? [file] : []
  })
}

/** Comments out, so prose may name what code may not. */
const code = (file: string): string =>
  readFileSync(path.join(ROOT, file), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/.*$/gm, '$1')

const FILES = sources('src').map((file) => ({ file, text: code(file) }))
const naming = (pattern: RegExp): string[] =>
  FILES.filter(({ text }) => pattern.test(text)).map(({ file }) => file)

/** Asks `calendar-provider.ts` or `calendarOf` whose calendar it has. */
const BY_PROVIDER: readonly string[] = [
  'src/server/google-import/manage.ts',
  'src/server/google-import/runs.ts',
  'src/server/google-import/stop.ts',
  'src/server/google-import/sync.ts',
]
/** Means the same for every provider: one calendar, event or series by its stored id, or all of a person's. */
const EVERY_PROVIDER: readonly string[] = [
  'src/db/schema.ts',
  'src/server/core/sharing-choices.ts',
  'src/server/google-import/collapse.ts',
  'src/server/google-import/links.ts',
  'src/server/google-import/released-starts.ts',
  'src/server/google-import/skip-slots.ts',
  'src/server/sharing-choice-rows.ts',
]

describe('whose calendar a stored id is (cybond-specs#62)', () => {
  it('is spelled in one module and its SQL twin', () => {
    expect(naming(PREFIX).sort()).toEqual([
      'src/lib/calendar-provider.ts',
      'src/server/google-import/provider-sql.ts',
    ])
  })

  it('is decided for every file that names an import table', () => {
    expect(naming(TABLES).sort()).toEqual([...BY_PROVIDER, ...EVERY_PROVIDER].sort())
  })

  it('is asked through the helpers where it matters', () => {
    for (const file of BY_PROVIDER) {
      expect(code(file), file).toMatch(/\b(providerOf|calendarOf)\(/)
    }
  })

  it('picks the reader: nothing else reads Google’s calendars', () => {
    expect(naming(GOOGLE_READ).sort()).toEqual([
      'src/server/google-import/reader.ts',
      'src/server/services/impl/google-calendar-read.ts',
    ])
  })
})

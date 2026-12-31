import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROOT, SOURCE_FILE, SRC, TEST_FILE } from './support/source-scan'

// What Cy is given unasked leaves out what came from Google by ONE test:
// `importedRowIds`, `notImported` and `seriesNotImported` in
// src/server/google-import/links.ts (docs/agents/google-import.md, "Cy's context
// block"). "No link names this row" is another question, the one the import's
// own writes ask, and a merged series answers it as if the person had made it.
// So the files that ask it are listed here: a new one names why it is not about
// what Cy reads.
const LINK_QUESTION = /\b(?:notLinked|seriesNotLinked)\b/
const MAY_ASK: readonly string[] = [
  // A rule edit's rebuild leaves the import's rows to the import.
  'src/server/core/series.ts',
  // "Add to series" refuses the import's events and series.
  'src/server/core/series-added.ts',
  'src/server/queries/series-added.ts',
]
const IMPORT_DIRECTORY = 'src/server/google-import/'
const FROM_LINKS = /import\s*\{([^}]*)\}\s*from '@\/server\/google-import\/links'/

const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .map((file) => path.relative(ROOT, path.join(SRC, file)).split(path.sep).join('/'))
  .filter((file) => SOURCE_FILE.test(file) && !TEST_FILE.test(file))
  .map((file) => ({ file, text: readFileSync(path.join(ROOT, file), 'utf8') }))

const linksImports = (file: string): string[] =>
  (FROM_LINKS.exec(sources.find((source) => source.file === file)!.text)?.[1] ?? '')
    .split(',')
    .map((name) => name.replace('type ', '').trim())
    .filter((name) => name !== '')
    .sort()

describe('what came from Google, for Cy', () => {
  it('is not asked of the links by any file but the listed ones', () => {
    const asking = sources
      .filter(({ file, text }) => !file.startsWith(IMPORT_DIRECTORY) && LINK_QUESTION.test(text))
      .map(({ file }) => file)
    expect(asking.sort()).toEqual([...MAY_ASK].sort())
  })

  it('is one test in the context block and in a Retry', () => {
    expect(linksImports('src/lib/chat/context-builder.ts')).toEqual([
      'ImportedRowIds',
      'importedRowIds',
    ])
    expect(linksImports('src/server/queries/chat-retry.ts')).toEqual([
      'notImported',
      'seriesNotImported',
    ])
  })
})

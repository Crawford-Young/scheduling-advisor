import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const APP_DIR = path.join(process.cwd(), 'src/app/(app)')
const PAGE_FILE = /^page\.(tsx|ts|jsx|js)$/
const TITLE = /export const metadata: Metadata = \{ title: '([^']+) \| Cybond' \}/

/** Next announces a navigation by its title, so each signed-in page has its own. */
const pages = readdirSync(APP_DIR, { recursive: true, encoding: 'utf8' })
  .filter((file) => PAGE_FILE.test(path.basename(file)))
  .sort()

const titleOf = (file: string): string | undefined =>
  TITLE.exec(readFileSync(path.join(APP_DIR, file), 'utf8'))?.[1]

describe('signed-in page titles', () => {
  it.each(pages)('%s has a title', (file) => {
    expect(titleOf(file)).toBeDefined()
  })

  it('finds the pages, and no two share a title', () => {
    expect(pages).toContain(path.join('calendar', 'page.tsx'))
    expect(new Set(pages.map(titleOf)).size).toBe(pages.length)
  })
})

import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { API_KEY_ENV, redactKey } from './config'

/**
 * `key-check`: whether the key, or its first characters, is in any file under
 * a directory. It is run on the record files of a run before they are
 * committed anywhere. It sends nothing, writes nothing and prints file names
 * and counts only: never the key, a part of it, or a line it was found on.
 * Anything but a finished search with no match is a non-zero exit.
 */

export const KEY_CHECK_MODE = 'key-check'
/** A cut-off copy of the key (an error message, a log line) is still a leak: this much of it is searched for too. */
export const KEY_PREFIX_LENGTH = 16
/** Below this a value is not a provider key, and its first characters would match ordinary text. */
export const MIN_KEY_LENGTH = 40
export const EXIT_KEY_CHECK_CLEAN = 0
export const EXIT_KEY_FOUND = 1
/** The search did not finish, so the directory is not known to be clean. */
export const EXIT_KEY_CHECK_NOT_RUN = 2
const DOCS = 'See "Key check" in docs/agents/cy-eval.md.'

export interface KeyCheckDeps {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly out: (line: string) => void
  /** The arguments after the mode: exactly one directory. */
  readonly args: readonly string[]
}

/** Every file under `dir` relative to it, in name order; or the name of an entry that is neither a file nor a directory. */
function filesUnder(dir: string): { files: string[] } | { notSearchable: string } {
  const files: string[] = []
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    const name = path.relative(dir, path.join(entry.parentPath, entry.name))
    // A link is not followed, so what it points at would go unsearched.
    if (!entry.isFile()) return { notSearchable: name }
    files.push(name)
  }
  return { files: files.sort() }
}

/** Runs the check and returns its exit code: 0 clean, 1 the key or its start was found, 2 the search did not run. */
export function runKeyCheck(deps: KeyCheckDeps): number {
  // Read as the harness reads it for a spending run: white space around the value is dropped.
  const key = deps.env[API_KEY_ENV]?.trim() ?? ''
  const prefix = key.slice(0, KEY_PREFIX_LENGTH)
  // A directory or file name may itself hold the key, so every line printed is scrubbed of both.
  const out = (line: string): void =>
    deps.out(key === '' ? line : redactKey(redactKey(line, key), prefix))
  const notRun = (why: string): number => {
    out(
      `Key check did not run: ${why}. Nothing is known to be clean: do not commit or push the directory. ${DOCS}`,
    )
    return EXIT_KEY_CHECK_NOT_RUN
  }

  const [dir, ...others] = deps.args
  if (dir === undefined || others.length > 0 || dir.startsWith('-')) {
    return notRun('give exactly one directory and no flag (just cy-eval key-check <dir>)')
  }
  if (key === '') return notRun(`${API_KEY_ENV} is not set or is blank`)
  if (key.length < MIN_KEY_LENGTH) {
    return notRun(
      `${API_KEY_ENV} is shorter than ${MIN_KEY_LENGTH} characters, too short to be the key`,
    )
  }

  const wholeKey = Buffer.from(key)
  const keyStart = Buffer.from(prefix)
  const matches: string[] = []
  let searched: number
  try {
    const listing = filesUnder(dir)
    if ('notSearchable' in listing) {
      return notRun(
        `${listing.notSearchable} is neither a file nor a directory (a link is not followed)`,
      )
    }
    searched = listing.files.length
    for (const name of listing.files) {
      // Bytes, not text: a file that is no valid text is searched all the same.
      const content = readFileSync(path.join(dir, name))
      const found = [
        ...(name.includes(prefix) ? ['in its name'] : []),
        ...(content.includes(wholeKey) ? ['the whole key'] : []),
        ...(!content.includes(wholeKey) && content.includes(keyStart)
          ? [`the first ${KEY_PREFIX_LENGTH} characters`]
          : []),
      ]
      if (found.length > 0) matches.push(`  ${name}: ${found.join(', ')}`)
    }
  } catch (error) {
    return notRun(`${dir} could not be read (${(error as NodeJS.ErrnoException).code})`)
  }
  if (searched === 0) return notRun(`${dir} holds no file, so nothing was searched`)

  const what = `${API_KEY_ENV} or its first ${KEY_PREFIX_LENGTH} characters`
  if (matches.length > 0) {
    for (const line of matches) out(line)
    out(
      `Key check FAILED: ${matches.length} of ${searched} file(s) under ${dir} hold ${what} (named above; the key and the matching lines are not printed). Do not commit or push the directory. ${DOCS}`,
    )
    return EXIT_KEY_FOUND
  }
  out(
    `Key check passed: none of ${searched} file(s) under ${dir} holds ${what}, in its content or in its name.`,
  )
  return EXIT_KEY_CHECK_CLEAN
}

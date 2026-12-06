// Pure helpers for scripts/db/promotions.mjs (cybond-specs#21): no I/O, unit-tested in
// tests/unit/scripts/. Error messages never echo what was typed, only the flag at fault.

export const KINDS = ['signup', 'code']
export const MAX_LABEL_LENGTH = 60
export const MAX_WHOLE_NUMBER = 1_000_000
/** A code is guessed at the redeem limiter's pace (5 tries per 15 minutes), so keep it long. */
export const MIN_CODE_LENGTH = 8
/** The Redeem field's own limit (PROMOTION_CODE_MAX_LENGTH in src/lib/schemas/promotion-code.ts). */
export const MAX_CODE_LENGTH = 64
const CODE_PATTERN = /^[A-Za-z0-9-]+$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const WHOLE_NUMBER_PATTERN = /^\d+$/
// Date, time to the minute (seconds and milliseconds optional), and a zone: Z or +hh:mm.
const ISO_TIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/
const CREATE_FLAGS = ['kind', 'label', 'tokens', 'starts', 'ends', 'max-grants', 'code']
const MS_PER_MINUTE = 60_000

export const USAGE = `Schedules token deals (cybond-specs#21). Reads DATABASE_URL from the environment.
Nothing is written without --apply: a run without it only prints what it would do.

  list
      Every deal with its status, window (UTC), tokens and grants so far.
  create --kind signup|code --label TEXT --tokens N --starts TIME|now --ends TIME
         [--max-grants N] [--code CODE] [--apply]
      A signup deal goes to every account created inside the window; a code deal to
      whoever redeems its code on the Tokens page inside the window. TIME is ISO 8601
      with a zone, like 2027-01-05T09:00:00Z; the end is exclusive.
  end ID [--apply]
      Ends a deal now (a scheduled one never starts). Tokens already granted stay.`

/**
 * @typedef {{ kind: string, code: string | null, label: string, tokens: number,
 *   startsAt: Date, endsAt: Date, maxGrants: number | null }} NewPromotion
 * @typedef {{ command: 'help' } | { command: 'list' }
 *   | { command: 'create', apply: boolean, promotion: NewPromotion }
 *   | { command: 'end', apply: boolean, id: string }} Command
 * @typedef {{ id?: string, kind: string, code: string | null, label: string, tokens: number,
 *   startsAt: Date | string, endsAt: Date | string, maxGrants: number | null,
 *   grants?: number }} PromotionRow
 */

/**
 * Splits `--flag value` / `--flag=value` options from positional words. `--apply` is a switch.
 * @param {readonly string[]} args
 * @param {readonly string[]} allowed flags taking a value
 */
function splitOptions(args, allowed) {
  /** @type {Map<string, string>} */
  const options = new Map()
  /** @type {string[]} */
  const words = []
  let apply = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg.startsWith('--')) {
      words.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    const name = arg.slice(2, eq === -1 ? undefined : eq)
    if (name === 'apply') {
      if (eq !== -1) throw new Error('--apply takes no value')
      apply = true
      continue
    }
    if (!allowed.includes(name)) throw new Error('unknown option (see --help)')
    if (options.has(name)) throw new Error(`--${name} is given twice`)
    let value
    if (eq !== -1) value = arg.slice(eq + 1)
    else {
      value = args[i + 1]
      if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`)
      i++
    }
    options.set(name, value)
  }
  return { options, words, apply }
}

/**
 * @param {Map<string, string>} options
 * @param {string} name
 */
function required(options, name) {
  const value = options.get(name)
  if (value === undefined) throw new Error(`--${name} is required`)
  return value
}

/**
 * @param {string} value
 * @param {string} name
 */
function wholeNumber(value, name) {
  const n = WHOLE_NUMBER_PATTERN.test(value) ? Number(value) : NaN
  if (!(n >= 1 && n <= MAX_WHOLE_NUMBER)) {
    throw new Error(`--${name} must be a whole number from 1 to ${MAX_WHOLE_NUMBER}`)
  }
  return n
}

/**
 * @param {string} value
 * @param {string} name
 * @param {Date | null} now what `now` means, or null when `now` is not allowed
 */
function instant(value, name, now) {
  if (now !== null && value === 'now') return now
  const match = ISO_TIME_PATTERN.exec(value)
  const ms = match ? Date.parse(value) : NaN
  if (match) {
    const [, year, month, day] = match.map(Number)
    // Date.parse rolls 2027-02-30 over into March; refuse a day the month does not have.
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate()
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth) return badTime(name, now)
  }
  return Number.isNaN(ms) ? badTime(name, now) : new Date(ms)
}

/**
 * @param {string} name
 * @param {Date | null} now
 * @returns {never}
 */
function badTime(name, now) {
  const orNow = now === null ? '' : ', or now'
  throw new Error(`--${name} must be an ISO time with a zone, like 2027-01-05T09:00:00Z${orNow}`)
}

/**
 * @param {Map<string, string>} options
 * @param {Date} now
 * @returns {NewPromotion}
 */
function newPromotion(options, now) {
  const kind = required(options, 'kind')
  if (!KINDS.includes(kind)) throw new Error('--kind must be signup or code')
  const label = required(options, 'label').trim()
  if (label === '' || label.length > MAX_LABEL_LENGTH || CONTROL_CHARS.test(label)) {
    throw new Error(`--label must be 1-${MAX_LABEL_LENGTH} characters on one line`)
  }
  const tokens = wholeNumber(required(options, 'tokens'), 'tokens')
  const startsAt = instant(required(options, 'starts'), 'starts', now)
  const endsAt = instant(required(options, 'ends'), 'ends', null)
  if (endsAt <= startsAt) throw new Error('--ends must be after --starts')
  if (endsAt <= now) throw new Error('--ends is already in the past')
  const cap = options.get('max-grants')
  const maxGrants = cap === undefined ? null : wholeNumber(cap, 'max-grants')
  const code = options.get('code') ?? null
  if (kind === 'signup' && code !== null) {
    throw new Error('--code is only for a code deal (a signup deal has none)')
  }
  if (kind === 'code') {
    if (code === null) throw new Error('--code is required for a code deal')
    if (
      code.length < MIN_CODE_LENGTH ||
      code.length > MAX_CODE_LENGTH ||
      !CODE_PATTERN.test(code)
    ) {
      throw new Error(
        `--code must be ${MIN_CODE_LENGTH}-${MAX_CODE_LENGTH} letters, digits or dashes`,
      )
    }
  }
  return { kind, code, label, tokens, startsAt, endsAt, maxGrants }
}

/**
 * The command line, validated. Throws an Error whose message is safe to print.
 * @param {readonly string[]} argv the arguments after the script name
 * @param {Date} now
 * @returns {Command}
 */
export function parseCommand(argv, now) {
  const [command, ...rest] = argv
  if (command === undefined || ['help', '-h', '--help'].includes(command))
    return { command: 'help' }
  if (command === 'list') {
    if (rest.length > 0) throw new Error('list takes no arguments')
    return { command: 'list' }
  }
  if (command === 'create') {
    const { options, words, apply } = splitOptions(rest, CREATE_FLAGS)
    if (words.length > 0) throw new Error('unexpected argument (see --help)')
    return { command: 'create', apply, promotion: newPromotion(options, now) }
  }
  if (command === 'end') {
    const { words, apply } = splitOptions(rest, [])
    if (words.length !== 1 || !UUID_PATTERN.test(words[0])) {
      throw new Error('end needs the deal id (see list)')
    }
    return { command: 'end', apply, id: words[0].toLowerCase() }
  }
  throw new Error('unknown command (expected create, end, list or help)')
}

/**
 * Where a deal stands at `now`. Its window includes the start and excludes the end.
 * @param {PromotionRow} row
 * @param {Date} now
 * @returns {'scheduled' | 'active' | 'full' | 'ended'}
 */
export function promotionStatus(row, now) {
  if (now < new Date(row.startsAt)) return 'scheduled'
  if (now >= new Date(row.endsAt)) return 'ended'
  return row.maxGrants !== null && (row.grants ?? 0) >= row.maxGrants ? 'full' : 'active'
}

/** @param {Date | string} value */
function utcMinute(value) {
  const iso = new Date(Math.floor(new Date(value).getTime() / MS_PER_MINUTE) * MS_PER_MINUTE)
  return `${iso.toISOString().slice(0, 10)} ${iso.toISOString().slice(11, 16)} UTC`
}

/**
 * One line per deal for `list` and the dry runs. A row with no `grants` is a draft.
 * @param {PromotionRow} row
 * @param {Date} now
 */
export function describePromotion(row, now) {
  const kind = row.kind === 'code' ? `code ${row.code}` : 'signup'
  const grants =
    row.grants === undefined
      ? row.maxGrants === null
        ? 'no cap'
        : `cap ${row.maxGrants}`
      : `grants ${row.grants}${row.maxGrants === null ? ' (no cap)' : ` of ${row.maxGrants}`}`
  const parts = [
    promotionStatus(row, now),
    kind,
    JSON.stringify(row.label),
    `${row.tokens} tokens`,
    `${utcMinute(row.startsAt)} -> ${utcMinute(row.endsAt)}`,
    grants,
  ]
  return (row.id === undefined ? parts : [row.id, ...parts]).join('  ')
}

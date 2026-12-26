import { randomInt, randomUUID } from 'node:crypto'
import { existsSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { CONFIRMED_SIGNAL_PREFIX, DENY_SIGNAL } from '@/lib/chat/card-signal'
import { extractText } from '@/lib/chat/message-content'
import { SESSION_LINK_ROLE } from '@/lib/chat/session-link'

/**
 * The owner-run export behind `just cy-eval-export`: one account's own Cy
 * conversations, read with SELECTs only, passed through the rule-based scrub
 * and written to one local file. Everything it touches is an argument
 * (`ExportDeps`), so tests drive it with a fake query function;
 * `export-chats.mjs` is the only place that wires the real database client.
 *
 * The rules find shapes (an address, a number, a date), never meaning: another
 * person's name, a place, an employer or an event title passes through
 * untouched. The file therefore says `manualPassRequired: true`, and no turn
 * from it may enter a case set unread. See docs/agents/cy-eval.md.
 */

export const EXIT_OK = 0
/** Refused before anything was read, or failed; nothing was written either way. */
export const EXIT_FAILED = 1

/** One read-only statement against the database; the entry script supplies the real one. */
export type QueryFn = (text: string, params: readonly unknown[]) => Promise<readonly unknown[]>

export interface ExportDeps {
  /** Arguments after the script name: the account email, then the output file. */
  readonly argv: readonly string[]
  readonly env: Readonly<Record<string, string | undefined>>
  readonly out: (line: string) => void
  /** Called once with `DATABASE_URL`, and only after every refusal check has passed. */
  readonly connect: (databaseUrl: string) => QueryFn
  /** This repository's working tree: an output file inside it, or inside any git work tree, is refused. */
  readonly repoRoot: string
  readonly cwd: string
  readonly randomKey?: () => string
  /** As `node:crypto`'s: an integer from `min` (inclusive) to `max` (exclusive). */
  readonly randomInt?: (min: number, max: number) => number
}

export interface AccountIdentity {
  readonly name: string | null
  readonly username: string | null
  readonly email: string
}

/** Every rule that is counted, in the order the counts are printed. */
export const SCRUB_RULES = [
  'url',
  'ownEmail',
  'email',
  'uuid',
  'address',
  'phone',
  'profilePath',
  'handle',
  'ownUsername',
  'ownName',
  'date',
  'confirmedLine',
  'confirmLine',
  'denyLine',
] as const

export type ScrubRule = (typeof SCRUB_RULES)[number]

export interface Scrubber {
  /** The text with every rule applied and its dates moved `shiftDays` days back. */
  scrub(text: string, shiftDays: number): string
  /** Replacements made so far, per rule. */
  readonly counts: Readonly<Record<ScrubRule, number>>
}

const DATABASE_URL_ENV = 'DATABASE_URL'
const HELP_FLAGS: readonly string[] = ['--help', '-h']
const FLAG_PREFIX = '-'
const URL_SCHEME_MARK = '://'
const EMAIL_MARK = '@'
const EXPECTED_ARGS = 2
/** What marks a git work tree: a directory in a main checkout, a file in a linked worktree. */
const GIT_ENTRY = '.git'
/** How a relative path that leaves its base begins; "..cache/x" is a child, not a way out. */
const LEAVES_BASE = `..${path.sep}`
const EXCLUSIVE_CREATE = 'wx'
const OWNER_ONLY_MODE = 0o600
const JSON_INDENT = 2
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9]*$/
const FALLBACK_ERROR_NAME = 'Error'

const DAYS_PER_WEEK = 7
const MS_PER_DAY = 86_400_000
const MIN_SHIFT_WEEKS = 1
const MAX_SHIFT_WEEKS = 52
const ISO_DATE_LENGTH = 10
/** A run with fewer digits is a time, a count or a room number; any longer run is replaced. */
const MIN_PHONE_DIGITS = 7
/** A one-letter part of a name (an initial) is too common a word to replace. */
const MIN_NAME_PART_LENGTH = 2

const USAGE = `Usage: just cy-eval-export <email> <out-file>

  Reads the Cy conversations of the one account with that exact email (SELECT only),
  applies the rule-based scrub and writes one JSON file. It never overwrites a file and
  refuses a path inside this repository or any other git work tree: give an absolute path
  outside every repository.

  ${DATABASE_URL_ENV} is read from the environment only; it is never an argument and never printed.
  Only counts are printed. The rules cannot find names of people or places: read every kept
  turn by hand before it enters a case set (docs/agents/cy-eval.md).`

const MANUAL_PASS_NOTE =
  'Rule-based scrub only. The names of other people and of places, and anything else personal in free text (event titles included), are NOT found by rule. Read and rewrite every kept turn by hand before it enters a case set, read the finished set against this file once more, then delete this file.'

/** The account, by exact email. The id it returns is the only one any later statement uses. */
const USER_SQL = 'SELECT id, name, username, email FROM users WHERE email = $1'

/**
 * Every message of that user's conversations that are not deleted. The
 * conversation is told apart by a rank computed in the database, so no id,
 * user id or title is selected at all.
 */
const MESSAGES_SQL = `SELECT
  dense_rank() OVER (ORDER BY c.created_at, c.id) AS grp,
  c.type AS type,
  c.model AS model,
  m.role AS role,
  m.content AS content,
  to_char(m.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"
FROM conversations c
JOIN messages m ON m.conversation_id = c.id
WHERE c.user_id = $1 AND c.deleted_at IS NULL
ORDER BY c.created_at, c.id, m.created_at, m.id`

const userRowSchema = z.object({
  id: z.string().min(1),
  name: z.string().nullable(),
  username: z.string().nullable(),
  email: z.string().min(1),
})

/** `type` and `model` are short enum words in the schema; anything else is not copied out. */
const enumWord = z.string().regex(/^[a-z0-9_-]{1,32}$/)

const messageRowSchema = z.object({
  grp: z.union([z.string(), z.number()]),
  type: enumWord,
  model: enumWord,
  role: z.string(),
  content: z.unknown(),
  createdAt: z
    .union([z.string(), z.date()])
    .transform((value) => new Date(value))
    .refine((date) => !Number.isNaN(date.getTime())),
})

type MessageRow = z.infer<typeof messageRowSchema>

const EXPORTED_ROLES = ['user', 'assistant'] as const
type ExportedRole = (typeof EXPORTED_ROLES)[number]

interface ExportedMessage {
  readonly role: ExportedRole
  readonly createdAt: string
  readonly text: string
}

interface ExportedConversation {
  /** Random, made here: it is not the conversation's id and cannot be traced to it. */
  readonly key: string
  readonly type: string
  readonly model: string
  readonly messages: readonly ExportedMessage[]
}

/** A refusal with a fixed message: it never carries an argument, a path or a row. */
class Refusal extends Error {}

/*
 * Every pattern below has to run in time linear in the line, because a stored
 * message can be one very long unbroken token. The two shapes that keep it so:
 * a rule that opens with a run of some class is tried only where that run
 * starts (the negative look-behind on the same class), and a rule that may turn
 * a candidate down takes the whole candidate first and decides afterwards.
 */
/** Combining marks count as letters: a decomposed "ö" is a letter and a mark. */
const LETTER_OR_DIGIT = String.raw`[\p{L}\p{M}\p{N}]`
/** The username ends where letters and digits end: "name_2024" and "name.dev" still hold it. */
const NOT_IN_USERNAME = `(?<!${LETTER_OR_DIGIT})`
const NOT_BEFORE_USERNAME = `(?!${LETTER_OR_DIGIT})`
/** A name ends where letters end, so one glued to a digit ("Robin2") is still found. */
const NAME_LETTER = String.raw`[\p{L}\p{M}]`
const NOT_IN_NAME = `(?<!${NAME_LETTER})`
const NOT_BEFORE_NAME = `(?!${NAME_LETTER})`
/** What may join two parts of the name into one placeholder: "Robin Quill", "Quill, Robin", "robin.quill". */
const NAME_JOIN = String.raw`(?:[ \t]+|[ \t]*[,\-\u2010\u2011][ \t]*|[._])`
const NAME_APOSTROPHES = String.raw`['\u2019]`
const ISO_DATE_SHAPE = String.raw`\d{4}-\d{2}-\d{2}(?!\d)`
const HANDLE_NAME = String.raw`[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?`
const URL_END = String.raw`[^\s\0<>"'.,;:!?)\]]`
const URL_BODY = String.raw`[^\s\0<>"']*${URL_END}`
/** A character of a host name, dots included: the run a bare domain is looked for in. */
const DOMAIN_RUN_CHAR = String.raw`[\p{L}\p{M}\p{N}.-]`
const TOP_LEVEL_NAME = String.raw`\p{L}{2,}`
/** What tells a bare domain from a sentence: a path or fragment, a port, or a query. */
const AFTER_DOMAIN = String.raw`(?=[/#]|:\d|\?${LETTER_OR_DIGIT})`
/** A character of a scheme, for any `scheme://`: slack://, file:///, ftp:// as much as https://. */
const SCHEME_CHAR = String.raw`[\p{L}\p{M}\p{N}+.-]`
/** The ASCII at sign, the full-width one and the small one. */
const AT_SIGNS = String.raw`@\uff20\ufe6b`
const AT_SIGN = `[${AT_SIGNS}]`
const EMAIL_LOCAL_CHAR = String.raw`[\p{L}\p{M}\p{N}._%+-]`
const EMAIL_LABEL_CHAR = String.raw`[\p{L}\p{M}\p{N}-]`
/** One label or more: a host with no dot ("pat@localhost") is an address too. */
const EMAIL_DOMAIN = String.raw`${EMAIL_LABEL_CHAR}+(?:\.${EMAIL_LABEL_CHAR}+)*`
/** A decimal digit of any script: ASCII, Arabic-Indic, full-width and the rest. */
const PHONE_DIGIT = String.raw`\p{Nd}`
/**
 * What may sit between the digits of one number: spaces (no-break, figure, thin
 * and narrow no-break ones too), brackets, a full stop, an underscore, a slash,
 * and the hyphens and dashes from U+2010 to U+2013 beside the ASCII one.
 */
const PHONE_SEPARATOR = String.raw` \t\u00a0\u2007\u2009\u202f()._/\-\u2010-\u2013`
/** "x12", "ext. 12": up to six digits, and never the start of a longer run of them. */
const PHONE_EXTENSION = String.raw`[ \t]?(?:[xX]|[eE][xX][tT]\.?)[ \t]?${PHONE_DIGIT}{1,6}(?!${PHONE_DIGIT})`
const ADDRESS_NAME_WORD = String.raw`[ \t]+\p{L}[\p{L}\p{N}'.-]*`

/** Street words that are rarely anything else: matched in any letter case. */
const STREET_WORDS = [
  'street',
  'st',
  'avenue',
  'ave',
  'road',
  'rd',
  'boulevard',
  'blvd',
  'lane',
  'ln',
  'highway',
  'hwy',
  'parkway',
  'pkwy',
  'terrace',
  'crescent',
] as const

/** Street words that are also everyday words ("a 30 minute drive"): matched only capitalised. */
const STREET_WORDS_CAPITALISED = [
  'Drive',
  'Dr',
  'Court',
  'Ct',
  'Way',
  'Place',
  'Pl',
  'Square',
  'Close',
] as const

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const CONFIRMED_LINE =
  /^\[CONFIRMED\] (.*) — (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})–(\d{2}:\d{2})( \(recurring\))?$/
/** The line the action card writes: `[CONFIRM] <the proposed action, in the model's words>`. */
const CONFIRM_LINE = /^\[CONFIRM\] (.*)$/
/**
 * The line a card writes on Deny: `[DENY] <summary>`, `[DENY] <summary> reason: <reason>`, or
 * the older bare `[DENY]` and `[DENY] reason: <reason>` that stored history still holds. The
 * pattern only takes the text after the word; `denialTail` splits it at the reason, so the match
 * stays linear in the line however many reasons it holds.
 */
const DENY_LINE = /^\[DENY\](?: (.+))?$/
/** What starts the reason of the older `[DENY] reason: <reason>` line. */
const DENY_REASON = 'reason: '
/** What joins the summary to the reason on a named `[DENY]` line. */
const DENY_REASON_MARKER = ` ${DENY_REASON}`
/** What a Windows line end leaves on a line once the text is split at its line feeds. */
const CARRIAGE_RETURN = '\r'
const SYNTAX_CHARACTER = /[\\^$.*+?()[\]{}|/]/g
/** One part of a stored name: letters and digits, with an apostrophe allowed inside ("D'Angelo"). */
const NAME_PART = new RegExp(`${LETTER_OR_DIGIT}+(?:${NAME_APOSTROPHES}${LETTER_OR_DIGIT}+)*`, 'gu')
const NAME_APOSTROPHE = new RegExp(NAME_APOSTROPHES, 'gu')
const NOT_A_PHONE_DIGIT = new RegExp(`[^${PHONE_DIGIT}]`, 'gu')
const PHONE_EXTENSION_AT_END = new RegExp(`${PHONE_EXTENSION}$`, 'u')

/** A pattern that matches `literal` in any letter case, with its other characters taken literally. */
function anyCase(literal: string): string {
  return Array.from(literal, (char) => {
    const lower = char.toLowerCase()
    const upper = char.toUpperCase()
    return lower === upper ? char.replace(SYNTAX_CHARACTER, String.raw`\$&`) : `[${lower}${upper}]`
  }).join('')
}

/** An ISO calendar date moved `days` back, or the text itself when it is no real date. */
function shiftIsoDate(text: string, days: number): string {
  // The caller's pattern has already matched this shape, so the three groups exist.
  const [year, month, day] = ISO_DATE.exec(text)!.slice(1).map(Number) as [number, number, number]
  const date = new Date(Date.UTC(year, month - 1, day))
  const real =
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  if (!real) return text
  return new Date(date.getTime() - days * MS_PER_DAY).toISOString().slice(0, ISO_DATE_LENGTH)
}

interface PatternRule {
  readonly rule: ScrubRule
  /** Source of the pattern, with no capturing group of its own. */
  readonly pattern: string
  /** What replaces a match; returning the match itself leaves it and counts nothing. */
  readonly replace: (match: string, shiftDays: number) => string
  /** A match the rule leaves as it is stays closed to the rules after it all the same. */
  readonly closesUnchanged?: boolean
}

/**
 * A line part-way through the rules: what is still open to them, with one
 * `CLOSED` mark where each replacement goes, and the replacements in order.
 */
interface Work {
  readonly text: string
  readonly closed: readonly string[]
}

/** Stands for one replacement in the working text. No rule matches it, and no input keeps one. */
const CLOSED = '\u0000'
const CLOSED_MARK = /\u0000/g
/** What a NUL in the stored text becomes, so that it can never pass for a mark. */
const REPLACEMENT_CHARACTER = '\ufffd'

/**
 * The form every text is compared in: composed (NFC), so a letter matches
 * whether it was stored as one character or as a base letter and a mark.
 */
function comparable(text: string): string {
  return text.normalize('NFC').replace(CLOSED_MARK, REPLACEMENT_CHARACTER)
}

function placeholder(rule: ScrubRule, pattern: string, text: string): PatternRule {
  return { rule, pattern, replace: () => text }
}

/**
 * The stored name as a pattern, or null when it has no usable part. Its parts
 * are what is left once punctuation is stripped ("Smith, Robin", "Anne-Marie",
 * "Robin (Rob) Quill"), each of two letters or more; any run of them, in any
 * order, becomes one placeholder.
 */
function namePattern(name: string | null): string | null {
  const parts = (comparable(name ?? '').match(NAME_PART) ?? [])
    .filter((part) => Array.from(part).length >= MIN_NAME_PART_LENGTH)
    .sort((a, b) => b.length - a.length)
    .map((part) => anyCase(part).replace(NAME_APOSTROPHE, NAME_APOSTROPHES))
  if (parts.length === 0) return null
  const part = `(?:${parts.join('|')})`
  return `${NOT_IN_NAME}${part}(?:${NAME_JOIN}${part})*${NOT_BEFORE_NAME}`
}

/**
 * The rules in the order they run: each takes one pass over what the rules
 * before it left open, so a placeholder is never scrubbed again and a date
 * already handled is never read as a phone number.
 */
function patternRules(identity: AccountIdentity): PatternRule[] {
  const streetWords = [...STREET_WORDS.map(anyCase), ...STREET_WORDS_CAPITALISED].join('|')
  const name = namePattern(identity.name)
  const username = comparable(identity.username ?? '').trim()
  const email = comparable(identity.email)
  const rules: PatternRule[] = [
    placeholder(
      'url',
      String.raw`(?<!${SCHEME_CHAR})${SCHEME_CHAR}+://(?:${URL_BODY})?|www\.${URL_BODY}|(?<!${DOMAIN_RUN_CHAR})${DOMAIN_RUN_CHAR}*${LETTER_OR_DIGIT}\.${TOP_LEVEL_NAME}${AFTER_DOMAIN}(?:${URL_BODY})?`,
      '[URL]',
    ),
    placeholder(
      'ownEmail',
      // Not when the host goes on: a longer address is another address.
      String.raw`(?<!${EMAIL_LOCAL_CHAR})${email.split('@').map(anyCase).join(AT_SIGN)}(?!\.?${EMAIL_LABEL_CHAR})`,
      '[OWN_EMAIL]',
    ),
    placeholder(
      'email',
      `(?<!${EMAIL_LOCAL_CHAR})${EMAIL_LOCAL_CHAR}+${AT_SIGN}${EMAIL_DOMAIN}`,
      '[EMAIL]',
    ),
    placeholder(
      'uuid',
      String.raw`(?<![0-9A-Za-z])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![0-9A-Za-z])`,
      '[UUID]',
    ),
    {
      rule: 'date',
      pattern: String.raw`(?<!\d)${ISO_DATE_SHAPE}`,
      replace: shiftIsoDate,
      // Digits in the shape of a date that are no real date are not a phone number either.
      closesUnchanged: true,
    },
    placeholder(
      'address',
      String.raw`(?<!${LETTER_OR_DIGIT})\d{1,6}[A-Za-z]?(?:${ADDRESS_NAME_WORD}){1,4}?[ \t]+(?:${streetWords})(?!${LETTER_OR_DIGIT})`,
      '[ADDRESS]',
    ),
    {
      rule: 'phone',
      // Every run of digits and separators is taken whole, wherever it starts (glued to a
      // word or not); the count of its digits, any extension aside, decides.
      pattern: `[+(]?${PHONE_DIGIT}(?:[${PHONE_DIGIT}${PHONE_SEPARATOR}]*${PHONE_DIGIT})?(?:${PHONE_EXTENSION})?`,
      replace: (match) => {
        const number = match.replace(PHONE_EXTENSION_AT_END, '')
        const digits = Array.from(number.replace(NOT_A_PHONE_DIGIT, '')).length
        return digits >= MIN_PHONE_DIGITS ? '[PHONE]' : match
      },
    },
    placeholder('profilePath', `/u/${HANDLE_NAME}`, '/u/[HANDLE]'),
    placeholder(
      'handle',
      String.raw`(?<![\p{L}\p{M}\p{N}_.${AT_SIGNS}])${AT_SIGN}${HANDLE_NAME}`,
      '[HANDLE]',
    ),
  ]
  if (username !== '') {
    rules.push(
      placeholder(
        'ownUsername',
        `${NOT_IN_USERNAME}${anyCase(username)}${NOT_BEFORE_USERNAME}`,
        '[OWN_USERNAME]',
      ),
    )
  }
  if (name !== null) rules.push(placeholder('ownName', name, '[OWN_NAME]'))
  return rules
}

/** The scrub of one account's text: its rules, and a running count per rule. */
export function createScrubber(identity: AccountIdentity): Scrubber {
  const counts = Object.fromEntries(SCRUB_RULES.map((rule) => [rule, 0])) as Record<
    ScrubRule,
    number
  >
  const rules = patternRules(identity).map((rule) => ({
    ...rule,
    expression: new RegExp(rule.pattern, 'u'),
  }))

  /**
   * One rule over the working text, in which every replacement made so far is
   * one `CLOSED` mark (its text waits in `closed`, in order). The search starts
   * again on what is left after every match, so a look-behind never sees text
   * a match has taken; no rule can match a mark, so the marks keep their order.
   */
  function applyRule(rule: (typeof rules)[number], work: Work, shiftDays: number): Work {
    const closed: string[] = []
    let carried = 0
    let text = ''
    function keepOpen(stretch: string): void {
      for (let at = stretch.indexOf(CLOSED); at !== -1; at = stretch.indexOf(CLOSED, at + 1)) {
        closed.push(work.closed[carried]!)
        carried += 1
      }
      text += stretch
    }
    let rest = work.text
    for (
      let match = rule.expression.exec(rest);
      match !== null;
      match = rule.expression.exec(rest)
    ) {
      const [found] = match
      const end = match.index + found.length
      const replaced = rule.replace(found, shiftDays)
      if (replaced === found && rule.closesUnchanged !== true) {
        keepOpen(rest.slice(0, end))
      } else {
        if (replaced !== found) counts[rule.rule] += 1
        keepOpen(rest.slice(0, match.index))
        closed.push(replaced)
        text += CLOSED
      }
      rest = rest.slice(end)
    }
    keepOpen(rest)
    return { text, closed }
  }

  function scrubFreeText(text: string, shiftDays: number): string {
    let work: Work = { text, closed: [] }
    for (const rule of rules) work = applyRule(rule, work, shiftDays)
    let restored = 0
    return work.text.replace(CLOSED_MARK, () => work.closed[restored++]!)
  }

  /**
   * The three lines the approval cards write keep their fixed wording: only
   * the free text in them (the title, the action, the summary, the reason) is scrubbed, and
   * the date moves with the rest of the conversation.
   */
  function scrubLine(line: string, shiftDays: number): string {
    const confirmed = CONFIRMED_LINE.exec(line)
    if (confirmed) {
      const [title, date, start, end, recurring] = confirmed.slice(1) as [
        string,
        string,
        string,
        string,
        string | undefined,
      ]
      counts.confirmedLine += 1
      const shifted = shiftIsoDate(date, shiftDays)
      if (shifted !== date) counts.date += 1
      return `${CONFIRMED_SIGNAL_PREFIX}${scrubFreeText(title, shiftDays)} — ${shifted} ${start}–${end}${recurring ?? ''}`
    }
    const confirm = CONFIRM_LINE.exec(line)
    if (confirm) {
      counts.confirmLine += 1
      // The pattern matched, so its one group (the action, possibly empty) exists.
      return `[CONFIRM] ${scrubFreeText(confirm[1]!, shiftDays)}`
    }
    const denied = DENY_LINE.exec(line)
    if (denied) {
      counts.denyLine += 1
      return `${DENY_SIGNAL}${denialTail(denied[1], shiftDays)}`
    }
    return scrubFreeText(line, shiftDays)
  }

  /**
   * What follows `[DENY]` on a deny line, scrubbed piece by piece: the summary and the reason
   * are free text, while the space and the `reason: ` word between them are the card's own.
   */
  function denialTail(tail: string | undefined, shiftDays: number): string {
    if (tail === undefined) return ''
    if (tail.startsWith(DENY_REASON)) {
      return ` ${DENY_REASON}${scrubFreeText(tail.slice(DENY_REASON.length), shiftDays)}`
    }
    const marker = tail.indexOf(DENY_REASON_MARKER)
    if (marker < 0) return ` ${scrubFreeText(tail, shiftDays)}`
    const summary = scrubFreeText(tail.slice(0, marker), shiftDays)
    const reason = scrubFreeText(tail.slice(marker + DENY_REASON_MARKER.length), shiftDays)
    return ` ${summary}${DENY_REASON_MARKER}${reason}`
  }

  return {
    counts,
    scrub: (text, shiftDays) =>
      comparable(text)
        .split('\n')
        .map((stored) => {
          // The carriage return of a Windows line end is kept, outside what a template is read from.
          const lineEnd = stored.endsWith(CARRIAGE_RETURN) ? CARRIAGE_RETURN : ''
          return scrubLine(stored.slice(0, stored.length - lineEnd.length), shiftDays) + lineEnd
        })
        .join('\n'),
  }
}

/** The two arguments, or null for `--help`. */
function parseArguments(argv: readonly string[]): { email: string; outArg: string } | null {
  if (argv.some((arg) => HELP_FLAGS.includes(arg))) return null
  if (argv.some((arg) => arg.includes(URL_SCHEME_MARK))) {
    throw new Refusal(
      `a connection string is never an argument; set ${DATABASE_URL_ENV} in the environment.`,
    )
  }
  const [email, outArg] = argv
  if (
    argv.length !== EXPECTED_ARGS ||
    email === undefined ||
    outArg === undefined ||
    argv.some((arg) => arg.startsWith(FLAG_PREFIX)) ||
    !email.includes(EMAIL_MARK)
  ) {
    throw new Refusal('expected exactly an account email and an output file; see --help.')
  }
  return { email, outArg }
}

/** Whether `target` is `base` or somewhere under it; both are real paths. */
function isUnder(base: string, target: string): boolean {
  const fromBase = path.relative(base, target)
  return !fromBase.startsWith(LEAVES_BASE) && !path.isAbsolute(fromBase)
}

/** Whether `directory`, or any directory above it, is the top of a git work tree. */
function inGitWorkTree(directory: string): boolean {
  const parent = path.dirname(directory)
  if (existsSync(path.join(directory, GIT_ENTRY))) return true
  return parent === directory ? false : inGitWorkTree(parent)
}

/** The file to create, or a refusal: no directory, inside a repository, or already there. */
function resolveTarget(outArg: string, cwd: string, repoRoot: string): string {
  const requested = path.resolve(cwd, outArg)
  const directory = path.dirname(requested)
  if (!existsSync(directory)) throw new Refusal('the output directory does not exist.')
  // Real paths on both sides, so a symlink into a working tree is still inside it.
  const realDirectory = realpathSync(directory)
  const target = path.join(realDirectory, path.basename(requested))
  if (isUnder(realpathSync(repoRoot), target) || inGitWorkTree(realDirectory)) {
    throw new Refusal(
      'the output path is inside a git repository (this one is public). Write the file outside every repository.',
    )
  }
  if (existsSync(target)) {
    throw new Refusal('the output file already exists; this script never overwrites.')
  }
  return target
}

interface Collected {
  readonly conversations: readonly ExportedConversation[]
  readonly messages: number
  readonly leftOut: number
  readonly walks: number
}

function isExportedRole(role: string): role is ExportedRole {
  return EXPORTED_ROLES.some((exported) => exported === role)
}

/**
 * Groups the rows by conversation and builds each exported shape field by field.
 * A walk-through (cybond-specs#5) is left out whole: it is stored as a
 * `check_in` chat but ran on a prompt and a tool of its own, which no case
 * built from an ordinary chat replays.
 */
function collect(rows: readonly MessageRow[], scrubber: Scrubber, deps: ExportDeps): Collected {
  const newKey = deps.randomKey ?? randomUUID
  const pickInt = deps.randomInt ?? randomInt
  const groups = new Map<string, MessageRow[]>()
  for (const row of rows) {
    const group = String(row.grp)
    groups.set(group, [...(groups.get(group) ?? []), row])
  }
  const conversations: ExportedConversation[] = []
  let messages = 0
  let leftOut = 0
  let walks = 0
  for (const group of groups.values()) {
    if (group.some(({ role }) => role === SESSION_LINK_ROLE)) {
      walks += 1
      continue
    }
    const kept = group.flatMap((row) => {
      // Text parts only: a tool call or result stored in an older row is left out.
      const text = extractText(row.content)
      return isExportedRole(row.role) && text !== '' ? [{ row, role: row.role, text }] : []
    })
    leftOut += group.length - kept.length
    const [first] = kept
    if (first === undefined) continue
    // Whole weeks, so a weekday named in the text still matches its date.
    const shiftDays = pickInt(MIN_SHIFT_WEEKS, MAX_SHIFT_WEEKS + 1) * DAYS_PER_WEEK
    messages += kept.length
    conversations.push({
      key: newKey(),
      type: first.row.type,
      model: first.row.model,
      messages: kept.map(({ row, role, text }) => ({
        role,
        createdAt: new Date(row.createdAt.getTime() - shiftDays * MS_PER_DAY).toISOString(),
        text: scrubber.scrub(text, shiftDays),
      })),
    })
  }
  return { conversations, messages, leftOut, walks }
}

async function run(deps: ExportDeps): Promise<number> {
  const args = parseArguments(deps.argv)
  if (args === null) {
    deps.out(USAGE)
    return EXIT_OK
  }
  const target = resolveTarget(args.outArg, deps.cwd, deps.repoRoot)
  const databaseUrl = deps.env[DATABASE_URL_ENV]
  if (!databaseUrl) throw new Refusal(`${DATABASE_URL_ENV} is not set in the environment.`)

  const query = deps.connect(databaseUrl)
  const [userRow] = await query(USER_SQL, [args.email])
  if (userRow === undefined) throw new Refusal('no account has that email.')
  const user = userRowSchema.parse(userRow)
  const rows = z.array(messageRowSchema).parse(await query(MESSAGES_SQL, [user.id]))

  const scrubber = createScrubber(user)
  const { conversations, messages, leftOut, walks } = collect(rows, scrubber, deps)
  const file = { manualPassRequired: true, manualPass: MANUAL_PASS_NOTE, conversations }
  writeFileSync(target, `${JSON.stringify(file, null, JSON_INDENT)}\n`, {
    flag: EXCLUSIVE_CREATE,
    mode: OWNER_ONLY_MODE,
  })

  deps.out('Export written to the output file.')
  deps.out(`Conversations: ${conversations.length}`)
  deps.out(`Walk-throughs left out: ${walks}`)
  deps.out(
    `Messages: ${messages} (${leftOut} left out: no text, or a role other than user or assistant)`,
  )
  deps.out('Replacements by rule:')
  for (const rule of SCRUB_RULES) deps.out(`  ${rule}: ${scrubber.counts[rule]}`)
  deps.out(
    'Manual pass required: the rules cannot find names of people or places. Read every kept turn before it enters a case set (docs/agents/cy-eval.md).',
  )
  return EXIT_OK
}

/** The name of a thrown error, and nothing else of it: a message can quote a row or the connection string. */
function errorName(error: unknown): string {
  return error instanceof Error && SAFE_ERROR_NAME.test(error.name)
    ? error.name
    : FALLBACK_ERROR_NAME
}

/** Runs one export and returns its exit code. It prints counts and fixed messages only. */
export async function exportChats(deps: ExportDeps): Promise<number> {
  try {
    return await run(deps)
  } catch (error) {
    deps.out(error instanceof Refusal ? `Refused: ${error.message}` : `Failed: ${errorName(error)}`)
    return EXIT_FAILED
  }
}

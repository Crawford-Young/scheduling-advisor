// @vitest-environment node
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EXIT_FAILED,
  EXIT_OK,
  SCRUB_RULES,
  createScrubber,
  exportChats,
  type AccountIdentity,
  type ExportDeps,
  type QueryFn,
} from '../../../../evals/cy/chat-export'
import { workDuring } from './regex-work'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
// Every value below is invented for this file; none belongs to a person or an account.
const DB_URL = 'postgresql://owner-role:pw-not-real@db.invalid/main'
const USER_ID = 'user-id-7c1d-not-real'
const EMAIL = 'Robin.Quill@example-mail.test'
const IDENTITY: AccountIdentity = { name: 'Robin Quill', username: 'robinq', email: EMAIL }
const EVENT_UUID = '123e4567-e89b-42d3-a456-426614174000'
const MS_PER_DAY = 86_400_000
const DAYS_PER_WEEK = 7
const FIXED_WEEKS = 3
const FIXED_SHIFT_DAYS = FIXED_WEEKS * DAYS_PER_WEEK
const MAX_WEEKS = 52

const NO_BREAK_SPACE = '\u00a0'
const NARROW_NO_BREAK_SPACE = '\u202f'
const NON_BREAKING_HYPHEN = '\u2011'
const FULL_WIDTH_AT = '\uff20'
const ARABIC_INDIC_ZERO = 0x0660
const FULL_WIDTH_ZERO = 0xff10

/** The ASCII digits of `ascii` written in the digit set that starts at `zero`. */
function digitsFrom(zero: number, ascii: string): string {
  return Array.from(ascii, (digit) => String.fromCodePoint(zero + Number(digit))).join('')
}

const FIRST_TEXT = [
  'Hi, I am Robin Quill (robinq). Mail robin.quill@example-mail.test or pat@elsewhere.test,',
  'call +1 (555) 010-9999. See https://example.test/u/robinq and /u/patfriend, ping @patfriend.',
  `Meet at 12 Baker Street on 2026-03-04. Event ${EVENT_UUID}.`,
].join('\n')

interface MessageRow {
  readonly grp: string
  readonly type: string
  readonly model: string
  readonly role: string
  readonly content: unknown
  readonly createdAt: string | Date
}

/** A stored row as a careless query might return it: the wanted columns plus ones that must never leave. */
function withLeakyColumns(row: MessageRow, index: number): Record<string, unknown> {
  return {
    ...row,
    id: `message-id-${index}-leak`,
    conversationId: `conversation-id-${row.grp}-leak`,
    user_id: USER_ID,
    title: 'Leaky title about Dana',
  }
}

const ROWS: readonly MessageRow[] = [
  {
    grp: '1',
    type: 'general',
    model: 'sonnet',
    role: 'user',
    content: FIRST_TEXT,
    createdAt: '2026-03-02T09:15:00.000Z',
  },
  {
    grp: '1',
    type: 'general',
    model: 'sonnet',
    role: 'assistant',
    content: [
      { type: 'text', text: 'Sure Robin, ' },
      {
        type: 'tool-call',
        toolName: 'proposeEvent',
        input: { title: 'Hidden dinner with Dana' },
        content: [{ type: 'text', text: 'nested hidden text' }],
      },
      { type: 'text', text: 'done.' },
    ],
    createdAt: '2026-03-02T09:15:04.000Z',
  },
  {
    grp: '1',
    type: 'general',
    model: 'sonnet',
    role: 'user',
    content: '[CONFIRMED] Dentist — 2026-03-04 09:00–10:00 (recurring)',
    createdAt: new Date('2026-03-02T09:16:00.000Z'),
  },
  {
    grp: '2',
    type: 'check_in',
    model: 'opus',
    role: 'user',
    content: '[DENY] reason: ask pat@elsewhere.test first',
    createdAt: '2026-04-10T18:00:00.000Z',
  },
  {
    grp: '2',
    type: 'check_in',
    model: 'opus',
    role: 'assistant',
    content: 'Noted.',
    createdAt: '2026-04-10T18:00:03.000Z',
  },
  {
    grp: '2',
    type: 'check_in',
    model: 'opus',
    role: 'tool',
    content: 'tool role text that is left out',
    createdAt: '2026-04-10T18:00:04.000Z',
  },
  {
    grp: '2',
    type: 'check_in',
    model: 'opus',
    role: 'assistant',
    content: [{ type: 'tool-result', output: 'only a tool part' }],
    createdAt: '2026-04-10T18:00:05.000Z',
  },
  {
    grp: '3',
    type: 'general',
    model: 'sonnet',
    role: 'assistant',
    content: { unexpected: 'an object is neither text nor parts' },
    createdAt: '2026-04-11T08:00:00.000Z',
  },
]

/** Strings that must appear in nothing the script prints, and (the personal ones) in nothing it writes. */
const PRINT_FORBIDDEN = [
  DB_URL,
  'pw-not-real',
  'db.invalid',
  USER_ID,
  'example-mail.test',
  'elsewhere.test',
  'Robin',
  'Quill',
  'robinq',
  'patfriend',
  'Baker',
  'Dentist',
  'Dana',
  '010-9999',
  EVENT_UUID,
  'Noted.',
  'leak',
]

interface QueryCall {
  readonly text: string
  readonly params: readonly unknown[]
}

interface Harness {
  readonly deps: ExportDeps
  readonly lines: string[]
  readonly calls: QueryCall[]
  readonly urls: string[]
  readonly outDir: string
  readonly outFile: string
}

interface HarnessOptions {
  readonly argv?: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly rows?: readonly unknown[]
  readonly users?: readonly unknown[]
  readonly query?: QueryFn
  readonly repoRoot?: string
  readonly cwd?: string
  readonly randomKey?: () => string
  readonly randomInt?: (min: number, max: number) => number
}

function tempDir(prefix = 'cy-export-'): string {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function harness(options: HarnessOptions = {}): Harness {
  const outDir = tempDir()
  const outFile = path.join(outDir, 'export.json')
  const lines: string[] = []
  const calls: QueryCall[] = []
  const urls: string[] = []
  const users = options.users ?? [
    { id: USER_ID, name: IDENTITY.name, username: IDENTITY.username, email: EMAIL, bio: 'leak' },
  ]
  const rows = options.rows ?? ROWS.map(withLeakyColumns)
  const query: QueryFn =
    options.query ??
    (async (text, params) => {
      calls.push({ text, params })
      if (/from users/i.test(text)) return params[0] === EMAIL ? users : []
      return rows
    })
  return {
    lines,
    calls,
    urls,
    outDir,
    outFile,
    deps: {
      argv: options.argv ?? [EMAIL, outFile],
      env: options.env ?? { DATABASE_URL: DB_URL },
      out: (line) => lines.push(line),
      connect: (url) => {
        urls.push(url)
        return query
      },
      repoRoot: options.repoRoot ?? REPO_ROOT,
      cwd: options.cwd ?? outDir,
      randomKey: options.randomKey,
      randomInt: options.randomInt,
    },
  }
}

interface ExportedMessage {
  readonly role: string
  readonly createdAt: string
  readonly text: string
}

interface ExportedConversation {
  readonly key: string
  readonly type: string
  readonly model: string
  readonly messages: readonly ExportedMessage[]
}

interface ExportedFile {
  readonly manualPassRequired: boolean
  readonly conversations: readonly ExportedConversation[]
}

function readExport(file: string): ExportedFile {
  return JSON.parse(readFileSync(file, 'utf8')) as ExportedFile
}

function scrubWith(identity: AccountIdentity, text: string, shiftDays = FIXED_SHIFT_DAYS): string {
  return createScrubber(identity).scrub(text, shiftDays)
}

function scrub(text: string): string {
  return scrubWith(IDENTITY, text)
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('scrub rules', () => {
  it('replaces an email address with a placeholder', () => {
    expect(scrub('write to a.b+c@mail.example.org now')).toBe('write to [EMAIL] now')
    expect(scrub('pat@elsewhere.test.')).toBe('[EMAIL].')
  })

  it("replaces the account's own email in any letter case with its own placeholder", () => {
    expect(scrub('from ROBIN.QUILL@EXAMPLE-MAIL.TEST today')).toBe('from [OWN_EMAIL] today')
    expect(scrub('from robin.quill@example-mail.test')).toBe('from [OWN_EMAIL]')
    // A longer address that only ends in the account's is another address.
    expect(scrub('x.robin.quill@example-mail.test')).toBe('[EMAIL]')
  })

  it('replaces an address with letters outside ASCII, whole', () => {
    expect(scrub('write to jörg.müller@example.com now')).toBe('write to [EMAIL] now')
    expect(scrub('write to pat@münchen.de please')).toBe('write to [EMAIL] please')
    // The same letters stored decomposed (a base letter and a combining mark).
    expect(scrub('write to jörg.müller@münchen.de'.normalize('NFD'))).toBe('write to [EMAIL]')
  })

  it('replaces an address whose host has no dot, and one written with a full-width at sign', () => {
    expect(scrub('ping pat@localhost')).toBe('ping [EMAIL]')
    expect(scrub(`pat${FULL_WIDTH_AT}example.com.`)).toBe('[EMAIL].')
    expect(scrub(`mail ROBIN.QUILL${FULL_WIDTH_AT}example-mail.test`)).toBe('mail [OWN_EMAIL]')
  })

  it("reads a longer host that starts like the account's as another address", () => {
    expect(scrub('robin.quill@example-mail.test.au')).toBe('[EMAIL]')
    expect(scrub('robin.quill@example-mail.test. Then')).toBe('[OWN_EMAIL]. Then')
  })

  it.each([
    '+1 (555) 010-9999',
    '(555) 010-9999',
    '555-010-9999',
    '0412 345 678',
    '555.010.9999',
    '5550109999',
    // Longer than any phone number: a long run of digits is still not left in.
    '4000 1111 2222 3333',
    '123456789012345678901234567890',
  ])('replaces the phone number %s', (phone) => {
    expect(scrub(`call ${phone} after lunch`)).toBe('call [PHONE] after lunch')
  })

  it('replaces a phone number beside a date and still moves the date', () => {
    expect(scrub('2026-03-04 555-010-9999')).toBe('2026-02-11 [PHONE]')
    expect(scrub('555-0100 2026-03-04')).toBe('[PHONE] 2026-02-11')
    expect(scrub('tel-5550109999 on (2026-03-04)')).toBe('tel-[PHONE] on (2026-02-11)')
  })

  it.each([
    ['no-break spaces', `+33${NO_BREAK_SPACE}1${NO_BREAK_SPACE}23${NO_BREAK_SPACE}45 67 89`],
    ['narrow no-break spaces', `06${NARROW_NO_BREAK_SPACE}12${NARROW_NO_BREAK_SPACE}34 56 78`],
    ['non-breaking hyphens', `555${NON_BREAKING_HYPHEN}123${NON_BREAKING_HYPHEN}4567`],
    ['en dashes', '555–123–4567'],
    ['underscores', '555_123_4567'],
    ['a slash', '020/7946 0958'],
    ['Arabic-Indic digits', digitsFrom(ARABIC_INDIC_ZERO, '0551234567')],
    ['full-width digits', digitsFrom(FULL_WIDTH_ZERO, '0551234567')],
  ])('replaces a phone number written with %s, whole', (_label, phone) => {
    expect(scrub(`call ${phone} today`)).toBe('call [PHONE] today')
  })

  it('replaces a phone number glued to letters or to a full stop', () => {
    expect(scrub('tel5551234567')).toBe('tel[PHONE]')
    expect(scrub('5551234567ext')).toBe('[PHONE]ext')
    expect(scrub('No.5551234567 is mine')).toBe('No.[PHONE] is mine')
  })

  it('takes an extension together with its number', () => {
    expect(scrub('call 5551234567x12 or 555-010-9999 ext. 204 now')).toBe(
      'call [PHONE] or [PHONE] now',
    )
    expect(scrub('call 5551234567 X 9')).toBe('call [PHONE]')
    // A short count before the "x" is no number, and the long one after it still is.
    expect(scrub('do 5 x 5551234567')).toBe('do 5 x [PHONE]')
  })

  it.each([
    '09:00–10:00',
    '3 sets of 10',
    'in 2026',
    'room 12-34',
    'at 10:30 or 11:30',
    'rows 12 - 34 - 5',
    '3x10 then 4 x 12',
    'on 4/3/2026',
    'gate A12, seat 34_5',
  ])('leaves "%s", which is not a phone number, alone', (text) => {
    expect(scrub(text)).toBe(text)
  })

  it('replaces a URL and keeps the punctuation after it', () => {
    expect(scrub('see https://a.example/x?y=1. Then')).toBe('see [URL]. Then')
    expect(scrub('(http://a.example/x)')).toBe('([URL])')
    expect(scrub('at www.a.example/page now')).toBe('at [URL] now')
    expect(scrub('at a.example/page/two now')).toBe('at [URL] now')
  })

  it('replaces a link of any scheme', () => {
    expect(scrub('get ftp://files.example.com/home/pat and slack://user/U123 now')).toBe(
      'get [URL] and [URL] now',
    )
    expect(scrub('open file:///home/pat/x.')).toBe('open [URL].')
    expect(scrub('(obsidian://vault/Pat%20notes)')).toBe('([URL])')
  })

  it('replaces a bare domain followed by a port or a query', () => {
    expect(scrub('see example.com:8080/robin and example.com?u=robinq')).toBe('see [URL] and [URL]')
    expect(scrub('see mail.example.co.uk:443 and example.com#top')).toBe('see [URL] and [URL]')
    expect(scrub('see münchen.example/straße')).toBe('see [URL]')
  })

  it('leaves a sentence that only looks like a domain before a colon or a question mark', () => {
    const text = 'Ready.Why? See the note.Then: 3 things, ratio 4:3, and e.g.: this'
    expect(scrub(text)).toBe(text)
  })

  it('replaces a street address', () => {
    expect(scrub('Meet at 12 Baker Street tomorrow')).toBe('Meet at [ADDRESS] tomorrow')
    expect(scrub('it is 4b elm rd, upstairs')).toBe('it is [ADDRESS], upstairs')
    expect(scrub('221B Baker St.')).toBe('[ADDRESS].')
    expect(scrub('3 sets at 7 Old Mill Lane')).toBe('3 sets at [ADDRESS]')
    expect(scrub('to 7 Sunset Drive please')).toBe('to [ADDRESS] please')
  })

  it('leaves an everyday phrase that only ends in a street word in lower case alone', () => {
    expect(scrub('a 30 minute drive')).toBe('a 30 minute drive')
    expect(scrub('5 steps that way')).toBe('5 steps that way')
  })

  it('replaces a UUID in either letter case', () => {
    expect(scrub(`event ${EVENT_UUID} moved`)).toBe('event [UUID] moved')
    expect(scrub(EVENT_UUID.toUpperCase())).toBe('[UUID]')
  })

  it('replaces an @handle and the name in a /u/ path', () => {
    expect(scrub('ping @pat_friend and @sam.lee.')).toBe('ping [HANDLE] and [HANDLE].')
    expect(scrub('open /u/pat.friend now')).toBe('open /u/[HANDLE] now')
    expect(scrub('open cybond.invalid/u/patfriend')).toBe('open [URL]')
    expect(scrub('at /u/robinq')).toBe('at /u/[HANDLE]')
  })

  it("replaces the account's own name, whole and in parts, in any letter case", () => {
    expect(scrub('I am Robin Quill.')).toBe('I am [OWN_NAME].')
    expect(scrub('ROBIN  QUILL here')).toBe('[OWN_NAME] here')
    expect(scrub('thanks robin!')).toBe('thanks [OWN_NAME]!')
    expect(scrub("Quill's plan")).toBe("[OWN_NAME]'s plan")
  })

  it("leaves a longer word that contains the account's name alone", () => {
    const text = 'Robinson, robins, Quillon, trobin and tranquill stay'
    expect(scrub(text)).toBe(text)
  })

  it("replaces the account's own username as a whole word only", () => {
    expect(scrub('I go by RobinQ here')).toBe('I go by [OWN_USERNAME] here')
    expect(scrub('robinqq and xrobinq stay')).toBe('robinqq and xrobinq stay')
  })

  it('strips the punctuation from the parts of a name and skips a one-letter part', () => {
    const identity: AccountIdentity = { name: 'R (Bo) Élan+', username: null, email: EMAIL }
    expect(scrubWith(identity, 'call (bo) or ÉLAN+ or R (Bo) Élan+ now')).toBe(
      'call ([OWN_NAME]) or [OWN_NAME]+ or R ([OWN_NAME]) [OWN_NAME]+ now',
    )
    expect(scrubWith(identity, 'R is a letter; elan and Bob are other words')).toBe(
      'R is a letter; elan and Bob are other words',
    )
  })

  it('finds the name whether its letters are stored composed or decomposed', () => {
    const text = `hi ${'José'.normalize('NFD')} and ${'JOSÉ'.normalize('NFC')}`
    for (const form of ['NFC', 'NFD'] as const) {
      const named: AccountIdentity = {
        name: 'José Quill'.normalize(form),
        username: null,
        email: 'José@example-mail.test'.normalize(form),
      }
      expect(scrubWith(named, text)).toBe('hi [OWN_NAME] and [OWN_NAME]')
      expect(scrubWith(named, 'mail josé@example-mail.test'.normalize('NFD'))).toBe(
        'mail [OWN_EMAIL]',
      )
      const handled: AccountIdentity = { ...named, name: null, username: 'josé'.normalize(form) }
      expect(scrubWith(handled, text)).toBe('hi [OWN_USERNAME] and [OWN_USERNAME]')
    }
  })

  it('scrubs a name stored surname first, in either order', () => {
    const identity: AccountIdentity = { name: 'Smith, Robin', username: null, email: EMAIL }
    expect(scrubWith(identity, 'Hi Smith and Robin, or Robin Smith, or Smith, Robin.')).toBe(
      'Hi [OWN_NAME] and [OWN_NAME], or [OWN_NAME], or [OWN_NAME].',
    )
  })

  it('scrubs each part of a hyphenated name', () => {
    const identity: AccountIdentity = { name: 'Anne-Marie Quill', username: null, email: EMAIL }
    expect(scrubWith(identity, 'Hi Anne and Marie and Anne-Marie, also ANNE MARIE QUILL')).toBe(
      'Hi [OWN_NAME] and [OWN_NAME] and [OWN_NAME], also [OWN_NAME]',
    )
    expect(scrubWith(identity, 'Annemarie and Mariette stay')).toBe('Annemarie and Mariette stay')
  })

  it('scrubs a nickname only when the stored name holds it, and an apostrophe either way', () => {
    const withNickname: AccountIdentity = {
      name: 'Robin (Rob) Quill',
      username: null,
      email: EMAIL,
    }
    expect(scrubWith(withNickname, 'Hi Rob')).toBe('Hi [OWN_NAME]')
    expect(scrub('Hi Rob')).toBe('Hi Rob')
    const apostrophe: AccountIdentity = { name: "D'Angelo Quill", username: null, email: EMAIL }
    expect(scrubWith(apostrophe, "hi d’angelo and D'ANGELO")).toBe('hi [OWN_NAME] and [OWN_NAME]')
  })

  it('replaces the name and the username glued to digits, an underscore or a full stop', () => {
    expect(scrub('Robin2, robin_quill and robin.quill')).toBe(
      '[OWN_NAME]2, [OWN_NAME] and [OWN_NAME]',
    )
    expect(scrub('robinq_2024 and robinq.dev')).toBe('[OWN_USERNAME]_2024 and [OWN_USERNAME].dev')
    expect(scrub('Thanks Robin. Quill pens')).toBe('Thanks [OWN_NAME]. [OWN_NAME] pens')
  })

  it('works for an account with no name and no username', () => {
    const identity: AccountIdentity = { name: null, username: null, email: EMAIL }
    expect(scrubWith(identity, 'Robin Quill wrote to pat@elsewhere.test')).toBe(
      'Robin Quill wrote to [EMAIL]',
    )
    expect(scrubWith({ ...identity, name: '   ' }, 'Robin Quill')).toBe('Robin Quill')
  })

  it('moves an ISO date back by the shift and keeps its weekday', () => {
    expect(scrub('on 2026-03-04 at noon')).toBe('on 2026-02-11 at noon')
    expect(scrub('2026-03-04T10:00:00.000Z')).toBe('2026-02-11T10:00:00.000Z')
    expect(scrub('(2026-01-05) to 2026-01-06')).toBe('(2025-12-15) to 2025-12-16')
    const before = new Date('2026-03-04T00:00:00Z').getUTCDay()
    const after = new Date(`${scrub('2026-03-04')}T00:00:00Z`).getUTCDay()
    expect(after).toBe(before)
  })

  it('leaves digits that are not a calendar date alone', () => {
    expect(scrub('code 2026-13-45')).toBe('code 2026-13-45')
    expect(scrub('code 2026-02-30')).toBe('code 2026-02-30')
    expect(scrub('code 0050-01-01')).toBe('code 0050-01-01')
  })

  it('keeps a [CONFIRMED] line as its template: title scrubbed, date moved, times kept', () => {
    expect(scrub('[CONFIRMED] Call pat@elsewhere.test — 2026-03-04 09:00–10:00 (recurring)')).toBe(
      '[CONFIRMED] Call [EMAIL] — 2026-02-11 09:00–10:00 (recurring)',
    )
    expect(scrub('[CONFIRMED] Run — club — 2026-03-04 18:30–19:15')).toBe(
      '[CONFIRMED] Run — club — 2026-02-11 18:30–19:15',
    )
    // Digits in the date slot that are no calendar date stay as they are.
    const scrubber = createScrubber(IDENTITY)
    const odd = '[CONFIRMED] Run — 2026-13-45 18:30–19:15'
    expect(scrubber.scrub(odd, FIXED_SHIFT_DAYS)).toBe(odd)
    expect(scrubber.counts).toMatchObject({ confirmedLine: 1, date: 0 })
  })

  it('keeps a [DENY] line as its template and scrubs the reason', () => {
    expect(scrub('[DENY]')).toBe('[DENY]')
    expect(scrub('[DENY] reason: ask Robin on 2026-03-04')).toBe(
      '[DENY] reason: ask [OWN_NAME] on 2026-02-11',
    )
  })

  it('keeps a named [DENY] line as its template: summary and reason scrubbed, dates moved', () => {
    const scrubber = createScrubber(IDENTITY)
    expect(
      scrubber.scrub('[DENY] Call pat@elsewhere.test — 2026-03-04 09:00–10:00', FIXED_SHIFT_DAYS),
    ).toBe('[DENY] Call [EMAIL] — 2026-02-11 09:00–10:00')
    expect(
      scrubber.scrub(
        '[DENY] Log 79.4 kg for Body weight on 2026-03-04 reason: ask Robin at @patfriend',
        FIXED_SHIFT_DAYS,
      ),
    ).toBe('[DENY] Log 79.4 kg for Body weight on 2026-02-11 reason: ask [OWN_NAME] at [HANDLE]')
    expect(scrubber.scrub('[DENY] Delete the run · 2026-03-04 · 07:00', FIXED_SHIFT_DAYS)).toBe(
      '[DENY] Delete the run · 2026-02-11 · 07:00',
    )
    expect(scrubber.counts).toMatchObject({ denyLine: 3, email: 1, ownName: 1, handle: 1, date: 3 })
  })

  it('reads the older reasoned [DENY] line as before, and splits a named one at its first reason', () => {
    const scrubber = createScrubber(IDENTITY)
    expect(scrubber.scrub('[DENY] reason: ', FIXED_SHIFT_DAYS)).toBe('[DENY] reason: ')
    expect(scrubber.scrub('[DENY] Run reason: Robin reason: @patfriend', FIXED_SHIFT_DAYS)).toBe(
      '[DENY] Run reason: [OWN_NAME] reason: [HANDLE]',
    )
    expect(scrubber.counts).toMatchObject({ denyLine: 2, ownName: 1, handle: 1 })
  })

  it('keeps a [CONFIRM] line as its template and scrubs the action', () => {
    const scrubber = createScrubber(IDENTITY)
    expect(
      scrubber.scrub(
        '[CONFIRM] Delete the call with pat@elsewhere.test on 2026-03-04',
        FIXED_SHIFT_DAYS,
      ),
    ).toBe('[CONFIRM] Delete the call with [EMAIL] on 2026-02-11')
    expect(scrubber.scrub('[CONFIRM] ', FIXED_SHIFT_DAYS)).toBe('[CONFIRM] ')
    expect(scrubber.counts).toMatchObject({ confirmLine: 2, confirmedLine: 0, email: 1, date: 1 })
  })

  it('never reads the fixed word of a template line as the account name or username', () => {
    const scrubber = createScrubber({ name: 'Deny Confirmed', username: 'confirm', email: EMAIL })
    expect(scrubber.scrub('[CONFIRM] confirm with Deny', FIXED_SHIFT_DAYS)).toBe(
      '[CONFIRM] [OWN_USERNAME] with [OWN_NAME]',
    )
    expect(scrubber.scrub('[DENY] reason: confirmed', FIXED_SHIFT_DAYS)).toBe(
      '[DENY] reason: [OWN_NAME]',
    )
    const reasoned = createScrubber({ name: 'Deny Reason', username: null, email: EMAIL })
    expect(reasoned.scrub('[DENY] Ask deny reason: Reason', FIXED_SHIFT_DAYS)).toBe(
      '[DENY] Ask [OWN_NAME] reason: [OWN_NAME]',
    )
    expect(reasoned.scrub('[DENY] reason: deny', FIXED_SHIFT_DAYS)).toBe(
      '[DENY] reason: [OWN_NAME]',
    )
    expect(scrubber.scrub('[CONFIRMED] Confirm — 2026-03-04 09:00–10:00', FIXED_SHIFT_DAYS)).toBe(
      '[CONFIRMED] [OWN_USERNAME] — 2026-02-11 09:00–10:00',
    )
  })

  it('scrubs a line that only starts like a template with the ordinary rules', () => {
    expect(scrub('[CONFIRMED] see @patfriend')).toBe('[CONFIRMED] see [HANDLE]')
    expect(scrub('[DENY]: because of @patfriend')).toBe('[DENY]: because of [HANDLE]')
    expect(scrub('[DENY]because of @patfriend')).toBe('[DENY]because of [HANDLE]')
    const scrubber = createScrubber(IDENTITY)
    expect(scrubber.scrub('[DENY] ', FIXED_SHIFT_DAYS)).toBe('[DENY] ')
    expect(scrubber.counts).toMatchObject({ denyLine: 0 })
    expect(scrub('[CONFIRM]: see @patfriend')).toBe('[CONFIRM]: see [HANDLE]')
  })

  it('reads a template line stored with a Windows line end as the template it is', () => {
    const scrubber = createScrubber(IDENTITY)
    expect(scrubber.scrub('[DENY] reason: ask pat@elsewhere.test\r', FIXED_SHIFT_DAYS)).toBe(
      '[DENY] reason: ask [EMAIL]\r',
    )
    expect(scrubber.scrub('[DENY]\r\n[CONFIRM] Move the run\r\nthanks\r\n', FIXED_SHIFT_DAYS)).toBe(
      '[DENY]\r\n[CONFIRM] Move the run\r\nthanks\r\n',
    )
    expect(scrubber.scrub('[CONFIRMED] Run — 2026-03-04 18:30–19:15\r', FIXED_SHIFT_DAYS)).toBe(
      '[CONFIRMED] Run — 2026-02-11 18:30–19:15\r',
    )
    expect(scrubber.scrub('[DENY] Run on 2026-03-04 reason: late\r', FIXED_SHIFT_DAYS)).toBe(
      '[DENY] Run on 2026-02-11 reason: late\r',
    )
    expect(scrubber.counts).toMatchObject({
      denyLine: 3,
      confirmLine: 1,
      confirmedLine: 1,
      email: 1,
      date: 2,
    })
    // The fixed word stays out of the rules there too: it is not the account's name.
    const named = createScrubber({ name: 'Deny Confirmed', username: 'confirm', email: EMAIL })
    expect(named.scrub('[DENY]\r\n[CONFIRM] call Deny\r', FIXED_SHIFT_DAYS)).toBe(
      '[DENY]\r\n[CONFIRM] call [OWN_NAME]\r',
    )
  })

  it('keeps a carriage return that does not end the line inside ordinary text', () => {
    const scrubber = createScrubber(IDENTITY)
    expect(scrubber.scrub('[DENY] reason: ask\r@patfriend', FIXED_SHIFT_DAYS)).toBe(
      '[DENY] reason: ask\r[HANDLE]',
    )
    expect(scrubber.scrub('see @patfriend\r', FIXED_SHIFT_DAYS)).toBe('see [HANDLE]\r')
    expect(scrubber.counts).toMatchObject({ denyLine: 0, handle: 2 })
  })

  it('scrubs every line of a message', () => {
    expect(scrub('first @one\n[DENY] reason: @two\nthird 2026-03-04')).toBe(
      'first [HANDLE]\n[DENY] reason: [HANDLE]\nthird 2026-02-11',
    )
  })

  it('puts every replacement back in its own place, whatever order the rules found them in', () => {
    expect(
      scrub('@late 2026-03-04 pat@elsewhere.test 555-010-9999 Robin https://a.example/x'),
    ).toBe('[HANDLE] 2026-02-11 [EMAIL] [PHONE] [OWN_NAME] [URL]')
    // A NUL in the stored text is no placeholder slot: it leaves as U+FFFD.
    expect(scrub('a\u0000b pat@elsewhere.test \u0000')).toBe('a\ufffdb [EMAIL] \ufffd')
  })

  it('counts the replacements of each rule', () => {
    const scrubber = createScrubber(IDENTITY)
    scrubber.scrub(FIRST_TEXT, FIXED_SHIFT_DAYS)
    scrubber.scrub('[CONFIRMED] Dentist — 2026-03-04 09:00–10:00', FIXED_SHIFT_DAYS)
    scrubber.scrub('[DENY] reason: no', FIXED_SHIFT_DAYS)
    scrubber.scrub('[CONFIRM] Move the run', FIXED_SHIFT_DAYS)
    expect(scrubber.counts).toEqual({
      url: 1,
      ownEmail: 1,
      email: 1,
      uuid: 1,
      address: 1,
      phone: 1,
      profilePath: 1,
      handle: 1,
      ownUsername: 1,
      ownName: 1,
      date: 2,
      confirmedLine: 1,
      confirmLine: 1,
      denyLine: 1,
    })
    expect(Object.keys(scrubber.counts)).toEqual([...SCRUB_RULES])
  })
})

describe('scrub work', () => {
  /**
   * Hostile lines: one unbroken token each, built to make a pattern that is
   * tried from every position (or that backtracks inside a run) rescan it.
   */
  const HOSTILE: readonly [string, (length: number) => string][] = [
    ['one run of letters', (length) => repeated('a', length)],
    ['a dotted chain', (length) => repeated('a.', length)],
    ['hex groups joined by dashes', (length) => repeated('abcdef01-', length)],
    ['digits and spaces, then a letter', (length) => `${repeated('1 ', length)}a`],
    ['one run of digits, then a letter', (length) => `${repeated('1', length)}a`],
    ['digits and brackets', (length) => repeated('1(', length)],
    ['a number, then words', (length) => `1 ${repeated('ab ', length)}`],
    ['numbers between words', (length) => repeated('12 ab cd ef gh ', length)],
    ['at signs', (length) => repeated('@', length)],
    ['letters and at signs', (length) => repeated('a@', length)],
    ['dashes', (length) => repeated('-', length)],
    ['www prefixes', (length) => repeated('www.', length)],
    ['scheme marks', (length) => repeated('a://', length)],
    ['dotted names before colons', (length) => repeated('ab.cd:', length)],
    ['dotted names before slashes', (length) => repeated('a.b/', length)],
    ['profile paths', (length) => repeated('/u/-', length)],
    ['one long handle', (length) => `@${repeated('a', length)}`],
    ['one long profile path', (length) => `/u/${repeated('a', length)}`],
    ['short handles', (length) => repeated('@a ', length)],
    ['short profile paths', (length) => repeated('/u/a ', length)],
    ['the account name glued to itself', (length) => repeated('robin', length)],
    ['name parts and spaces', (length) => repeated('robin  ', length)],
    ['name parts and joiners', (length) => repeated('robin-quill,', length)],
    ['words of marks', (length) => repeated('é.-_', length)],
    ['words and spaces', (length) => repeated('ab ', length)],
    // A token, then a long run of what may follow it but cannot end it.
    ['a digit, then separators', (length) => `1${repeated(' (-', length)}x`],
    ['a scheme, then punctuation', (length) => `a://${repeated('.,', length)}`],
    ['www, then punctuation', (length) => `www.${repeated('.,', length)}`],
    ['a handle, then dots and dashes', (length) => `@a${repeated('.-', length)}`],
    ['the account name, then spaces', (length) => `robin${repeated(' ', length)}x`],
    ['short words and numbers, as an address chain', (length) => repeated('ab.1 ', length)],
    ['card lines', (length) => `[CONFIRMED] ${repeated(' — 2026-01-01 09:00–10:00 x', length)}`],
    ['deny lines full of reasons', (length) => `[DENY] ${repeated('a reason: ', length)}`],
    [
      'a deny line that ends in a line separator',
      (length) => `[DENY] ${repeated(' reason: a', length)}\u2028`,
    ],
  ]
  /** The shorter line; the longer one is `GROWTH` times as long. */
  const SHORT_LENGTH = 1_024
  const GROWTH = 4
  /**
   * Linear work grows `GROWTH` times with the line, plus what a constant start
   * or end of the line adds; a pattern that rescans the line from every
   * position grows about `GROWTH` squared times.
   */
  const MAX_WORK_GROWTH = GROWTH + 1
  /** Far more steps per character than any linear rule takes: past it, the scrub is not linear. */
  const BUDGET_PER_CHARACTER = 2_000
  /** A megabyte line per case, scrubbed for real, for what the step count does not see. */
  const SMOKE_LENGTH = 1_048_576
  /** About sixty times what the smoke takes on an idle machine. */
  const SMOKE_TIMEOUT_MS = 120_000

  function repeated(unit: string, length: number): string {
    return unit.repeat(Math.ceil(length / unit.length))
  }

  /** The backtracking steps of every regular expression one scrub of `line` runs. */
  function scrubSteps(line: string): number {
    const scrubber = createScrubber(IDENTITY)
    return workDuring(
      () => scrubber.scrub(line, FIXED_SHIFT_DAYS),
      line.length * BUDGET_PER_CHARACTER,
    ).steps
  }

  it.each(HOSTILE)('scrubs a hostile line of %s in work linear in its length', (_label, line) => {
    const short = scrubSteps(line(SHORT_LENGTH))
    const long = scrubSteps(line(SHORT_LENGTH * GROWTH))

    expect(long).toBeLessThanOrEqual(short * MAX_WORK_GROWTH)
  })

  it(
    'scrubs a megabyte-long line of every hostile kind',
    () => {
      for (const [, line] of HOSTILE) {
        expect(
          createScrubber(IDENTITY).scrub(line(SMOKE_LENGTH), FIXED_SHIFT_DAYS).length,
        ).toBeGreaterThan(0)
      }
    },
    SMOKE_TIMEOUT_MS,
  )
})

describe('exportChats', () => {
  it('writes the scrubbed conversations under fresh keys, with the manual-pass flag on top', async () => {
    const keys = ['key-one', 'key-two']
    const h = harness({ randomKey: () => keys.shift()!, randomInt: () => FIXED_WEEKS })
    expect(await exportChats(h.deps)).toBe(EXIT_OK)

    const raw = readFileSync(h.outFile, 'utf8')
    const file = readExport(h.outFile)
    expect(Object.keys(file)[0]).toBe('manualPassRequired')
    expect(file.manualPassRequired).toBe(true)
    expect(file.conversations).toEqual([
      {
        key: 'key-one',
        type: 'general',
        model: 'sonnet',
        messages: [
          {
            role: 'user',
            createdAt: '2026-02-09T09:15:00.000Z',
            text: [
              'Hi, I am [OWN_NAME] ([OWN_USERNAME]). Mail [OWN_EMAIL] or [EMAIL],',
              'call [PHONE]. See [URL] and /u/[HANDLE], ping [HANDLE].',
              'Meet at [ADDRESS] on 2026-02-11. Event [UUID].',
            ].join('\n'),
          },
          {
            role: 'assistant',
            createdAt: '2026-02-09T09:15:04.000Z',
            text: 'Sure [OWN_NAME], done.',
          },
          {
            role: 'user',
            createdAt: '2026-02-09T09:16:00.000Z',
            text: '[CONFIRMED] Dentist — 2026-02-11 09:00–10:00 (recurring)',
          },
        ],
      },
      {
        key: 'key-two',
        type: 'check_in',
        model: 'opus',
        messages: [
          {
            role: 'user',
            createdAt: '2026-03-20T18:00:00.000Z',
            text: '[DENY] reason: ask [EMAIL] first',
          },
          { role: 'assistant', createdAt: '2026-03-20T18:00:03.000Z', text: 'Noted.' },
        ],
      },
    ])
    // Nothing that identifies the account, a row or a dropped part reaches the file.
    for (const secret of [USER_ID, 'leak', 'Leaky', 'Dana', 'hidden', 'tool', 'unexpected']) {
      expect(raw).not.toContain(secret)
    }
    expect(raw.toLowerCase()).not.toContain('robin')
    expect(raw.toLowerCase()).not.toContain('example-mail')
    expect(raw).not.toContain('patfriend')
  })

  // cybond-specs#5: a walk-through is a `check_in` chat too, but it ran on
  // another prompt and one tool, so it is no case for the check-in chats.
  it('leaves out a walk-through whole, and says how many', async () => {
    const walk = { grp: '1', type: 'check_in', model: 'sonnet' }
    const other = { ...walk, grp: '2' }
    const checkIn = { ...walk, grp: '3' }
    const h = harness({
      randomInt: () => FIXED_WEEKS,
      rows: [
        { ...walk, role: 'session', content: EVENT_UUID, createdAt: '2026-03-02T09:15:00.000Z' },
        { ...walk, role: 'user', content: 'Walk me', createdAt: '2026-03-02T09:16:00.000Z' },
        { ...walk, role: 'assistant', content: 'First up', createdAt: '2026-03-02T09:16:04.000Z' },
        { ...other, role: 'session', content: EVENT_UUID, createdAt: '2026-03-02T10:00:00.000Z' },
        { ...checkIn, role: 'user', content: 'Good day', createdAt: '2026-03-03T09:15:00.000Z' },
      ],
    })
    expect(await exportChats(h.deps)).toBe(EXIT_OK)
    const { conversations } = readExport(h.outFile)
    expect(conversations.map(({ messages }) => messages.map(({ text }) => text))).toEqual([
      ['Good day'],
    ])
    expect(h.lines).toContain('Conversations: 1')
    expect(h.lines).toContain('Walk-throughs left out: 2')
    expect(h.lines).toContain(
      'Messages: 1 (0 left out: no text, or a role other than user or assistant)',
    )
  })

  // cybond-specs#48: a charged tool-only turn stores an empty reply row. It
  // carries no text, so it is left out like a tool-only parts row.
  it('leaves out the empty reply row of a tool-only turn', async () => {
    const base = { grp: '1', type: 'general', model: 'sonnet' }
    const h = harness({
      randomInt: () => FIXED_WEEKS,
      rows: [
        { ...base, role: 'user', content: 'Show my week', createdAt: '2026-03-02T09:15:00.000Z' },
        { ...base, role: 'assistant', content: '', createdAt: '2026-03-02T09:15:04.000Z' },
      ],
    })
    expect(await exportChats(h.deps)).toBe(EXIT_OK)
    const [conversation] = readExport(h.outFile).conversations
    expect(conversation!.messages).toEqual([
      { role: 'user', createdAt: '2026-02-09T09:15:00.000Z', text: 'Show my week' },
    ])
    expect(h.lines).toContain(
      'Messages: 1 (1 left out: no text, or a role other than user or assistant)',
    )
  })

  it('gives every conversation a different random key and its own 7-day multiple', async () => {
    const h = harness()
    expect(await exportChats(h.deps)).toBe(EXIT_OK)
    const { conversations } = readExport(h.outFile)
    const [first, second] = conversations
    expect(conversations).toHaveLength(2)
    expect(first!.key).not.toBe(second!.key)
    expect(first!.key).toMatch(/^[0-9a-f-]{36}$/)
    for (const [conversation, original] of [
      [first!, '2026-03-02T09:15:00.000Z'],
      [second!, '2026-04-10T18:00:00.000Z'],
    ] as const) {
      const shifted = new Date(conversation.messages[0]!.createdAt)
      const days = (new Date(original).getTime() - shifted.getTime()) / MS_PER_DAY
      expect(days % DAYS_PER_WEEK).toBe(0)
      expect(days).toBeGreaterThanOrEqual(DAYS_PER_WEEK)
      expect(days).toBeLessThanOrEqual(MAX_WEEKS * DAYS_PER_WEEK)
      expect(shifted.getUTCDay()).toBe(new Date(original).getUTCDay())
    }
  })

  it('asks for a shift of 1 to 52 weeks, once per kept conversation', async () => {
    const asked: Array<readonly [number, number]> = []
    const h = harness({
      randomInt: (min, max) => {
        asked.push([min, max])
        return min
      },
    })
    expect(await exportChats(h.deps)).toBe(EXIT_OK)
    expect(asked).toEqual([
      [1, MAX_WEEKS + 1],
      [1, MAX_WEEKS + 1],
    ])
  })

  it('looks the account up by the exact email, then filters every query by that one user id', async () => {
    const h = harness()
    expect(await exportChats(h.deps)).toBe(EXIT_OK)
    expect(h.urls).toEqual([DB_URL])
    expect(h.calls.length).toBeGreaterThanOrEqual(2)
    expect(h.calls[0]!.params).toEqual([EMAIL])
    expect(h.calls[0]!.text).toMatch(/where\s+email\s*=\s*\$1/i)
    for (const call of h.calls.slice(1)) {
      expect(call.params).toEqual([USER_ID])
      expect(call.text).toMatch(/user_id\s*=\s*\$1/i)
      expect(call.text).toMatch(/deleted_at\s+is\s+null/i)
    }
    for (const call of h.calls) {
      expect(call.text).toMatch(/^\s*select\b/i)
      expect(call.text).not.toMatch(
        /\b(insert|update|delete|drop|alter|truncate|create|grant)\b|;/i,
      )
      expect(call.text).not.toMatch(/title|bio|image|birth|stripe|\*/i)
      // The email and the id travel as parameters, never inside the statement.
      expect(call.text).not.toContain(EMAIL)
      expect(call.text).not.toContain(USER_ID)
    }
  })

  it('prints counts only: no content, no email, no connection string, no id', async () => {
    const spies = [
      vi.spyOn(process.stdout, 'write').mockImplementation(() => true),
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true),
      vi.spyOn(console, 'log').mockImplementation(() => undefined),
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
      vi.spyOn(console, 'warn').mockImplementation(() => undefined),
    ]
    const h = harness()
    const code = await exportChats(h.deps)
    const direct = spies.flatMap((spy) => spy.mock.calls.map((call) => String(call[0])))
    vi.restoreAllMocks()

    expect(code).toBe(EXIT_OK)
    // The script prints through `out` alone.
    expect(direct).toEqual([])
    const printed = h.lines.join('\n')
    for (const secret of [...PRINT_FORBIDDEN, h.outFile, h.outDir]) {
      expect(printed).not.toContain(secret)
    }
    expect(printed.toLowerCase()).not.toContain('robin')
    expect(h.lines).toContain('Conversations: 2')
    expect(h.lines).toContain(
      'Messages: 5 (3 left out: no text, or a role other than user or assistant)',
    )
    expect(h.lines).toContain('  email: 2')
    expect(h.lines).toContain('  ownName: 2')
    expect(h.lines).toContain('  date: 2')
    expect(h.lines).toContain('  confirmedLine: 1')
    expect(h.lines).toContain('  denyLine: 1')
    for (const rule of SCRUB_RULES) {
      expect(h.lines.some((line) => line.startsWith(`  ${rule}: `))).toBe(true)
    }
    expect(printed).toMatch(/manual/i)
  })

  it('refuses to overwrite an existing file, before it connects', async () => {
    const h = harness()
    writeFileSync(h.outFile, 'kept')
    expect(await exportChats(h.deps)).toBe(EXIT_FAILED)
    expect(readFileSync(h.outFile, 'utf8')).toBe('kept')
    expect(h.urls).toEqual([])
    expect(h.lines).toHaveLength(1)
    expect(h.lines[0]).toMatch(/^Refused: .*exists/)
    expect(h.lines[0]).not.toContain(h.outFile)
  })

  it('refuses an output path inside this repository, before it connects', async () => {
    const repoRoot = tempDir('cy-export-repo-')
    mkdirSync(path.join(repoRoot, 'evals', 'cy'), { recursive: true })
    for (const target of [
      path.join(repoRoot, 'export.json'),
      path.join(repoRoot, 'evals', 'cy', 'chats.json'),
      path.join(repoRoot, 'evals', 'cy', 'cy-chats-export.txt'),
      path.join(repoRoot, 'my-cy-chats-export.json'),
      // No file name is let through inside the repository, a git-ignored one included.
      path.join(repoRoot, 'cy-chats-export-2026.json'),
    ]) {
      const h = harness({ repoRoot, argv: [EMAIL, target] })
      expect(await exportChats(h.deps)).toBe(EXIT_FAILED)
      expect(existsSync(target)).toBe(false)
      expect(h.urls).toEqual([])
      expect(h.lines).toHaveLength(1)
      expect(h.lines[0]).toMatch(/^Refused: .*repository/)
    }
  })

  it('resolves a relative output path against the working directory', async () => {
    const repoRoot = tempDir('cy-export-repo-')
    const inside = harness({ repoRoot, cwd: repoRoot, argv: [EMAIL, 'export.json'] })
    expect(await exportChats(inside.deps)).toBe(EXIT_FAILED)
    expect(existsSync(path.join(repoRoot, 'export.json'))).toBe(false)

    const outside = harness({ repoRoot, argv: [EMAIL, 'export.json'] })
    expect(await exportChats(outside.deps)).toBe(EXIT_OK)
    expect(existsSync(path.join(outside.outDir, 'export.json'))).toBe(true)
  })

  it('refuses a path that reaches the repository through a symlink', async () => {
    const repoRoot = tempDir('cy-export-repo-')
    const link = path.join(tempDir(), 'link')
    symlinkSync(repoRoot, link)
    const viaLink = harness({ repoRoot, argv: [EMAIL, path.join(link, 'export.json')] })
    expect(await exportChats(viaLink.deps)).toBe(EXIT_FAILED)
    expect(existsSync(path.join(repoRoot, 'export.json'))).toBe(false)
    expect(viaLink.lines[0]).toMatch(/^Refused: .*repository/)
  })

  it('refuses a path inside any git work tree: another checkout, or a linked worktree', async () => {
    const checkout = tempDir('cy-export-checkout-')
    mkdirSync(path.join(checkout, '.git'))
    mkdirSync(path.join(checkout, 'a', 'b'), { recursive: true })
    const worktree = tempDir('cy-export-worktree-')
    // A linked worktree has a `.git` file that points at the main checkout.
    writeFileSync(path.join(worktree, '.git'), 'gitdir: /not/a/real/path\n')
    const link = path.join(tempDir(), 'link')
    symlinkSync(path.join(checkout, 'a'), link)
    for (const target of [
      path.join(checkout, 'export.json'),
      path.join(checkout, 'a', 'b', 'cy-chats-export.json'),
      path.join(worktree, 'export.json'),
      path.join(link, 'b', 'export.json'),
    ]) {
      // `repoRoot` is somewhere else: the path is refused for the `.git` above it alone.
      const h = harness({ repoRoot: tempDir('cy-export-repo-'), argv: [EMAIL, target] })
      expect(await exportChats(h.deps)).toBe(EXIT_FAILED)
      expect(existsSync(target)).toBe(false)
      expect(h.urls).toEqual([])
      expect(h.lines).toHaveLength(1)
      expect(h.lines[0]).toMatch(/^Refused: .*repository/)
    }
  })

  it('does not take a directory whose name starts with two dots for the outside', async () => {
    const repoRoot = tempDir('cy-export-repo-')
    mkdirSync(path.join(repoRoot, '..cache'))
    const target = path.join(repoRoot, '..cache', 'export.json')
    const h = harness({ repoRoot, argv: [EMAIL, target] })
    expect(await exportChats(h.deps)).toBe(EXIT_FAILED)
    expect(existsSync(target)).toBe(false)
    expect(h.lines[0]).toMatch(/^Refused: .*repository/)
  })

  it('writes beside a repository whose name the directory only starts with', async () => {
    const repoRoot = tempDir('cy-export-repo-')
    const beside = `${repoRoot}-exports`
    mkdirSync(beside)
    const target = path.join(beside, 'export.json')
    const h = harness({ repoRoot, argv: [EMAIL, target] })
    expect(await exportChats(h.deps)).toBe(EXIT_OK)
    expect(readExport(target).manualPassRequired).toBe(true)
  })

  it('says in its usage that the file goes outside every repository', async () => {
    const h = harness({ argv: ['--help'] })
    await exportChats(h.deps)
    const usage = h.lines.join('\n')
    expect(usage).toMatch(/outside/)
    expect(usage).not.toMatch(/cy-chats-export/)
  })

  it('refuses when the output directory does not exist', async () => {
    const target = path.join(tempDir(), 'missing', 'export.json')
    const run = harness({ argv: [EMAIL, target] })
    expect(await exportChats(run.deps)).toBe(EXIT_FAILED)
    expect(run.urls).toEqual([])
    expect(run.lines[0]).toMatch(/^Refused: .*directory/)
    expect(existsSync(path.dirname(target))).toBe(false)
  })

  it('answers an unknown email with a content-free refusal and writes nothing', async () => {
    const unknown = 'nobody@nowhere.test'
    const target = path.join(tempDir(), 'export.json')
    const run = harness({ argv: [unknown, target] })
    expect(await exportChats(run.deps)).toBe(EXIT_FAILED)
    expect(existsSync(target)).toBe(false)
    expect(run.calls).toHaveLength(1)
    expect(run.lines).toEqual(['Refused: no account has that email.'])
  })

  it('refuses when DATABASE_URL is not set, before it connects', async () => {
    for (const env of [{}, { DATABASE_URL: '' }]) {
      const h = harness({ env })
      expect(await exportChats(h.deps)).toBe(EXIT_FAILED)
      expect(h.urls).toEqual([])
      expect(h.lines).toHaveLength(1)
      expect(h.lines[0]).toMatch(/^Refused: .*DATABASE_URL/)
      expect(existsSync(h.outFile)).toBe(false)
    }
  })

  it('refuses anything but exactly an email and an output file, without echoing it', async () => {
    const outFile = harness().outFile
    for (const argv of [
      [],
      [EMAIL],
      [EMAIL, outFile, 'extra-word'],
      [EMAIL, '--force'],
      ['--apply', outFile],
      ['not-an-email', outFile],
      [EMAIL, DB_URL],
      [DB_URL, outFile],
    ]) {
      const h = harness({ argv })
      expect(await exportChats(h.deps)).toBe(EXIT_FAILED)
      expect(h.urls).toEqual([])
      expect(h.lines).toHaveLength(1)
      expect(h.lines[0]).toMatch(/^Refused: /)
      for (const secret of [EMAIL, DB_URL, 'extra-word', 'not-an-email', '--force', '--apply']) {
        expect(h.lines[0]).not.toContain(secret)
      }
      expect(existsSync(outFile)).toBe(false)
    }
  })

  it('names DATABASE_URL when a connection string is passed as an argument', async () => {
    const h = harness({ argv: [EMAIL, DB_URL] })
    await exportChats(h.deps)
    expect(h.lines[0]).toMatch(/connection string.*DATABASE_URL/)
  })

  it('prints the usage for --help and touches nothing', async () => {
    for (const argv of [['--help'], ['-h'], [EMAIL, '--help']]) {
      const h = harness({ argv })
      expect(await exportChats(h.deps)).toBe(EXIT_OK)
      expect(h.urls).toEqual([])
      expect(h.lines.join('\n')).toMatch(/just cy-eval-export <email> <out-file>/)
      expect(h.lines.join('\n')).toMatch(/DATABASE_URL/)
    }
  })

  it('reports a database error by its name only', async () => {
    class NeonDbError extends Error {
      override name = 'NeonDbError'
    }
    const h = harness({
      query: async () => {
        throw new NeonDbError(`connect failed for ${DB_URL} while reading ${EMAIL}: Dentist`)
      },
    })
    expect(await exportChats(h.deps)).toBe(EXIT_FAILED)
    expect(h.lines).toEqual(['Failed: NeonDbError'])
    expect(existsSync(h.outFile)).toBe(false)
  })

  it('never prints a thrown value or an error name that is not a plain identifier', async () => {
    const thrown: unknown[] = [`string with ${DB_URL}`, { message: EMAIL }, null]
    const odd = new Error('message')
    odd.name = `Name with ${EMAIL}`
    for (const value of [...thrown, odd]) {
      const h = harness({
        query: async () => {
          throw value
        },
      })
      expect(await exportChats(h.deps)).toBe(EXIT_FAILED)
      expect(h.lines).toEqual(['Failed: Error'])
    }
  })

  it('stops on a row it does not recognise, by error name only, and writes nothing', async () => {
    const bad: readonly unknown[][] = [
      [{ ...ROWS[0], createdAt: 'not a time, but Dentist' }],
      [{ ...ROWS[0], model: 'Dentist with spaces' }],
      [{ ...ROWS[0], type: undefined }],
      [{ ...ROWS[0], grp: null }],
      ['Dentist'],
    ]
    for (const rows of bad) {
      const h = harness({ rows })
      expect(await exportChats(h.deps)).toBe(EXIT_FAILED)
      expect(h.lines).toEqual(['Failed: ZodError'])
      expect(existsSync(h.outFile)).toBe(false)
    }
    const badUser = harness({ users: [{ id: '', name: null, username: null, email: EMAIL }] })
    expect(await exportChats(badUser.deps)).toBe(EXIT_FAILED)
    expect(badUser.lines).toEqual(['Failed: ZodError'])
  })

  it('accepts a numeric group, a Date and an older model name from the driver', async () => {
    const h = harness({
      randomInt: () => 1,
      rows: [
        {
          grp: 7,
          type: 'general',
          model: 'haiku',
          role: 'user',
          content: 'hello',
          createdAt: new Date('2026-03-02T09:15:00.000Z'),
        },
      ],
    })
    expect(await exportChats(h.deps)).toBe(EXIT_OK)
    const { conversations } = readExport(h.outFile)
    expect(conversations).toHaveLength(1)
    expect(conversations[0]!.model).toBe('haiku')
    expect(conversations[0]!.messages).toEqual([
      { role: 'user', createdAt: '2026-02-23T09:15:00.000Z', text: 'hello' },
    ])
  })

  it('writes an empty set, still flagged, for an account with no conversation', async () => {
    const h = harness({ rows: [] })
    expect(await exportChats(h.deps)).toBe(EXIT_OK)
    expect(readExport(h.outFile)).toMatchObject({ manualPassRequired: true, conversations: [] })
    expect(h.lines).toContain('Conversations: 0')
  })
})

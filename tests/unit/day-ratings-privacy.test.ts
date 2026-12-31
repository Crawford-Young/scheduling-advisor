import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { descendants, hasModifier, parse } from './support/source-scan'

// cybond-specs#34: day ratings and the birth year are the owner's private data.
// They never appear on a friend or profile view, and Cy does not read them
// (a later, user-asked slice may). Every module that builds a cross-user
// shape, or a Cy prompt or context, must not name them at all; the owner-only
// reads live in src/server/queries/day-ratings.ts.

const ROOT = path.resolve(__dirname, '../..')

const CROSS_USER_AND_CY_PATHS = [
  // Profiles, friends and search (docs/agents/profiles-visibility-friends.md).
  'src/server/queries/profile.ts',
  'src/server/queries/friends.ts',
  'src/server/actions/friends.ts',
  'src/server/api-v1/friend-week.ts',
  'src/server/core/app-friends.ts',
  'src/server/core/friends.ts',
  'src/server/actions/search.ts',
  'src/app/(app)/u',
  'src/app/(app)/friends',
  'src/components/profile',
  'src/components/friends',
  'src/components/search',
  // Cy: the chat route, its prompt and context builders.
  'src/app/api/chat',
  'src/server/chat-event-creates.ts',
  'src/server/chat-stream-log.ts',
  'src/server/chat-turn.ts',
  'src/server/chat-turn-answer.ts',
  'src/server/chat-turn-inputs.ts',
  'src/server/chat-turn-run.ts',
  'src/lib/chat',
] as const

const PRIVATE_NAMES =
  /\b(?:dayRatings|day_ratings|birthYear|birth_year|getYourDays|getAllDayRatings)\b/

function sourceFiles(relative: string): string[] {
  const full = path.join(ROOT, relative)
  if (statSync(full).isFile()) return [full]
  return readdirSync(full, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
    .filter((entry) => !/\.test\.tsx?$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
}

describe('day ratings privacy', () => {
  it.each(CROSS_USER_AND_CY_PATHS)('%s exists (the scan is not vacuous)', (relative) => {
    expect(existsSync(path.join(ROOT, relative))).toBe(true)
    expect(sourceFiles(relative).length).toBeGreaterThan(0)
  })

  it('no cross-user or Cy module names ratings or the birth year', () => {
    const offending = CROSS_USER_AND_CY_PATHS.flatMap(sourceFiles).flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          PRIVATE_NAMES.test(line) ? [`${path.relative(ROOT, file)}:${index + 1}`] : [],
        ),
    )
    expect(offending).toEqual([])
  })

  // The day note (migration 0039) is stricter than the rating: only the owner's
  // own query module and the owner's own `readDayNote` action may read it, the
  // write core may only merge it and hand it back to its owner, and no read of
  // day_ratings may select whole rows, so a new column can never ride along into
  // a shape built elsewhere.
  describe('the day note', () => {
    // Both bind the session user from auth() and take no user id. What the
    // client does supply is the date (`readDayNote`) and, on the write, the
    // date, the rating, the note text, an optional `expectedRating` (the
    // rating the sending tab last saw, so a stale tab's write is refused) and,
    // from a save made on its own, `noteFrom` and `noteSent` (the notes it
    // started from and sent before) (`setDayRating`).
    const NOTE_READERS = ['src/server/actions/day-ratings.ts', 'src/server/queries/day-ratings.ts']
    // The one writer that names the column: its conditional UPDATE keeps two
    // notes and hands the result back to its owner. It is no reader, and
    // `noteKeeperFaults` below says how it may name the note.
    const NOTE_KEEPER = 'src/server/core/day-ratings.ts'
    // The Cy surfaces beyond the paths above: the chat pages and components,
    // plus the one day-ratings read a chat page makes (the check-in prefill).
    const CY_PATHS = [
      'src/app/api/chat',
      'src/server/chat-event-creates.ts',
      'src/server/chat-stream-log.ts',
      'src/server/chat-turn.ts',
      'src/server/chat-turn-answer.ts',
      'src/server/chat-turn-inputs.ts',
      'src/server/chat-turn-run.ts',
      'src/lib/chat',
      'src/app/(app)/chat',
      'src/components/chat',
      'src/lib/day-check-in.ts',
      'src/server/queries/day-reflection.ts',
    ]
    const PROFILE_AND_FRIEND_PATHS = CROSS_USER_AND_CY_PATHS.filter(
      (relative) => !CY_PATHS.includes(relative),
    )
    // The note's column, its reader and the reader's module: a Cy, profile or
    // friend module may name none of them (so it cannot import the reader either).
    // The column by name: plain, optional, parenthesised or non-null access.
    const NOTE_COLUMN = /\bdayRatings[\s)!]*\??\.\s*note\b/
    const NOTE_NAMES =
      /\b(?:dayRatings[\s)!]*\??\.\s*note|getYourDays|getDayNote|readDayNote|MAX_DAY_NOTE_LENGTH|dayNoteSchema)\b|queries\/day-ratings\b/

    // Every file that may name the table at all, by any spelling: a named or
    // namespace import (`schema.dayRatings`), `db.query.dayRatings`, raw SQL.
    // A new module reading the table fails here until it is added, on purpose.
    const TABLE_DEFINITION = 'src/db/schema.ts'
    const TABLE_USERS = [
      'src/server/actions/day-ratings.ts',
      'src/server/core/day-ratings.ts',
      // The MCP read core: `date` and `rating` only, never the note.
      'src/server/core/reads.ts',
      'src/server/queries/day-ratings.ts',
      'src/server/queries/day-reflection.ts',
    ]
    const TABLE_NAMES = /\b(?:dayRatings|day_ratings)\b/

    // Inside the files that use the table, every shape that could carry the
    // note without naming `dayRatings.note`. They hold no such shape for any
    // table today, so the patterns need not work out which table a line is on.
    // `dayRatings` not followed by a member access (through `)`, `!` or `?.`).
    const BARE = String.raw`dayRatings\b(?![\s)!]*\??\.)`
    // Where the bare table is a query's own argument, not a value handed on.
    const QUERY_CALL = String.raw`(?<!\.(?:from|insert|update|delete|(?:inner|left|right|full)Join))`
    const UNSAFE_TABLE_USES: readonly (readonly [string, RegExp])[] = [
      ['a whole-row select', /\.select\(\s*\)/],
      ['a whole-row returning', /\.returning\(\s*\)/],
      ['a relational query', /\bquery\s*\.\s*dayRatings\b/],
      ['every column at once', /\bgetTableColumns\b/],
      ['bracket access to a column', /\bdayRatings[\s)!]*\??\.?\s*\[/],
      [
        'an alias, destructure or spread',
        /=\s*dayRatings\b(?!\s*\.)|\bdayRatings\s+as\b|\.\.\.\s*dayRatings\b/,
      ],
      ['an object-property alias', new RegExp(String.raw`:\s*${BARE}|[{,]\s*dayRatings\s*[,}]`)],
      ['a function-argument alias', new RegExp(String.raw`${QUERY_CALL}\(\s*${BARE}|,\s*${BARE}`)],
      ['raw SQL', /\bsql\s*[`<(.]/],
      [
        'an aliased sql',
        /\bsql\s+as\b|\bsql\s*:\s*[\w$]|=\s*sql\b(?!\s*(?:<[^>`]*>)?\s*`)|[(,]\s*sql\s*[,)]/,
      ],
    ]

    // Import lists name the table and `sql` bare; an aliased import is still caught above.
    // Only names, braces, commas and `*` may come before `from`: a match ends at its own
    // statement's specifier, so a side-effect import (`import 'server-only'`) is never
    // stripped and never runs on, and no `import x = …` line or code line can be swallowed.
    const IMPORT = /^import\s[\w$\s{},*]*?\sfrom\s*['"][^'"]+['"];?$/gm

    function unsafeUses(source: string): string[] {
      const code = source.replace(IMPORT, (statement) =>
        /\bas\b/.test(statement) ? statement : '',
      )
      return UNSAFE_TABLE_USES.filter(([, pattern]) => pattern.test(code)).map(([name]) => name)
    }

    const WHOLE_ROW_READ =
      /select\(\s*\)\s*\.from\(\s*(?:\w+\s*\.\s*)?dayRatings\b|query\.dayRatings\b|getTableColumns\(\s*(?:\w+\s*\.\s*)?dayRatings\b/

    function filesNaming(paths: readonly string[], pattern: RegExp): string[] {
      return paths
        .flatMap(sourceFiles)
        .filter((file) => pattern.test(readFileSync(file, 'utf8')))
        .map((file) => path.relative(ROOT, file))
    }

    it('is named by the owner’s own query module and action, the write core and nothing else in src', () => {
      expect(filesNaming(['src'], NOTE_COLUMN).sort()).toEqual(
        [...NOTE_READERS, NOTE_KEEPER].sort(),
      )
    })

    // The write core answers the stored note, so only the owner's own action and
    // the MCP tool held to a date and a rating (below) may call it.
    it('the write core is called only by the owner’s own action and rate_day', () => {
      expect(filesNaming(['src'], /\bsetDayRatingFor\b/).sort()).toEqual(
        ['src/server/actions/day-ratings.ts', NOTE_KEEPER, 'src/server/mcp/write-tools.ts'].sort(),
      )
      expect(filesNaming(['src'], /server\/core\/day-ratings['"]/).sort()).toEqual([
        'src/server/actions/day-ratings.ts',
        'src/server/mcp/write-tools.ts',
      ])
    })

    it('the table is named only by its definition and the listed files', () => {
      expect(filesNaming(['src'], TABLE_NAMES).sort()).toEqual(
        [TABLE_DEFINITION, ...TABLE_USERS].sort(),
      )
      // The spellings a new module could use.
      for (const use of [
        'db.select().from(schema.dayRatings)',
        "import { dayRatings as days } from '@/db/schema'",
        'db.query.dayRatings.findMany()',
        "db.query['dayRatings']",
        'sql`select note from day_ratings`',
      ]) {
        expect(TABLE_NAMES.test(use)).toBe(true)
      }
      expect(TABLE_NAMES.test('dayRatingsPrivacy')).toBe(false)
    })

    // The read core orders its event search with raw SQL, so the blanket
    // "no raw SQL" rule cannot hold for the file. Each of its templates is
    // checked instead: none may name this table or a note.
    const RAW_SQL_FILE = 'src/server/core/reads.ts'
    // Where a template opens; a typed template (sql<T>`...`) is a template too.
    const SQL_TEMPLATE = /\bsql(?:<[^>`]*>)?`/g
    const NOTE_IN_SQL = /note|day_?ratings/i

    // Where `text`'s template literal, opened just before `at`, closes: past its
    // closing backtick, reading every `${…}` (and any template inside it) whole.
    function templateEnd(text: string, at: number): number {
      let index = at
      while (index < text.length) {
        const char = text[index]!
        if (char === '\\') index += 2
        else if (char === '`') return index + 1
        else if (text.startsWith('${', index)) index = expressionEnd(text, index + 2)
        else index += 1
      }
      return index
    }

    // Past the `}` that closes an expression opened just before `at`.
    function expressionEnd(text: string, at: number): number {
      let depth = 1
      let index = at
      while (index < text.length && depth > 0) {
        const char = text[index]!
        if (char === '`') index = templateEnd(text, index + 1)
        else {
          if (char === '{') depth += 1
          if (char === '}') depth -= 1
          index += 1
        }
      }
      return index
    }

    // Every `sql` template in `source`, each read whole, a nested one also on its own.
    function sqlTemplates(source: string): string[] {
      return [...source.matchAll(SQL_TEMPLATE)].map((match) =>
        source.slice(match.index, templateEnd(source, match.index + match[0].length)),
      )
    }

    // The write core merges the note in SQL, so it names the column and uses raw
    // SQL. Both are held to exactly that: the merge helpers, which only the
    // owner's own UPDATE calls, and that UPDATE's `note` in its returning. Those
    // are cut out, and what is left passes the rules of every file of the table.
    const MERGE_HELPERS = ['storedLength', 'storedEndsWith', 'mergedNote']
    // All a merge helper may name beside its own parameters and constants.
    const HELPER_NAMES = [
      ...['dayRatings', 'note', 'sql', 'SQL', 'length'],
      ...['DAY_NOTE_BREAK', 'MAX_DAY_NOTE_LENGTH', 'ONE_UNIT_CHARACTERS'],
      ...MERGE_HELPERS,
    ]
    const QUERIES = ['insert', 'update']
    const OWNER_UPDATE = ['update', 'set', 'where', 'returning']
    const OWNER_PARAMETER = 'userId: string'
    const OWNER_CONDITION = 'eq(dayRatings.userId, userId)'
    // What the rules below know by name, so no name may stand for another thing.
    const KNOWN_NAMES = ['db', 'dayRatings', 'and', 'eq', 'sql', 'logger', ...MERGE_HELPERS]
    // The only statements that may name the kept row or the answer it goes into.
    const ANSWER_STATEMENTS = [
      "let answer: DayRatingSet['data'] = { date, rating: rating as DayRating }",
      'applied = kept !== undefined',
      'if (kept !== undefined) answer = { ...answer, note: kept.note }',
      'answer = { ...answer, note: kept.note }',
      'return { data: answer }',
    ]
    const TABLE_IN_SCHEMA = /^export const (\w+) = pgTable\(\s*'(\w+)'/gm
    const EVERY_TABLE = [
      ...readFileSync(path.join(ROOT, TABLE_DEFINITION), 'utf8').matchAll(TABLE_IN_SCHEMA),
    ].flatMap(([, constant, name]) => [constant!, name!])
    // `dayRatings.note` is the one use of a table a merge helper may hold.
    const TABLE_IN_HELPER = new RegExp(
      String.raw`\b(?:dayRatings\b(?!\.note\b)|(?!dayRatings\b)(?:${EVERY_TABLE.join('|')})\b)`,
    )
    const READ_IN_HELPER = /\b(?:select|from)\b/i

    interface MethodCall {
      readonly name: string
      readonly call: ts.CallExpression
    }

    // The calls of a chain such as `db.update(t).set(s)`, first to last; none off another root.
    function dbChain(last: ts.CallExpression): readonly MethodCall[] {
      const calls: MethodCall[] = []
      let node: ts.Expression = last
      while (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        calls.unshift({ name: node.expression.name.text, call: node })
        node = node.expression.expression
      }
      return node.getText() === 'db' ? calls : []
    }

    // Whether the condition always holds the owner: the condition itself, or a
    // direct part of an `and(...)`, written there or in a const named once.
    function bindsOwner(condition: ts.Node | undefined, nodes: readonly ts.Node[]): boolean {
      if (condition === undefined) return false
      if (ts.isIdentifier(condition)) {
        // Every place the name is given to something, a parameter or a pattern included.
        const [only, ...others] = identifiers(nodes, condition.text)
          .filter((name) => (name.parent as ts.NamedDeclaration).name === name)
          .map((name) => name.parent)
        if (only === undefined || others.length > 0 || !ts.isVariableDeclaration(only)) return false
        const isConst = (only.parent.flags & ts.NodeFlags.Const) !== 0
        const value = only.initializer
        if (!isConst || value === undefined) return false
        return ts.isCallExpression(value) && bindsOwner(value, nodes)
      }
      if (condition.getText() === OWNER_CONDITION) return true
      return (
        ts.isCallExpression(condition) &&
        condition.expression.getText() === 'and' &&
        condition.arguments.some((part) => part.getText() === OWNER_CONDITION)
      )
    }

    function identifiers(nodes: readonly ts.Node[], name: string): readonly ts.Identifier[] {
      return nodes.filter(
        (node): node is ts.Identifier => ts.isIdentifier(node) && node.text === name,
      )
    }

    // Whether `userId` is one thing in the whole file: the parameter of one of its
    // own functions, else only handed to a call. Any other use could set it again.
    function ownerIsTheArgument(nodes: readonly ts.Node[]): boolean {
      const others = identifiers(nodes, 'userId').filter(({ parent }) => {
        const field = ts.isShorthandPropertyAssignment(parent)
        const at = field ? parent.parent.parent : parent
        return !ts.isCallExpression(at) && !ts.isPropertyAccessExpression(parent)
      })
      const parameter = others[0]?.parent
      return (
        others.length === 1 &&
        parameter!.getText() === OWNER_PARAMETER &&
        ts.isFunctionDeclaration(parameter!.parent) &&
        ts.isSourceFile(parameter!.parent.parent)
      )
    }

    // Whether the row the update hands back goes into the function's answer and nowhere else.
    function keptIsOnlyAnswered(update: ts.CallExpression, nodes: readonly ts.Node[]): boolean {
      const declared = ts.isAwaitExpression(update.parent) ? update.parent.parent : undefined
      if (declared === undefined || !ts.isVariableDeclaration(declared)) return false
      const names = [...identifiers(nodes, 'kept'), ...identifiers(nodes, 'answer')]
      const isDeclared = (name: ts.Identifier): boolean => name.parent.parent === declared.name
      return (
        declared.name.getText() === '[kept]' &&
        names.every((name) => {
          const statement = ts.findAncestor(name, ts.isStatement)!
          const isKnown = ANSWER_STATEMENTS.includes(statement.getText())
          return (isKnown || isDeclared(name)) && !ts.isSourceFile(statement.parent)
        })
      )
    }

    // Whether a name the rules know is given to something else, or `db` is used for another query.
    function isRenamed(node: ts.Node, helpers: readonly ts.Node[]): boolean {
      if (!ts.isIdentifier(node) || !KNOWN_NAMES.includes(node.text)) return false
      const { parent } = node
      if (ts.isPropertyAccessExpression(parent) || helpers.includes(parent)) return false
      const isOwnImport = ts.isImportSpecifier(parent) && parent.propertyName === undefined
      return (parent as ts.NamedDeclaration).name === node && !isOwnImport
    }

    function isOtherQuery(name: ts.Identifier): boolean {
      const { parent } = name
      if (ts.isImportSpecifier(parent)) return false
      return !(ts.isPropertyAccessExpression(parent) && QUERIES.includes(parent.name.text))
    }

    // A merge helper builds SQL from the note and its own parameters, and nothing else.
    function isOnlyMerge(helper: ts.FunctionDeclaration): boolean {
      const nodes = descendants(helper)
      const own = nodes
        .filter((node) => ts.isParameter(node) || ts.isVariableDeclaration(node))
        .map((node) => node.name.getText())
      const text = helper.getText()
      return (
        !hasModifier(helper, ts.SyntaxKind.ExportKeyword) &&
        !READ_IN_HELPER.test(text) &&
        !TABLE_IN_HELPER.test(text) &&
        nodes
          .filter(ts.isIdentifier)
          .every(({ text }) => [...HELPER_NAMES, ...own].includes(text)) &&
        identifiers(nodes, 'sql').every(({ parent }) => ts.isTaggedTemplateExpression(parent))
      )
    }

    function noteKeeperFaults(source: string): string[] {
      const file = parse(NOTE_KEEPER, source)
      const nodes = descendants(file)
      const faults: string[] = []
      const helpers = file.statements.filter(
        (statement): statement is ts.FunctionDeclaration =>
          ts.isFunctionDeclaration(statement) && MERGE_HELPERS.includes(statement.name?.text ?? ''),
      )
      if (!helpers.every(isOnlyMerge)) faults.push('a merge helper that does more than merge')
      if (nodes.some((node) => isRenamed(node, helpers))) {
        faults.push('a known name for another thing')
      }
      if (identifiers(nodes, 'db').some(isOtherQuery)) faults.push('a query of another kind')

      // The one returning of the note, as a field of its own, and the update it ends.
      const returned = nodes.filter(
        (node): node is ts.PropertyAssignment =>
          ts.isPropertyAssignment(node) &&
          node.getText() === 'note: dayRatings.note' &&
          ts.isCallExpression(node.parent.parent) &&
          node.parent.parent.expression.getText().endsWith('.returning'),
      )
      if (returned.length !== 1) faults.push('not exactly one returning of the note')
      const last = returned[0]?.parent.parent as ts.CallExpression | undefined
      const chain = returned.length === 1 ? dbChain(last!) : []
      const [update, set, where] = chain.map(({ call }) => call)
      const isOwners =
        chain.map(({ name }) => name).join() === OWNER_UPDATE.join() &&
        update!.arguments.map((argument) => argument.getText()).join() === 'dayRatings' &&
        bindsOwner(where!.arguments[0], nodes) &&
        ownerIsTheArgument(nodes)
      if (!isOwners) faults.push('a returning of the note outside the owner’s own update')
      if (!isOwners || !keptIsOnlyAnswered(last!, nodes)) {
        faults.push('the kept note anywhere but in the answer')
      }

      const isMerge = ({ parent }: ts.Identifier): boolean =>
        isOwners &&
        ts.isCallExpression(parent) &&
        ts.isPropertyAssignment(parent.parent) &&
        parent.parent.name.getText() === 'note' &&
        parent.parent.parent === set!.arguments[0]
      const usedElsewhere = MERGE_HELPERS.flatMap((name) => identifiers(nodes, name))
        .filter(
          (name) => ts.findAncestor(name, (node) => helpers.some((h) => h === node)) === undefined,
        )
        .some((name) => name.text !== 'mergedNote' || !isMerge(name))
      if (usedElsewhere) faults.push('a merge helper used outside the owner’s own update')

      // All else is held to what every file of the table is: no `dayRatings.note`, no raw SQL.
      const rest = [...helpers, ...(isOwners ? [returned[0]!.initializer] : [])]
        .sort((a, b) => b.getStart(file) - a.getStart(file))
        .reduce((text, cut) => text.slice(0, cut.getStart(file)) + text.slice(cut.end), source)
      if (NOTE_COLUMN.test(rest)) faults.push('the note named outside the merge')
      return [...faults, ...unsafeUses(rest)]
    }

    it.each(TABLE_USERS)('%s uses the table only field by field', (relative) => {
      const source = readFileSync(path.join(ROOT, relative), 'utf8')
      if (relative === NOTE_KEEPER) {
        expect(noteKeeperFaults(source)).toEqual([])
        return
      }
      if (relative !== RAW_SQL_FILE) {
        expect(unsafeUses(source)).toEqual([])
        return
      }
      expect(unsafeUses(source)).toEqual(['raw SQL'])
      const templates = sqlTemplates(source)
      // Every raw SQL use is a template this test can read: no `sql.raw(`, no `sql(`.
      expect(templates.length).toBe(source.match(/\bsql\s*[`<(.]/g)?.length)
      expect(templates.filter((template) => NOTE_IN_SQL.test(template))).toEqual([])
    })

    describe('the write core’s own rules', () => {
      const HELPERS =
        'function storedLength(): SQL {\n  return sql`char_length(${dayRatings.note})`\n}\n' +
        'function mergedNote(text: string): SQL {\n' +
        '  return sql`case when ${storedLength()} < 9 then ${text} else ${dayRatings.note} end`\n}\n'
      const WHERE = 'and(eq(dayRatings.userId, userId), eq(dayRatings.date, date))'
      const UPDATE =
        '  const [kept] = await db.update(dayRatings).set({ note: mergedNote(text) })' +
        '.where(sameDay).returning({ note: dayRatings.note })\n' +
        '  if (kept !== undefined) answer = { ...answer, note: kept.note }\n'
      const core = (body: string, helpers = HELPERS): string =>
        `${helpers}export async function save(userId: string, date: string, text: string) {\n${body}}\n`
      const GOOD = core(`const sameDay = ${WHERE}\n${UPDATE}`)
      const inHelper = (statement: string): string =>
        GOOD.replace('SQL {\n', () => `SQL {\n  ${statement}\n`)
      const more = (statement: string): string =>
        core(`const sameDay = ${WHERE}\n${UPDATE}${statement}\n`)
      const where = (condition: string): string => core(`const sameDay = ${condition}\n${UPDATE}`)

      const NOT_ONE = 'not exactly one returning of the note'
      const NOT_OWNERS = 'a returning of the note outside the owner’s own update'
      const OUTSIDE = 'the note named outside the merge'
      const QUERY = 'a query of another kind'
      const HELPER_USED = 'a merge helper used outside the owner’s own update'
      const HELPER = 'a merge helper that does more than merge'
      const KEPT = 'the kept note anywhere but in the answer'
      const RENAMED = 'a known name for another thing'
      const RAW = 'raw SQL'

      it('allow the merge, its one update and a returning without the note', () => {
        expect(noteKeeperFaults(GOOD)).toEqual([])
        expect(noteKeeperFaults(where('eq(dayRatings.userId, userId)'))).toEqual([])
        expect(
          noteKeeperFaults(
            more('await db.update(dayRatings).returning({ date: dayRatings.date })'),
          ),
        ).toEqual([])
        // Two names for each table of the schema: its constant and its SQL name.
        const defined = readFileSync(path.join(ROOT, TABLE_DEFINITION), 'utf8')
        expect(EVERY_TABLE).toHaveLength(2 * defined.match(/= pgTable\(/g)!.length)
      })

      it.each([
        [
          'a second returning with the note',
          more('await db.update(dayRatings).where(sameDay).returning({ note: dayRatings.note })'),
          NOT_ONE,
        ],
        ['no returning with the note', core('return mergedNote(text)\n'), NOT_ONE],
        [
          'a returning of an insert',
          GOOD.replace('db.update(dayRatings).set', 'db.insert(dayRatings).values'),
          NOT_OWNERS,
        ],
        [
          'an update of another table',
          GOOD.replace('update(dayRatings)', 'update(users)'),
          NOT_OWNERS,
        ],
        ['an update with no condition', GOOD.replace('.where(sameDay)', ''), NOT_OWNERS],
        ['a condition without the owner', where('and(eq(dayRatings.date, date))'), NOT_OWNERS],
        [
          'the owner as one choice of several',
          where('or(eq(dayRatings.userId, userId), eq(dayRatings.date, date))'),
          NOT_OWNERS,
        ],
        [
          'a choice inside the condition',
          where('and(or(eq(dayRatings.userId, userId), eq(dayRatings.date, date)))'),
          NOT_OWNERS,
        ],
        ['another person’s id', where('and(eq(dayRatings.userId, friendId))'), NOT_OWNERS],
        [
          'a condition that can be set again',
          GOOD.replace('const sameDay', 'let sameDay'),
          NOT_OWNERS,
        ],
        [
          'a condition that is also a parameter',
          GOOD.replace('text: string) {', 'text: string, sameDay: SQL) {'),
          NOT_OWNERS,
        ],
        [
          'a condition taken from a list of the same name',
          more('for (const [sameDay] of days) {\n  await db.update(dayRatings).where(sameDay)\n}'),
          NOT_OWNERS,
        ],
        ['an id set again', more('userId = input.userId'), NOT_OWNERS],
        [
          'an id that is no argument',
          core(`const { userId } = input\nconst sameDay = ${WHERE}\n${UPDATE}`).replace(
            'userId: string, ',
            '',
          ),
          NOT_OWNERS,
        ],
        [
          'a select naming the note',
          more('await db.select({ note: dayRatings.note }).from(dayRatings).where(sameDay)'),
          QUERY,
        ],
        [
          'a distinct select naming the note',
          more('await db.selectDistinct({ n: dayRatings.note }).from(dayRatings)'),
          QUERY,
        ],
        ['the note used in another function', more('return dayRatings.note'), OUTSIDE],
        ['the note under another name', more('const column = (dayRatings!)\n  .note'), OUTSIDE],
        [
          'the note used in a helper’s namesake',
          more('function storedLength() { return dayRatings.note }'),
          OUTSIDE,
        ],
        ['the merge selected', more('await db.select({ n: mergedNote(text) })'), HELPER_USED],
        ['the merge handed on', more('const merge = mergedNote'), HELPER_USED],
        ['a helper used by another function', more('return storedLength()'), HELPER_USED],
        [
          'a helper exported',
          GOOD.replace('function mergedNote', 'export function mergedNote'),
          HELPER,
        ],
        ['a helper exported by name', `${GOOD}export { mergedNote }\n`, HELPER_USED],
        [
          'a helper running a query',
          GOOD.replace('return sql`char', 'void db.delete(dayRatings)\n  return sql`char'),
          HELPER,
        ],
        ['a template outside the merge', more('sql`1`'), RAW],
        ['raw text as SQL', more("sql.raw('note')"), RAW],
        ['raw text in a helper', inHelper("sql`${sql.raw('note')}`"), HELPER],
        ['a helper that reads the table', inHelper('sql`select note from day_ratings`'), HELPER],
        ['a select in capitals', inHelper('sql`(SELECT 1)`'), HELPER],
        ['a nested template that reads', inHelper('sql`${sql`x from y`}`'), HELPER],
        ['a helper naming the table alone', inHelper('sql`table day_ratings`'), HELPER],
        ['a helper holding the table', inHelper('sql`${dayRatings}.*`'), HELPER],
        ['a helper naming another column', inHelper('sql`${dayRatings.rating}`'), HELPER],
        ['a helper naming another table', inHelper('sql`${users.email}`'), HELPER],
        ['a helper that logs', inHelper('logger.info(text)'), HELPER],
        ['a query as text', more("await db.execute('select note from day_ratings')"), QUERY],
        ['the database handed on', more('run(db)'), QUERY],
        ['a condition of another make', more('const and = (first: SQL) => first'), RENAMED],
        [
          'a choice under the name of a condition',
          `import { or as and } from 'x'\n${GOOD}`,
          RENAMED,
        ],
        // The rules of every file of the table, here too.
        [
          'the column as raw text in a select',
          `${GOOD}export async function peek(date: string) {\n` +
            '  return db.select({ text: sql<string>`note` }).from(dayRatings).where(eq(dayRatings.date, date))\n}\n',
          'raw SQL',
        ],
        [
          'the column as raw text in a second update',
          more('await db.update(dayRatings).set({ rating }).returning({ text: sql`"note"` })'),
          'raw SQL',
        ],
        ['an id set by a pattern', more(';[userId] = [input.userId]'), NOT_OWNERS],
        ['an id set where it is truthy', more('userId &&= input.userId'), NOT_OWNERS],
        ['an id set by a field', more(';({ userId } = input)'), NOT_OWNERS],
        [
          'an id of an inner function',
          core(
            `ids.map(async (userId: string) => {\nconst sameDay = ${WHERE}\n${UPDATE}})\n`,
          ).replace('userId: string, ', ''),
          NOT_OWNERS,
        ],
        ['the kept note in a log', more("logger.info({ note: kept.note }, 'saved')"), KEPT],
        [
          'the kept note in something exported',
          `export let last: unknown = null\n${more('last = kept')}`,
          KEPT,
        ],
        ['the kept note in a path', more('revalidatePath(kept.note)'), KEPT],
        ['the answer in a log', more("logger.info(answer, 'saved')"), KEPT],
        ['every kept row in a log', GOOD.replace('[kept]', 'kept'), KEPT],
        ['the kept row handed on', GOOD.replace('})\n  if', '}).then(log)\n  if'), KEPT],
      ])('catch %s', (_name, source, fault) => {
        expect(source).not.toBe(GOOD)
        expect(noteKeeperFaults(source)).toContain(fault)
      })
    })

    it('the raw SQL check catches a template that reaches the note', () => {
      expect(NOTE_IN_SQL.test('sql`select note from day_ratings`')).toBe(true)
      expect(NOTE_IN_SQL.test('sql`${dayRatings}.*`')).toBe(true)
      expect(NOTE_IN_SQL.test('sql`${events.startAt} IS NULL`')).toBe(false)
      expect(sqlTemplates('sql<Date | null>`min(${events.startAt})`')).toEqual([
        'sql<Date | null>`min(${events.startAt})`',
      ])
    })

    // #268: a template inside a template's `${…}` is read whole, not cut at its first backtick.
    it('the raw SQL check reads a nested template literal whole', () => {
      for (const source of [
        'sql`select ${`note`} from x`',
        'sql`select ${sql`note`} from x`',
        'sql`select ${pick({ a: `}` }, `${`note`}`)} from x`',
      ]) {
        const templates = sqlTemplates(source)
        expect(templates[0]).toBe(source)
        expect(templates.some((template) => NOTE_IN_SQL.test(template))).toBe(true)
      }
      // One template per `sql` use, the nested one included.
      expect(sqlTemplates('sql`a ${sql`b`} c` + sql`d`')).toHaveLength(3)
    })

    it('the unsafe-use patterns catch each way round the note’s name', () => {
      const caught: readonly (readonly [string, string])[] = [
        ['db.select().from(dayRatings)', 'a whole-row select'],
        ['db\n  .select()\n  .from(schema.dayRatings)', 'a whole-row select'],
        ['.onConflictDoUpdate({ set })\n      .returning()', 'a whole-row returning'],
        ['db.query.dayRatings.findFirst()', 'a relational query'],
        ['getTableColumns(dayRatings)', 'every column at once'],
        ["dayRatings['note']", 'bracket access to a column'],
        ['const { note: noteColumn } = dayRatings', 'an alias, destructure or spread'],
        ['const table = dayRatings\n', 'an alias, destructure or spread'],
        ["import { dayRatings as days } from '@/db/schema'", 'an alias, destructure or spread'],
        ['{ ...dayRatings }', 'an alias, destructure or spread'],
        ['note: sql<string>`"note"`', 'raw SQL'],
        ['sql`select * from day_ratings`', 'raw SQL'],
        // #268: the table reached through a second name.
        ['const tables = { days: dayRatings }', 'an object-property alias'],
        ['const tables = { users, dayRatings }', 'an object-property alias'],
        ['pick(dayRatings)', 'a function-argument alias'],
        ['pick(users, dayRatings!)', 'a function-argument alias'],
        ['pick((dayRatings))', 'a function-argument alias'],
        ['(dayRatings)[column]', 'bracket access to a column'],
        ['dayRatings![column]', 'bracket access to a column'],
        ["import { sql as raw } from 'drizzle-orm'", 'an aliased sql'],
        ['const raw = sql\n', 'an aliased sql'],
        ['const { sql: raw } = orm', 'an aliased sql'],
        ['run(sql)', 'an aliased sql'],
      ]
      for (const [source, name] of caught) expect(unsafeUses(source)).toContain(name)
      expect(
        unsafeUses(
          "import {\n  checkIns,\n  dayRatings,\n  users,\n} from '@/db/schema'\n" +
            "import { and, eq, sql } from 'drizzle-orm'\n" +
            'const day = dayRatings.date\ndb.select({ rating: dayRatings.rating }).from(dayRatings)\n' +
            '  .returning({ date: dayRatings.date })\n' +
            'db.insert(dayRatings)\ndb.update(dayRatings)\ndb.delete(dayRatings)\n' +
            'const order = { target: [dayRatings.userId, dayRatings.date] }',
        ),
      ).toEqual([])
    })

    // #268: a side-effect import names no `from`, so stripping it must stop at its
    // own specifier and never run on to the next import's `from` line, hiding the code between.
    it('the import strip never hides the code after a side-effect import', () => {
      const multiLine = "import {\n  checkIns,\n  dayRatings,\n  users,\n} from '@/db/schema'\n"
      const source =
        "import 'server-only'\n" +
        'const rows = await db.select().from(dayRatings)\n' +
        'const columns = getTableColumns(dayRatings)\n' +
        'const raw = sql`select note from day_ratings`\n' +
        multiLine +
        "export { helper } from './helper'\n"
      expect(unsafeUses(source)).toEqual(
        expect.arrayContaining(['a whole-row select', 'every column at once', 'raw SQL']),
      )
      // An import-equals alias is code, never an import list, so it is never stripped.
      const aliased =
        'import t = schema.dayRatings\nconst rows = await db.select().from(t)\n' + multiLine
      expect(unsafeUses(aliased)).toContain('a whole-row select')
      // A plain multi-line import is still stripped: it names the table bare.
      expect(unsafeUses(`import 'server-only'\n${multiLine}const day = dayRatings.date\n`)).toEqual(
        [],
      )
    })

    it('no read of day_ratings selects whole rows', () => {
      expect(filesNaming(['src'], WHOLE_ROW_READ)).toEqual([])
      expect(WHOLE_ROW_READ.test('db.select().from(dayRatings)')).toBe(true)
      expect(WHOLE_ROW_READ.test('db.select().from(schema.dayRatings)')).toBe(true)
      expect(WHOLE_ROW_READ.test('db\n  .select()\n  .from(dayRatings)')).toBe(true)
      expect(WHOLE_ROW_READ.test('db.query.dayRatings.findMany()')).toBe(true)
      expect(WHOLE_ROW_READ.test('db.select({ rating: dayRatings.rating }).from(dayRatings)')).toBe(
        false,
      )
    })

    it.each(CY_PATHS)('%s exists (the Cy scan is not vacuous)', (relative) => {
      expect(sourceFiles(relative).length).toBeGreaterThan(0)
    })

    it('Cy context does not contain the note: no Cy module can name it or its reader', () => {
      expect(filesNaming(CY_PATHS, NOTE_NAMES)).toEqual([])
    })

    // The MCP server and its read core answer an outside client: the read core
    // returns a day's `date` and `rating` only, and no MCP module may name the
    // note, its reader or the reader's module. The queries it shares with the
    // phone app's reads, and those reads, are held to the same.
    const MCP_PATHS = [
      'src/server/mcp',
      'src/server/core/reads.ts',
      'src/server/core/read-rows.ts',
      'src/server/core/app-reads.ts',
    ]

    it.each(MCP_PATHS)('%s exists (the MCP scan is not vacuous)', (relative) => {
      expect(sourceFiles(relative).length).toBeGreaterThan(0)
    })

    it('the MCP server and its read core do not name the note or its reader', () => {
      expect(filesNaming(MCP_PATHS, NOTE_NAMES)).toEqual([])
    })

    // `rate_day` shares the write core, which answers the stored note to a write
    // that names the note it started from. The tool sends and answers no such field.
    const RATE_DAY_FILE = 'src/server/mcp/write-tools.ts'
    const RATE_DAY_INPUT = '{ date: input.date, rating: input.rating }'
    const RATE_DAY_ANSWER = ['reply.data.date', 'reply.data.rating']

    function rateDayFaults(source: string): string[] {
      const nodes = descendants(parse(RATE_DAY_FILE, source))
      const sent = identifiers(nodes, 'setDayRatingFor').flatMap(({ parent }) =>
        ts.isImportSpecifier(parent) ? [] : [parent],
      )
      const [write] = sent
      if (sent.length !== 1 || !ts.isCallExpression(write!)) return ['not one write of a rating']
      const faults: string[] = []
      if (write.arguments[1]?.getText() !== RATE_DAY_INPUT) faults.push('another field sent')
      const call = ts.findAncestor(write, ts.isArrowFunction)!
      const answered = identifiers(descendants(call), 'reply')
        .map(({ parent }) => parent)
        .filter((parent) => ts.isPropertyAccessExpression(parent) || ts.isSpreadAssignment(parent))
        .map((read) => read.parent.getText())
      if (!answered.every((read) => RATE_DAY_ANSWER.includes(read))) {
        faults.push('another field answered')
      }
      return faults
    }

    it('rate_day sends and answers a date and a rating, never a note', () => {
      const source = readFileSync(path.join(ROOT, RATE_DAY_FILE), 'utf8')
      expect(rateDayFaults(source)).toEqual([])
      expect(filesNaming(MCP_PATHS, /\bsetDayRatingFor\b/)).toEqual([RATE_DAY_FILE])
      expect(filesNaming(MCP_PATHS, /\bnote(?:From|Sent)\b/)).toEqual([])
      const sends = source.replace(RATE_DAY_INPUT, '{ ...input, noteFrom: null }')
      expect(rateDayFaults(sends)).toEqual(['another field sent'])
      for (const extra of ['note: reply.data.note', '...reply.data', 'day: reply.data']) {
        const answers = source.replace('rating: reply.data.rating', `$&, ${extra}`)
        expect(rateDayFaults(answers)).toEqual(['another field answered'])
      }
      expect(rateDayFaults(`${source}\nexport const write = setDayRatingFor\n`)).toEqual([
        'not one write of a rating',
      ])
    })

    it('the profile and friend shapes exclude the note', () => {
      expect(PROFILE_AND_FRIEND_PATHS.length).toBeGreaterThan(0)
      expect(filesNaming(PROFILE_AND_FRIEND_PATHS, NOTE_NAMES)).toEqual([])
    })

    it('the pattern catches each note name', () => {
      for (const name of [
        'dayRatings.note',
        'dayRatings\n  .note',
        'getYourDays',
        'getDayNote',
        'readDayNote',
        'MAX_DAY_NOTE_LENGTH',
        'dayNoteSchema',
        "from '@/server/queries/day-ratings'",
        // #268: parenthesised or non-null access.
        '(dayRatings).note',
        'dayRatings!.note',
        '(dayRatings!)\n  .note',
        '(dayRatings)?.note',
      ]) {
        expect(NOTE_NAMES.test(`use ${name} here`)).toBe(true)
        if (name.includes('dayRatings')) expect(NOTE_COLUMN.test(name)).toBe(true)
      }
      expect(NOTE_NAMES.test('note')).toBe(false)
      expect(NOTE_COLUMN.test('dayRatings.notes')).toBe(false)
    })
  })

  it('the pattern catches each private name', () => {
    for (const name of ['dayRatings', 'day_ratings', 'birthYear', 'birth_year', 'getYourDays']) {
      expect(PRIVATE_NAMES.test(`select ${name} from`)).toBe(true)
    }
    expect(PRIVATE_NAMES.test('rating')).toBe(false)
  })
})

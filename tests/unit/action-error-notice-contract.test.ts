import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { ROOT, SRC, allFiles, descendants, parse } from './support/source-scan'

// cybond-specs#49: a tab still running an older build posts action ids the new
// deployment does not know, so every save in it fails. The person must hear it
// one way, from one place (`@/lib/action-error-notice`): "updated, reload",
// never a "Try again" that cannot work. This holds every client catch that
// settles a server action's failure to that helper. A catch passes when it
// reaches a notice helper or rethrows (the error then reaches a route error
// boundary, whose `useReportBoundaryError` notices it).

const ACTIONS = /^@\/server\/actions(?:\/|$)/
const HELPER_MODULE = path.join(SRC, 'lib', 'action-error-notice.ts')
/** The helpers that notice an older build (and, for the first, an ended session). */
const NOTICE_HELPERS = new Set([
  'noticeActionError',
  'noticeElse',
  'noticeOrThrow',
  'noticeStaleBuild',
  'noticeThen',
  'noticeUnconfirmed',
])
/**
 * Catches the scan reaches by a shared name that do not settle an action's
 * failure, keyed by file and the catch's own text so a moved line keeps its
 * reason. Each names why.
 */
const NOT_AN_ACTION_FAILURE: Readonly<Record<string, string>> = {
  // A host's `onSaved` callback throwing; the queue rethrows the first once it drains.
  'src/components/day-ratings/day-note-field.tsx|thrown.push(error)': 'rethrown after the queue',
}
const CLIENT_DIRS = [path.join(SRC, 'components'), path.join(SRC, 'hooks')]
const USE_CLIENT = /^\s*(?:\/\/[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*['"]use client['"]/

/** A promise, or a function returning one; a fetch `Response` is never an action's answer. */
const PROMISE_TYPE = /\bPromise<(?!Response>)/
/** A component's props type, by the repo's naming: `TemplateListProps`. */
const PROPS_TYPE = /Props$/

/** True when `node` lists a component's props: a `...Props` type, or a parameter's own type. */
function isPropsType(node: ts.Node): boolean {
  if (ts.isInterfaceDeclaration(node)) return PROPS_TYPE.test(node.name.text)
  if (!ts.isTypeLiteralNode(node)) return false
  const owner = node.parent
  return (
    ts.isParameter(owner) || (ts.isTypeAliasDeclaration(owner) && PROPS_TYPE.test(owner.name.text))
  )
}

/** A named function in the file (declaration or `const f = () => ...`) and its body. */
function localFunction(node: ts.Node): { name: string; body: ts.Node } | null {
  if (ts.isFunctionDeclaration(node) && node.name !== undefined && node.body !== undefined) {
    return { name: node.name.text, body: node.body }
  }
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.initializer !== undefined &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
  ) {
    return { name: node.name.text, body: node.initializer.body }
  }
  return null
}

/** Local names bound to server-action values: named imports, defaults and namespaces. */
function actionNames(tree: ts.SourceFile): { calls: Set<string>; namespaces: Set<string> } {
  const calls = new Set<string>()
  const namespaces = new Set<string>()
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue
    }
    const clause = statement.importClause
    if (
      !ACTIONS.test(statement.moduleSpecifier.text) ||
      clause === undefined ||
      clause.isTypeOnly
    ) {
      continue
    }
    if (clause.name !== undefined) calls.add(clause.name.text)
    const bindings = clause.namedBindings
    if (bindings !== undefined && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text)
    if (bindings !== undefined && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if (!element.isTypeOnly) calls.add(element.name.text)
      }
    }
  }
  return { calls, namespaces }
}

/**
 * Every catch in `source` around a server-action call that never reaches a
 * notice helper. An action also arrives as a prop (`onSave`, `deleteTemplate`)
 * typed to return a promise, so a file with no action import is scanned too.
 */
export function unnoticedCatches(file: string, source: string): number[] {
  const tree = parse(file, source)
  const { calls, namespaces } = actionNames(tree)

  const isActionCall = (node: ts.Node): boolean => {
    if (!ts.isCallExpression(node)) return false
    const callee = node.expression
    if (ts.isIdentifier(callee)) return calls.has(callee.text)
    return (
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      namespaces.has(callee.expression.text)
    )
  }
  const callsAction = (node: ts.Node): boolean =>
    isActionCall(node) || descendants(node).some(isActionCall)
  // The imported actions alone, before local callers join them below.
  const imported = new Set(calls)

  // A local function that calls an action (`async function subscribeAndSave`)
  // fails the way the action does, and so does every caller up the chain.
  let grew = true
  while (grew) {
    grew = false
    for (const node of descendants(tree)) {
      const named = localFunction(node)
      if (named !== null && !calls.has(named.name) && callsAction(named.body)) {
        calls.add(named.name)
        grew = true
      }
    }
  }

  // `const save = createThing(...)` then `save.catch(...)`: the variable holds
  // the action's promise. A runner's parameter typed as a promise or a function
  // returning one (`run(action: () => Promise<Result>)`) is how a file hands an
  // action to its shared try/catch. A prop typed the same way
  // (`readonly onSave: (fields) => Promise<Result>`) is how a page hands one to
  // a client component, read destructured or as `props.onSave`.
  const promiseNames = new Set<string>()
  for (const node of descendants(tree)) {
    if (
      ts.isPropertySignature(node) &&
      isPropsType(node.parent) &&
      ts.isIdentifier(node.name) &&
      node.type !== undefined &&
      PROMISE_TYPE.test(node.type.getText(tree))
    ) {
      promiseNames.add(node.name.text)
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      callsAction(node.initializer)
    ) {
      promiseNames.add(node.name.text)
    }
    if (
      ts.isParameter(node) &&
      ts.isIdentifier(node.name) &&
      node.type !== undefined &&
      PROMISE_TYPE.test(node.type.getText(tree))
    ) {
      promiseNames.add(node.name.text)
    }
  }
  const reachesAction = (node: ts.Node): boolean =>
    callsAction(node) ||
    [node, ...descendants(node)].some((n) => ts.isIdentifier(n) && promiseNames.has(n.text))

  const notices = (node: ts.Node): boolean =>
    [node, ...descendants(node)].some(
      (n) => (ts.isIdentifier(n) && NOTICE_HELPERS.has(n.text)) || ts.isThrowStatement(n),
    )

  // `.catch(reportCountFailure)`: a named local handler that notices passes.
  const noticingHandlers = new Set<string>()
  for (const node of descendants(tree)) {
    const named = localFunction(node)
    if (named !== null && notices(named.body)) noticingHandlers.add(named.name)
  }

  const line = (node: ts.Node): number =>
    tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1

  const unnoticedHandler = (handler: ts.Node | undefined): boolean =>
    handler === undefined || !(notices(handler) || noticingHandlers.has(handler.getText(tree)))

  const offenders: number[] = []
  for (const node of descendants(tree)) {
    if (ts.isTryStatement(node) && node.catchClause !== undefined) {
      const key = `${path.relative(ROOT, file)}|${node.catchClause.block.statements
        .map((statement) => statement.getText(tree))
        .join(' ')}`
      if (
        reachesAction(node.tryBlock) &&
        !notices(node.catchClause.block) &&
        NOT_AN_ACTION_FAILURE[key] === undefined
      ) {
        offenders.push(line(node.catchClause))
      }
    }
    if (
      !ts.isCallExpression(node) ||
      !ts.isPropertyAccessExpression(node.expression) ||
      !reachesAction(node.expression.expression)
    ) {
      continue
    }
    const method = node.expression.name
    // `.catch(onRejected)`, and `.then(onFulfilled, onRejected)`: its second
    // handler settles the failure the same way. A one-handler `.then` passes the
    // rejection on to whatever awaits it.
    const settles =
      (method.text === 'catch' && unnoticedHandler(node.arguments[0])) ||
      (method.text === 'then' && node.arguments.length > 1 && unnoticedHandler(node.arguments[1]))
    if (settles) offenders.push(line(method))
  }

  // An action awaited in a transition with no catch at all: its rejection
  // throws out of the transition into the route's error boundary, which
  // unmounts the page and any draft on it. Each such await settles through a
  // helper (`.catch(noticeOrThrow)`) or sits in a try whose catch the scan above
  // holds. Only a direct call to an imported action counts here: props, runner
  // parameters and local functions often settle their own failures
  // (`finish()` resolves false), so they are left to review.
  const isSaveCall = (node: ts.Node): boolean => {
    if (!ts.isCallExpression(node)) return false
    const callee = node.expression
    if (ts.isIdentifier(callee)) return imported.has(callee.text)
    return (
      ts.isPropertyAccessExpression(callee) &&
      ts.isIdentifier(callee.expression) &&
      namespaces.has(callee.expression.text)
    )
  }
  // `await (save() as T)!` still awaits the call: look through brackets and `as`, `satisfies`, `!`.
  const bare = (node: ts.Expression): ts.Expression =>
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
      ? bare(node.expression)
      : node
  const inTry = (node: ts.Node, boundary: ts.Node): boolean => {
    for (let at = node.parent; at !== boundary; at = at.parent) {
      if (ts.isTryStatement(at.parent) && at.parent.tryBlock === at && at.parent.catchClause) {
        return true
      }
    }
    return false
  }
  for (const node of descendants(tree)) {
    if (
      !ts.isCallExpression(node) ||
      !/(?:^|\.)startTransition$/.test(node.expression.getText(tree))
    ) {
      continue
    }
    const callback = node.arguments[0]
    if (callback === undefined || !ts.isFunctionLike(callback)) continue
    for (const inner of descendants(callback)) {
      if (!ts.isAwaitExpression(inner)) continue
      const awaited = bare(inner.expression)
      const owner = ts.findAncestor(inner.parent, ts.isFunctionLike)
      if (owner === callback && isSaveCall(awaited) && !inTry(inner, callback)) {
        offenders.push(line(inner))
      }
    }
  }
  return offenders
}

/** Client code: every module under components/ and hooks/, and any other 'use client' file. */
function isClientFile(file: string, source: string): boolean {
  return CLIENT_DIRS.some((dir) => file.startsWith(dir + path.sep)) || USE_CLIENT.test(source)
}

describe('server-action failures reach the shared notice (cybond-specs#49)', () => {
  const clientFiles = allFiles
    .filter((file) => file !== HELPER_MODULE)
    .map((file) => ({ file, source: readFileSync(file, 'utf8') }))
    .filter(({ file, source }) => isClientFile(file, source))

  it('scans the client code that calls actions, so it cannot quietly go empty', () => {
    const callers = clientFiles.filter(({ source }) => /from '@\/server\/actions/.test(source))
    expect(callers.length).toBeGreaterThan(40)
    expect(callers.map(({ file }) => path.relative(ROOT, file))).toEqual(
      expect.arrayContaining([
        'src/components/chat/event-proposal-card.tsx',
        'src/components/chat/measure-proposal-card.tsx',
      ]),
    )
  })

  it('has every client catch around an action reach a notice helper or rethrow', () => {
    const offenders = clientFiles.flatMap(({ file, source }) =>
      unnoticedCatches(file, source).map((at) => `${path.relative(ROOT, file)}:${at}`),
    )
    expect(offenders).toEqual([])
  })

  it('leaves the signed-out notice to the shared helper, so no caller misses an older build', () => {
    const direct = clientFiles
      .filter(({ source }) => /\bnoticeSignedOut\b/.test(source))
      .map(({ file }) => path.relative(ROOT, file))
    expect(direct).toEqual([])
  })
})

describe('the catch scan itself', () => {
  const file = path.join(SRC, 'components', 'fixture.tsx')
  const header = "import { save } from '@/server/actions/things'\n"
  const scan = (body: string): number[] => unnoticedCatches(file, header + body)

  it('flags a catch around an action that only shows its own failure', () => {
    expect(scan('async function f() {\n  try { await save() } catch { show() }\n}')).toEqual([3])
    expect(scan('save().catch(() => null)')).toEqual([2])
    expect(scan('const p = save()\np.catch(() => null)')).toEqual([3])
    expect(scan('save().catch()')).toEqual([2])
  })

  it('flags a namespace import and a default import too', () => {
    const ns = "import * as actions from '@/server/actions/things'\n"
    expect(unnoticedCatches(file, ns + 'actions.save().catch(() => 1)')).toEqual([2])
    const def = "import save from '@/server/actions/things'\n"
    expect(unnoticedCatches(file, def + 'save().catch(() => 1)')).toEqual([2])
  })

  it('passes a catch that notices, rethrows, or settles through noticeThen', () => {
    expect(scan('try { await save() } catch (e) { if (noticeActionError(e)) return }')).toEqual([])
    expect(scan('try { await save() } catch (e) { throw e }')).toEqual([])
    expect(scan('save().catch(noticeThen(null))')).toEqual([])
    expect(scan('save().catch((e) => { noticeStaleBuild(e) })')).toEqual([])
    const named = 'function report(e: unknown) { noticeActionError(e) }\nsave().catch(report)'
    expect(scan(named)).toEqual([])
    expect(scan('function report(e: unknown) { log(e) }\nsave().catch(report)')).toEqual([3])
  })

  it('flags a .then rejection handler that settles an action without a notice', () => {
    expect(scan('save().then((r) => r, () => null)')).toEqual([2])
    expect(scan('const p = save()\np.then(ok, function () { return false })')).toEqual([3])
    expect(scan('save().then(ok, noticeThen(false))')).toEqual([])
    expect(scan('save().then(ok, noticeElse(false))')).toEqual([])
    expect(scan('save().then(ok)')).toEqual([])
    expect(scan('fetch(url).then(ok, () => null)')).toEqual([])
  })

  it('flags a catch around a Promise-returning prop, with or without an action import', () => {
    const props = 'interface Props { readonly onSave: (name: string) => Promise<Result> }\n'
    const destructured =
      props + 'async function F({ onSave }: Props) {\n  try { await onSave(n) } catch { show() }\n}'
    expect(unnoticedCatches(file, destructured)).toEqual([3])
    const member =
      props + 'async function F(p: Props) {\n  try { await p.onSave(n) } catch { show() }\n}'
    expect(unnoticedCatches(file, member)).toEqual([3])
    const literal =
      'async function F(p: { remove: () => Promise<void> }) {\n  p.remove().catch(() => 1)\n}'
    expect(unnoticedCatches(file, literal)).toEqual([2])
    const noticed =
      props +
      'async function F({ onSave }: Props) {\n  try { await onSave(n) } catch (e) { noticeActionError(e) }\n}'
    expect(unnoticedCatches(file, noticed)).toEqual([])
    const inline =
      'async function F({ remove }: { remove: () => Promise<void> }) {\n  remove().catch(() => 1)\n}'
    expect(unnoticedCatches(file, inline)).toEqual([2])
    const alias = 'type RowProps = { readonly remove: () => Promise<void> }\n'
    expect(unnoticedCatches(file, alias + 'remove().catch(() => 1)')).toEqual([2])
    const plain = 'interface Props { readonly onPick: (name: string) => void }\n'
    const sync = plain + 'function F({ onPick }: Props) {\n  try { onPick(n) } catch { show() }\n}'
    expect(unnoticedCatches(file, sync)).toEqual([])
  })

  it('flags a save awaited in a transition with no catch at all', () => {
    const transition = (body: string): string =>
      'function f() {\n  startTransition(async () => {\n' + body + '\n  })\n}'
    expect(scan(transition('    const r = await save()'))).toEqual([4])
    expect(scan(transition('    await save(); await save()'))).toEqual([4, 4])
    expect(scan(transition('    await (save() as Promise<R>)!'))).toEqual([4])
    expect(scan(transition('    await (save() satisfies Promise<R>)'))).toEqual([4])
    const react = 'React.startTransition(async () => {\n  await save()\n})'
    expect(scan(react)).toEqual([3])
    const ns = "import * as actions from '@/server/actions/things'\n"
    expect(unnoticedCatches(file, ns + transition('    await actions.save()'))).toEqual([4])
    expect(scan(transition('    const r = await save().catch(noticeOrThrow)'))).toEqual([])
    expect(scan(transition('    try { await save() } catch (e) { noticeActionError(e) }'))).toEqual(
      [],
    )
    expect(scan(transition('    await load()'))).toEqual([])
    expect(scan(transition('    const later = async () => { await save() }'))).toEqual([])
    expect(scan('async function g() {\n  await save()\n}')).toEqual([])
  })

  it('leaves a transition awaiting a prop, a runner parameter or a local function to review', () => {
    const transition = (body: string): string =>
      'function f() {\n  startTransition(async () => {\n' + body + '\n  })\n}'
    const param =
      'function run(action: () => Promise<R>) {\n  startTransition(async () => {\n    await action()\n  })\n}'
    expect(unnoticedCatches(file, param)).toEqual([])
    const props = 'interface Props { readonly finish: () => Promise<boolean> }\n'
    expect(unnoticedCatches(file, props + transition('    await finish()'))).toEqual([])
    const local = 'async function keep() {\n  await save().catch(noticeOrThrow)\n}\n'
    expect(scan(local + transition('    await keep()'))).toEqual([])
  })

  it('ignores a promise that is not a prop: a hook result, a browser API, a fetch', () => {
    const controls = 'interface Controls { readonly unsubscribe: () => Promise<boolean> }\n'
    expect(unnoticedCatches(file, controls + 'sub.unsubscribe().catch(() => false)')).toEqual([])
    const fetcher =
      'async function go(request: () => Promise<Response>) {\n  try { await request() } catch {}\n}'
    expect(unnoticedCatches(file, fetcher)).toEqual([])
  })

  it('ignores catches that do not wrap an action, and type-only imports', () => {
    expect(scan('try { read() } catch { show() }')).toEqual([])
    expect(scan('fetch(url).catch(() => null)')).toEqual([])
    const typeOnly = "import type { Result } from '@/server/actions/things'\n"
    expect(unnoticedCatches(file, typeOnly + 'try { x() } catch {}')).toEqual([])
    const typeSpecifier = "import { type Result } from '@/server/actions/things'\n"
    expect(unnoticedCatches(file, typeSpecifier + 'Result().catch(() => 1)')).toEqual([])
  })
})

import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { SRC, descendants, parse, sourceFiles, type FunctionNode } from '../../support/source-scan'

// Web style rule 1: an object shape is an interface. An action's result is a
// union of interfaces (`interface Ok {..}`, `type Result = Ok | Failure`); a
// type alias whose shape is, or unions or intersects in, an object literal
// breaks it, and so does a function's inline literal return type (#369, #644).
// The same scan covers the userId-parameter core and the shared lib modules,
// whose results the actions pass on (#653), and the queries, services and
// components (#672).

const ACTIONS_DIR = path.join(SRC, 'server', 'actions')
const CORE_DIR = path.join(SRC, 'server', 'core')
const LIB_DIR = path.join(SRC, 'lib')
const QUERIES_DIR = path.join(SRC, 'server', 'queries')
const SERVICES_DIR = path.join(SRC, 'server', 'services')
const COMPONENTS_DIR = path.join(SRC, 'components')

/**
 * True when `type` is an object literal, or unions or intersects one in, seen
 * through parentheses and a `Promise<..>`. A literal nested inside a member of
 * an interface (`readonly data: { .. }`) or another type's arguments is not one.
 */
function hasObjectLiteral(type: ts.TypeNode): boolean {
  if (ts.isTypeLiteralNode(type)) return true
  if (ts.isParenthesizedTypeNode(type)) return hasObjectLiteral(type.type)
  if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) {
    return type.types.some(hasObjectLiteral)
  }
  if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
    return type.typeName.text === 'Promise' && (type.typeArguments ?? []).some(hasObjectLiteral)
  }
  return false
}

type Implemented = FunctionNode | ts.MethodDeclaration

function isImplemented(node: ts.Node): node is Implemented {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  )
}

/** The name a function is known by: its own, else the variable or property it is assigned to. */
function functionName(node: Implemented): string {
  if (node.name !== undefined) return node.name.getText()
  const { parent } = node
  const named = ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)
  return named ? parent.name.getText() : '(anonymous)'
}

/**
 * The type aliases in `source` that are, or union or intersect in, an object
 * literal, and the functions whose declared return type is or holds one.
 */
function objectShapes(file: string, source: string): readonly string[] {
  return descendants(parse(file, source)).flatMap((node) => {
    if (ts.isTypeAliasDeclaration(node)) return hasObjectLiteral(node.type) ? [node.name.text] : []
    if (isImplemented(node) && node.type !== undefined && hasObjectLiteral(node.type)) {
      return [`${functionName(node)}()`]
    }
    return []
  })
}

const actionFiles = sourceFiles(ACTIONS_DIR).filter((file) => path.dirname(file) === ACTIONS_DIR)
/** The core, lib, queries, services and components hold object shapes too (#653, #672). */
const sharedFiles = [CORE_DIR, LIB_DIR, QUERIES_DIR, SERVICES_DIR, COMPONENTS_DIR].flatMap((dir) =>
  sourceFiles(dir),
)

/** `file` under src/, with forward slashes on every platform. */
function underSrc(file: string): string {
  return path.relative(SRC, file).split(path.sep).join('/')
}

describe('action result types are interfaces', () => {
  it.each(actionFiles.map((file) => [path.basename(file), file] as const))('%s', (_name, file) => {
    expect(objectShapes(file, readFileSync(file, 'utf8'))).toEqual([])
  })

  it.each(sharedFiles.map((file) => [underSrc(file), file] as const))('%s', (_name, file) => {
    expect(objectShapes(file, readFileSync(file, 'utf8'))).toEqual([])
  })

  it('reads the core, lib, queries, services and components directories', () => {
    const scanned = sharedFiles.map(underSrc)
    expect(scanned).toContain('server/core/events.ts')
    expect(scanned).toContain('lib/google-import.ts')
    expect(scanned).toContain('lib/calendar-view.ts')
    expect(scanned.some((name) => name.startsWith('server/queries/'))).toBe(true)
    expect(scanned.some((name) => name.startsWith('server/services/'))).toBe(true)
    expect(scanned.some((name) => name.startsWith('components/'))).toBe(true)
  })

  it('sees an object literal alone and inside a union, and passes a union of names', () => {
    const source = [
      'type Failure = { error: unknown }',
      'type Result = { data: string } | Failure',
      'interface Ok { readonly data: string }',
      'type Fine = Ok | Failure',
      'type Name = string',
    ].join('\n')
    expect(objectShapes('fixture.ts', source)).toEqual(['Failure', 'Result'])
  })

  it('sees a literal in parentheses, an intersection and a Promise', () => {
    const source = [
      'type Wrapped = ({ error: unknown })',
      'type Grouped = Ok | ({ data: string } | Failure)',
      'type Joined = Ok & { extra: boolean }',
      'type Later = Promise<{ data: string } | Failure>',
    ].join('\n')
    expect(objectShapes('fixture.ts', source)).toEqual(['Wrapped', 'Grouped', 'Joined', 'Later'])
  })

  it('sees an inline literal return type on any function', () => {
    const source = [
      'async function signedIn(): Promise<{ userId: string } | Failure> { return f() }',
      'function sync(): Ok & { extra: boolean } { return f() }',
      'const arrow = (): { id: string } => f()',
      'const expression = function (): Promise<({ id: string })> { return f() }',
      'const handlers = { pick: (): { id: string } => f() }',
      'class Holder { read(): { id: string } { return f() } }',
      'run((): { id: string } => f())',
    ].join('\n')
    expect(objectShapes('fixture.ts', source)).toEqual([
      'signedIn()',
      'sync()',
      'arrow()',
      'expression()',
      'pick()',
      'read()',
      '(anonymous)()',
    ])
  })

  it('passes named returns and literals nested in a member or a type argument', () => {
    const source = [
      'interface Done { readonly data: { readonly id: string } }',
      'type Rows = readonly Row[]',
      'type Some = Result<{ count: number }>',
      'async function named(): Promise<Done | Failure> { return f() }',
      'function plain(): string { return f() }',
      'function inferred() { return { id: 1 } }',
      'function nested(): Promise<Result<{ count: number }>> { return f() }',
    ].join('\n')
    expect(objectShapes('fixture.ts', source)).toEqual([])
  })
})

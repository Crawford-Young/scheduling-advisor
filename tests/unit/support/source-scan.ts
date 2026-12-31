import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

// Shared by the source-scanning boundary tests (server-core-boundary.test.ts,
// gear-privacy.test.ts, event-templates-privacy.test.ts): reading a module's syntax tree, the specifiers it
// imports and the source files those resolve to. Not a test file itself.

export const ROOT = path.resolve(__dirname, '../../..')
export const SRC = path.join(ROOT, 'src')

/** Every kind of source `allowJs` lets the build compile: .ts .tsx .js .jsx .mjs .cjs .mts .cts. */
export const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/
export const TEST_FILE = /\.test\.(?:[cm]?[jt]s|[jt]sx)$/
const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'] as const
/** A TypeScript source may name its sibling by the file it compiles to. */
const JS_EXTENSION = /\.(?:m?js|jsx)$/
/** Stands for the part of a dynamic import's specifier that is not literal text. */
export const WILDCARD = '*'

/** Cross-user, Cy and MCP files the owner-only privacy scans must be seen to read, so they cannot quietly go empty. */
export const MUST_BE_SCANNED = [
  'src/app/(app)/u/[username]/page.tsx',
  'src/app/api/chat/route.ts',
  'src/server/chat-turn.ts',
  'src/server/chat-turn-answer.ts',
  'src/server/chat-turn-inputs.ts',
  'src/server/chat-turn-run.ts',
  'src/lib/chat/context-builder.ts',
  'src/lib/chat/system-prompt.ts',
  'src/lib/chat/tools.ts',
  'src/lib/mcp/untrusted-content.ts',
  'src/server/actions/chat-mutations.ts',
  'src/server/actions/conversations.ts',
  'src/server/actions/friends.ts',
  'src/server/actions/profile.ts',
  'src/server/actions/search.ts',
  'src/server/api-v1/friend-week.ts',
  'src/server/core/app-friends.ts',
  'src/server/core/app-reads.ts',
  'src/server/core/events.ts',
  'src/server/core/friends.ts',
  'src/server/core/read-rows.ts',
  'src/server/core/reads.ts',
  'src/server/mcp/read-tools.ts',
  'src/server/mcp/server.ts',
  'src/server/queries/conversations.ts',
  'src/server/queries/friends.ts',
  'src/server/queries/profile.ts',
] as const

export function parse(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
}

export function descendants(node: ts.Node): ts.Node[] {
  const nodes: ts.Node[] = []
  const visit = (child: ts.Node): void => {
    nodes.push(child)
    child.forEachChild(visit)
  }
  node.forEachChild(visit)
  return nodes
}

/**
 * The specifier of a dynamic `import(...)` or `require(...)`, else null. A
 * part that is not literal text (a `${...}` or a whole variable) reads as `*`.
 */
export function dynamicSpecifier(node: ts.Node): string | null {
  if (!ts.isCallExpression(node)) return null
  const callee = node.expression
  const isImport = callee.kind === ts.SyntaxKind.ImportKeyword
  if (!isImport && !(ts.isIdentifier(callee) && callee.text === 'require')) return null
  const argument = node.arguments[0]
  if (argument === undefined) return null
  if (ts.isStringLiteralLike(argument)) return argument.text
  if (!ts.isTemplateExpression(argument)) return WILDCARD
  return argument.head.text + argument.templateSpans.map((s) => WILDCARD + s.literal.text).join('')
}

/** The specifier of a static import or re-export that survives compilation, else null. */
export function staticSpecifier(node: ts.Node): string | null {
  if (ts.isImportDeclaration(node)) {
    return node.importClause?.isTypeOnly === true ? null : moduleText(node.moduleSpecifier)
  }
  if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
    return node.isTypeOnly ? null : moduleText(node.moduleSpecifier)
  }
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    return node.isTypeOnly ? null : moduleText(node.moduleReference.expression)
  }
  return null
}

export function moduleText(specifier: ts.Expression): string | null {
  return ts.isStringLiteralLike(specifier) ? specifier.text : null
}

/** True for a dynamic import whose target the scan cannot narrow at all. */
export const isOpaque = (specifier: string): boolean => specifier.startsWith(WILDCARD)

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The source files a specifier can load. One file for a plain specifier; for
 * an interpolated template (`*`), every file the bundler would include for it.
 */
export function resolveSpecifier(fromFile: string, specifier: string): string[] {
  let base: string
  if (specifier.startsWith('@/')) base = path.join(SRC, specifier.slice(2))
  else if (specifier.startsWith('.')) base = path.resolve(path.dirname(fromFile), specifier)
  else return []
  if (base.includes(WILDCARD)) {
    // A template may end in `.js` and still name a `.ts` file, as a plain specifier can.
    const shape = base.replace(JS_EXTENSION, '').split(WILDCARD).map(escapeRegExp).join('.*')
    const pattern = new RegExp(`^${shape}(?:\\.tsx?|/index\\.tsx?)?$`)
    return allFiles.filter((file) => pattern.test(file))
  }
  const candidates = RESOLVE_SUFFIXES.map((suffix) => base + suffix)
  if (JS_EXTENSION.test(base)) {
    const stem = base.replace(JS_EXTENSION, '')
    candidates.push(`${stem}.ts`, `${stem}.tsx`)
  }
  const found = candidates.find((file) => SOURCE_FILE.test(file) && existsSync(file))
  return found === undefined ? [] : [found]
}

export function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === kind)
}

export type FunctionNode = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction

export function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && SOURCE_FILE.test(entry.name))
    .filter((entry) => !TEST_FILE.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
}

export const allFiles = sourceFiles(SRC)

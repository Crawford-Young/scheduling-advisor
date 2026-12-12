import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

// The feedback screenshot skips any element carrying `data-feedback-widget`
// (the library's FEEDBACK_WIDGET_ATTR). Avatars load cross-origin images the CSP's
// connect-src refuses, so every `AvatarImage` in src must carry the marker, or a
// report taken on that page logs a CSP error and captures a blank image
// (docs/agents/hosting-and-errors.md, #673).

const SRC = path.resolve(__dirname, '../../src')
const MARKER = 'data-feedback-widget'
const MARKER_CONSTANT = 'FEEDBACK_WIDGET_ATTR'

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(full)
    return /\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name) ? [full] : []
  })
}

function unmarkedAvatarImages(file: string): string[] {
  const text = readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
      if (node.tagName.getText(sf) === 'AvatarImage') {
        const attributes = node.attributes.getText(sf)
        const marked = attributes.includes(MARKER) || attributes.includes(MARKER_CONSTANT)
        if (!marked) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
          found.push(`${path.relative(SRC, file)}:${line + 1}`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

describe('feedback screenshot avatar marker', () => {
  it('marks every AvatarImage in src so the capture skips it', () => {
    const files = sourceFiles(SRC)
    expect(files.length).toBeGreaterThan(0)
    expect(files.flatMap(unmarkedAvatarImages)).toEqual([])
  })
})

import { readFileSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { SRC, parse, sourceFiles } from '../../support/source-scan'

// Web style rule 1: an object shape is an interface. An action's result is a
// union of interfaces (`interface Ok {..}`, `type Result = Ok | Failure`); a
// type alias whose shape is, or unions in, an object literal breaks it (#369).

const ACTIONS_DIR = path.join(SRC, 'server', 'actions')

/**
 * Actions that still declare one, to be converted (a debt issue names them).
 * The list only shrinks: a file here that no longer has one fails the test.
 */
const NOT_YET_CONVERTED: ReadonlySet<string> = new Set([
  'day-reflection.ts',
  'event-bulk.ts',
  'event-templates.ts',
  'event-ttl.ts',
  'first-run.ts',
  'friends.ts',
  'gear.ts',
  'goal-links.ts',
  'goals.ts',
  'measures.ts',
  'oauth-connections.ts',
  'oauth-consent.ts',
  'profile.ts',
  'promotions.ts',
  'search.ts',
  'sharing-setup.ts',
])

/** The names of the top-level aliases in `source` that are, or union in, an object literal. */
function objectAliases(file: string, source: string): readonly string[] {
  return parse(file, source)
    .statements.filter(ts.isTypeAliasDeclaration)
    .filter(({ type }) => {
      const members = ts.isUnionTypeNode(type) ? type.types : [type]
      return members.some((member) => ts.isTypeLiteralNode(member))
    })
    .map((alias) => alias.name.text)
}

const actionFiles = sourceFiles(ACTIONS_DIR).filter((file) => path.dirname(file) === ACTIONS_DIR)

describe('action result types are interfaces', () => {
  it.each(actionFiles.map((file) => [path.basename(file), file] as const))('%s', (name, file) => {
    const found = objectAliases(file, readFileSync(file, 'utf8'))
    if (NOT_YET_CONVERTED.has(name)) expect(found).not.toEqual([])
    else expect(found).toEqual([])
  })

  it('sees an object literal alone and inside a union, and passes a union of names', () => {
    const source = [
      'type Failure = { error: unknown }',
      'type Result = { data: string } | Failure',
      'interface Ok { readonly data: string }',
      'type Fine = Ok | Failure',
      'type Name = string',
    ].join('\n')
    expect(objectAliases('fixture.ts', source)).toEqual(['Failure', 'Result'])
  })
})

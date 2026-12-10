import { describe, expect, it } from 'vitest'
import { MCP_SCOPES } from '@/server/mcp/actor'
import { SCOPE_COPY, scopeCopyOf } from './scope-copy'

describe('scope copy', () => {
  it('has plain words for every MCP scope, in canonical order', () => {
    expect(SCOPE_COPY.map(({ scope }) => scope)).toEqual([...MCP_SCOPES])
  })

  it('answers the given scopes in canonical order and drops unknown names', () => {
    const titles = scopeCopyOf(['cybond.checkins', 'admin', 'cybond.read']).map(
      ({ title }) => title,
    )
    expect(titles).toEqual(['See your calendar.', 'Log check-ins and day ratings.'])
    expect(scopeCopyOf([])).toEqual([])
  })
})

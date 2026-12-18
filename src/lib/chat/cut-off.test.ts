import { describe, expect, it } from 'vitest'
import {
  CUT_OFF_METADATA,
  CUT_OFF_NOTE,
  CUT_OFF_ROLE,
  isCutOffMessage,
  shownCutOffs,
} from './cut-off'

// #894 ruling: a turn cut by its deadline is stored as a cut-off marker row.
describe('the cut-off marker (#894)', () => {
  it('is a role of its own, never a turn role the model is sent', () => {
    expect(CUT_OFF_ROLE).not.toBe('user')
    expect(CUT_OFF_ROLE).not.toBe('assistant')
  })

  it('reads as plain text from our own code', () => {
    expect(CUT_OFF_NOTE).toBe('Cy was cut off.')
  })

  it('isCutOffMessage knows a message by its cut-off metadata only', () => {
    expect(isCutOffMessage({ metadata: CUT_OFF_METADATA })).toBe(true)
    expect(isCutOffMessage({ metadata: { cutOff: false } })).toBe(false)
    expect(isCutOffMessage({ metadata: 'cutOff' })).toBe(false)
    expect(isCutOffMessage({ metadata: null })).toBe(false)
    expect(isCutOffMessage({})).toBe(false)
  })
})

describe('shownCutOffs (#894)', () => {
  const row = (id: string, role: string): { readonly id: string; readonly role: string } => ({
    id,
    role,
  })

  it('keeps a marker that ends the history: the question is still unanswered', () => {
    const rows = [row('q', 'user'), row('m', CUT_OFF_ROLE)]
    expect(shownCutOffs(rows)).toEqual(rows)
  })

  it('keeps a marker followed by a new question: that turn was never answered', () => {
    const rows = [
      row('q1', 'user'),
      row('m', CUT_OFF_ROLE),
      row('q2', 'user'),
      row('a', 'assistant'),
    ]
    expect(shownCutOffs(rows)).toEqual(rows)
  })

  it('drops a marker a Retry answered', () => {
    const rows = [row('q', 'user'), row('m', CUT_OFF_ROLE), row('a', 'assistant')]
    expect(shownCutOffs(rows)).toEqual([row('q', 'user'), row('a', 'assistant')])
  })

  it('keeps one marker for a turn cut off more than once', () => {
    const rows = [row('q', 'user'), row('m1', CUT_OFF_ROLE), row('m2', CUT_OFF_ROLE)]
    expect(shownCutOffs(rows)).toEqual([row('q', 'user'), row('m2', CUT_OFF_ROLE)])
  })

  it('leaves a history with no marker as it is', () => {
    const rows = [row('q', 'user'), row('a', 'assistant')]
    expect(shownCutOffs(rows)).toEqual(rows)
    expect(shownCutOffs([])).toEqual([])
  })
})

import { describe, expect, it } from 'vitest'

import { MAX_DISPLAYED_NAME_LENGTH, UNNAMED_CLIENT, displayClientName } from './oauth-client-name'

// §11 "Phishing client names": a client chooses its own name (DCR body, CIMD
// document), so the consent screen shows it cleaned and capped, never as is.

describe('displayClientName (phishing names)', () => {
  it.each([
    ['X” to Cybond? Signed in as “@boss', 'X to Cybond? Signed in as @boss'],
    ['Cybond" (verified). "It', 'Cybond (verified). It'],
    ['«A» „B‟ ＂C＂ 「D」 ″E″ ״F״', 'A B C D E F'],
    ["Two'' singles’’", "Two' singles’"],
    ['”“', UNNAMED_CLIENT],
  ])('cannot close the quotation marks it is shown in: %s', (raw, shown) => {
    expect(displayClientName(raw)).toBe(shown)
  })

  it.each(["Maya's planner", 'Maya’s planner'])('keeps an apostrophe: %s', (name) => {
    expect(displayClientName(name)).toBe(name)
  })

  it('keeps an ordinary name', () => {
    expect(displayClientName('Claude')).toBe('Claude')
  })

  it('strips right-to-left overrides that would reverse what the user reads', () => {
    // With the override the name would render as "Safeexe.file".
    expect(displayClientName('Safe‮elif.exe‬')).toBe('Safeelif.exe')
  })

  it.each([
    ['bidi isolates', 'A⁦B⁩C', 'ABC'],
    ['left-to-right and right-to-left marks', 'A‎B‏C', 'ABC'],
    ['zero-width joiners and spaces', 'Cy​bo‌n‍d﻿', 'Cybond'],
    ['C0 controls', 'A\u0000B\u0007C', 'ABC'],
    ['C1 controls', 'A\u0085B\u009BC', 'ABC'],
    ['DEL', 'A\u007FB', 'AB'],
  ])('strips %s', (_name, raw, shown) => {
    expect(displayClientName(raw)).toBe(shown)
  })

  it('collapses newlines, tabs and runs of spaces to one space and trims', () => {
    expect(displayClientName('  My\n\napp\t  here   ')).toBe('My app here')
  })

  it('caps a long name with an ellipsis, counting characters not UTF-16 units', () => {
    const shown = displayClientName('😀'.repeat(MAX_DISPLAYED_NAME_LENGTH + 10))
    expect(Array.from(shown)).toHaveLength(MAX_DISPLAYED_NAME_LENGTH + 1)
    expect(shown.endsWith('…')).toBe(true)
  })

  it('leaves a name of exactly the cap alone', () => {
    const name = 'a'.repeat(MAX_DISPLAYED_NAME_LENGTH)
    expect(displayClientName(name)).toBe(name)
  })

  it('caps at 40 characters', () => {
    expect(MAX_DISPLAYED_NAME_LENGTH).toBe(40)
  })

  it.each(['', '   ', '‮​\u0000'])('names an app with no visible name %j', (raw) => {
    expect(displayClientName(raw)).toBe(UNNAMED_CLIENT)
  })

  it('calls a nameless app an unnamed app', () => {
    expect(UNNAMED_CLIENT).toBe('Unnamed app')
  })
})

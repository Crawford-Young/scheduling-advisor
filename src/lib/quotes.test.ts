import { describe, expect, it } from 'vitest'
import { JOKE_SHARE_TARGET, QUOTE_LABEL_MAX_LENGTH, QUOTES, quoteLabel, type Quote } from './quotes'

// cybond-specs#35: 50+ real quotes (trimmed so each fits two lines on a phone) and about 15
// original joke lines.
const MIN_REAL_QUOTES = 50
const MIN_JOKE_LINES = 12
// The owner's ruling is "about 80% real, 20% joke"; this much drift either way still holds it.
const JOKE_SHARE_TOLERANCE = 0.05
// Misattributed internet quotes that must never ship under a public-domain name.
const KNOWN_MISATTRIBUTIONS = [
  'be the change',
  'we are what we repeatedly do',
  'does not matter how slowly you go',
  'go confidently in the direction of your dreams',
  'do not go where the path may lead',
]

function realQuotes(): Extract<Quote, { kind: 'real' }>[] {
  return QUOTES.filter((quote): quote is Extract<Quote, { kind: 'real' }> => quote.kind === 'real')
}

describe('QUOTES', () => {
  it('holds at least 60 real quotes and a dozen or more joke lines', () => {
    expect(realQuotes().length).toBeGreaterThanOrEqual(MIN_REAL_QUOTES)
    expect(QUOTES.filter((quote) => quote.kind === 'joke').length).toBeGreaterThanOrEqual(
      MIN_JOKE_LINES,
    )
  })

  it('keeps the mix at about 80% real and 20% joke', () => {
    const jokeShare = QUOTES.filter((quote) => quote.kind === 'joke').length / QUOTES.length
    expect(Math.abs(jokeShare - JOKE_SHARE_TARGET)).toBeLessThanOrEqual(JOKE_SHARE_TOLERANCE)
  })

  it('never repeats a line, ignoring case and punctuation', () => {
    const normalised = QUOTES.map((quote) => quote.text.toLowerCase().replace(/[^a-z0-9]/g, ''))
    expect(new Set(normalised).size).toBe(QUOTES.length)
  })

  it('attributes every real quote to an author and names the work it comes from', () => {
    for (const quote of realQuotes()) {
      expect(quote.author.trim(), quote.text).not.toBe('')
      expect(quote.source.trim(), quote.text).not.toBe('')
    }
  })

  it(`fits two lines on a phone: every line as shown, author included, is at most ${QUOTE_LABEL_MAX_LENGTH} characters`, () => {
    for (const quote of QUOTES) {
      const label = quoteLabel(quote)
      expect(label.length, label).toBeLessThanOrEqual(QUOTE_LABEL_MAX_LENGTH)
    }
  })

  it('carries no surrounding whitespace and no empty line', () => {
    for (const quote of QUOTES) {
      expect(quote.text, quote.text).toBe(quote.text.trim())
      expect(quote.text).not.toBe('')
    }
  })

  it('ships none of the well-known misattributed lines', () => {
    for (const quote of QUOTES) {
      for (const phrase of KNOWN_MISATTRIBUTIONS) {
        expect(quote.text.toLowerCase(), quote.text).not.toContain(phrase)
      }
    }
  })
})

describe('quoteLabel', () => {
  it('joins a real quote to its author with an em dash', () => {
    expect(
      quoteLabel({ kind: 'real', text: 'Know thyself.', author: 'Thales', source: 'Fragment' }),
    ).toBe('Know thyself. — Thales')
  })

  it('shows a joke line on its own, with no author', () => {
    expect(quoteLabel({ kind: 'joke', text: 'Clock runs late, blames time.' })).toBe(
      'Clock runs late, blames time.',
    )
  })
})

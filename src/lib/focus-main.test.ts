import { afterEach, describe, expect, it } from 'vitest'
import { focusMain } from './focus-main'

afterEach(() => document.body.replaceChildren())

describe('focusMain', () => {
  it('focuses main without putting it in the tab order', () => {
    document.body.innerHTML = '<main></main>'
    focusMain()
    expect(document.activeElement).toBe(document.querySelector('main'))
    expect(document.querySelector('main')).toHaveAttribute('tabindex', '-1')
  })

  it('keeps a tab index the page chose, and does nothing without a main', () => {
    focusMain()
    document.body.innerHTML = '<main tabindex="0"></main>'
    focusMain()
    expect(document.querySelector('main')).toHaveAttribute('tabindex', '0')
  })
})

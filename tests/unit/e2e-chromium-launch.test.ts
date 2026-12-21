import { describe, it, expect } from 'vitest'
import { chromiumLaunchOptions } from '../e2e/support/chromium-launch'

/**
 * PW_CHROMIUM_EXECUTABLE is an opt-in local override. Unset (or blank, as CI
 * leaves it) must add nothing, so CI launches Playwright's own browser.
 */
describe('chromiumLaunchOptions', () => {
  it('adds nothing when the variable is unset', () => {
    expect(chromiumLaunchOptions({})).toEqual({})
  })

  it('adds nothing when the variable is empty or blank', () => {
    expect(chromiumLaunchOptions({ PW_CHROMIUM_EXECUTABLE: '' })).toEqual({})
    expect(chromiumLaunchOptions({ PW_CHROMIUM_EXECUTABLE: '  ' })).toEqual({})
  })

  it('sets the executable path when the variable names one', () => {
    expect(chromiumLaunchOptions({ PW_CHROMIUM_EXECUTABLE: '/opt/chrome/chrome' })).toEqual({
      executablePath: '/opt/chrome/chrome',
    })
  })
})

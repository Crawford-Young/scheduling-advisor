import { describe, expect, it } from 'vitest'
import {
  SHELL_BOTTOM_PADDING_CLASS,
  STICKY_BAR_BLEED_CLASS,
  STICKY_BAR_FAB_CLEARANCE_CLASS,
} from './shell-padding'

describe('the (app) shell bottom padding and the sticky bar that cancels it', () => {
  it('pads the shell by 24 units from md', () => {
    expect(SHELL_BOTTOM_PADDING_CLASS).toBe('md:pb-24')
  })

  it('cancels the content padding below it: p-4, sm:p-6, then the md bottom padding', () => {
    expect(STICKY_BAR_BLEED_CLASS).toBe('-mb-4 sm:-mb-6 md:-mb-24')
  })

  it('cancels exactly the amount the shell adds from md', () => {
    const padding = /pb-(\d+)/.exec(SHELL_BOTTOM_PADDING_CLASS)?.[1]
    expect(STICKY_BAR_BLEED_CLASS).toContain(`md:-mb-${padding}`)
    expect(STICKY_BAR_FAB_CLEARANCE_CLASS).toBe(`md:mt-${padding}`)
  })
})

import { describe, expect, it } from 'vitest'
import { DIALOG_GUTTER_CLASS } from './dialog-gutter'

describe('DIALOG_GUTTER_CLASS', () => {
  it('keeps a 16px gutter each side on phones and the library max-w-lg from sm up', () => {
    expect(DIALOG_GUTTER_CLASS.split(' ')).toEqual(['max-w-[calc(100vw-2rem)]', 'sm:max-w-lg'])
  })
})

// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { hashRecoveryCode, newRecoveryCodes } from '@/server/mfa/recovery-code'

describe('recovery codes', () => {
  it('come ten at a time, each 80 random bits, in groups that can be read out', () => {
    const codes = newRecoveryCodes()
    expect(new Set(codes).size).toBe(10)
    for (const code of codes) expect(code).toMatch(/^[A-Z2-7]{4}(?:-[A-Z2-7]{4}){3}$/)
  })

  it('are looked up as typed by hand: any case, any spacing', () => {
    const stored = hashRecoveryCode('ada', 'ABCD-EFGH-2345-MNOP')
    expect(stored).toMatch(/^[0-9a-f]{64}$/)
    expect(hashRecoveryCode('ada', ' abcd efgh2345-mnop ')).toBe(stored)
  })

  it('are never looked up when they cannot be one', () => {
    for (const typed of ['', 'ABCD-EFGH', 'ABCD-EFGH-2345-MNO1', 'ABCD-EFGH-2345-MNOPQ']) {
      expect(hashRecoveryCode('ada', typed)).toBeNull()
    }
  })

  it('open one account only', () => {
    const [code = ''] = newRecoveryCodes()
    expect(hashRecoveryCode('ada', code)).not.toBe(hashRecoveryCode('grace', code))
  })
})

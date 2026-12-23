import {
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
} from '@simplewebauthn/browser'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { answerWithPasskey, makePasskey } from './passkey-browser'

vi.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: vi.fn(),
  startAuthentication: vi.fn(),
  startRegistration: vi.fn(),
}))

const named = (name: string): Error => Object.assign(new Error('raw browser text'), { name })
type Options = Parameters<typeof makePasskey>[0]
const OPTIONS = { challenge: 'abc' } as Options

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(browserSupportsWebAuthn).mockReturnValue(true)
})

describe('the device half of a passkey', () => {
  it('hands over what the device answered', async () => {
    vi.mocked(startAuthentication).mockResolvedValue({ id: 'a' } as never)
    vi.mocked(startRegistration).mockResolvedValue({ id: 'b' } as never)
    await expect(answerWithPasskey(OPTIONS)).resolves.toEqual({ answer: { id: 'a' } })
    await expect(makePasskey(OPTIONS)).resolves.toEqual({ answer: { id: 'b' } })
    expect(startAuthentication).toHaveBeenCalledWith({ optionsJSON: OPTIONS })
    expect(startRegistration).toHaveBeenCalledWith({ optionsJSON: OPTIONS })
  })

  it('says a closed prompt in our words, never the browser ones', async () => {
    vi.mocked(startAuthentication).mockRejectedValue(named('NotAllowedError'))
    vi.mocked(startRegistration).mockRejectedValue('not even an error')
    await expect(answerWithPasskey(OPTIONS)).resolves.toEqual({
      error: 'No passkey was used. Try again when you are ready.',
    })
    await expect(makePasskey(OPTIONS)).resolves.toEqual({
      error: 'No passkey was added. Try again when you are ready.',
    })
  })

  it('does not blame the person when the browser has no passkeys', async () => {
    vi.mocked(browserSupportsWebAuthn).mockReturnValue(false)
    const error = "This browser can't use passkeys. Try another browser, or another way in."
    await expect(answerWithPasskey(OPTIONS)).resolves.toEqual({ error })
    await expect(makePasskey(OPTIONS)).resolves.toEqual({ error })
    expect(startAuthentication).not.toHaveBeenCalled()
    expect(startRegistration).not.toHaveBeenCalled()
  })

  it('says when this device has one already', async () => {
    vi.mocked(startRegistration).mockRejectedValue(named('InvalidStateError'))
    await expect(makePasskey(OPTIONS)).resolves.toEqual({
      error: 'This device already has a passkey for your account.',
    })
  })
})

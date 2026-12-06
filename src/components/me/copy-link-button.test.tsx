import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CopyLinkButton } from './copy-link-button'

const toastSuccess = vi.fn()
const toastError = vi.fn()

vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: {
    success: (...a: unknown[]) => toastSuccess(...a),
    error: (...a: unknown[]) => toastError(...a),
  },
}))

const URL = 'https://cybond.crawfordyoung.dev/u/maya_4821'
const writeText = vi.fn()

beforeEach(() => {
  toastSuccess.mockReset()
  toastError.mockReset()
  writeText.mockReset().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  })
})

afterEach(() => {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
})

describe('CopyLinkButton', () => {
  it('copies the full profile URL and confirms it', async () => {
    const user = userEvent.setup()
    render(<CopyLinkButton url={URL} />)
    // userEvent installs its own clipboard on setup; put the spy back.
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    await user.click(screen.getByRole('button', { name: 'Copy link' }))
    expect(writeText).toHaveBeenCalledWith(URL)
    expect(toastSuccess).toHaveBeenCalledWith('Profile link copied.')
    expect(toastError).not.toHaveBeenCalled()
  })

  it('says so when the browser refuses the copy', async () => {
    const user = userEvent.setup()
    writeText.mockRejectedValue(new Error('denied'))
    render(<CopyLinkButton url={URL} />)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    await user.click(screen.getByRole('button', { name: 'Copy link' }))
    expect(toastError).toHaveBeenCalledWith(`Could not copy. Your link: ${URL}`)
    expect(toastSuccess).not.toHaveBeenCalled()
  })

  it('says so when there is no clipboard at all (an insecure context)', async () => {
    const user = userEvent.setup()
    render(<CopyLinkButton url={URL} />)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    await user.click(screen.getByRole('button', { name: 'Copy link' }))
    expect(toastError).toHaveBeenCalledWith(`Could not copy. Your link: ${URL}`)
  })

  it('is a 44px target', () => {
    render(<CopyLinkButton url={URL} />)
    expect(screen.getByRole('button', { name: 'Copy link' }).className.split(/\s+/)).toContain(
      'h-11',
    )
  })
})

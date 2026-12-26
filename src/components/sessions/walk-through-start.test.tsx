import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { NO_TOKENS_ERROR } from '@/lib/day-check-in'
import { startSessionWalk } from '@/server/actions/session-walk'
import { WalkThroughStart } from './walk-through-start'

const push = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push }),
}))
vi.mock('@/server/actions/session-walk', () => ({ startSessionWalk: vi.fn() }))
const noticeMock = vi.hoisted(() => vi.fn<(error: unknown) => boolean>())
vi.mock('@/lib/signed-out-notice', () => ({ noticeSignedOut: noticeMock }))

const startMock = vi.mocked(startSessionWalk)
const EVENT = '11111111-1111-4111-8111-111111111111'
const button = (): HTMLElement => screen.getByRole('button', { name: 'Walk me through it' })

beforeEach(() => {
  push.mockReset()
  startMock.mockReset().mockResolvedValue({ data: { id: 'chat-1' } })
  noticeMock.mockReset().mockReturnValue(false)
})
afterEach(() => {
  document.documentElement.classList.remove('dark')
})

describe('WalkThroughStart', () => {
  it('opens the chat tied to this session, with a first line ready to send', async () => {
    render(<WalkThroughStart eventId={EVENT} />)
    expect(startMock).not.toHaveBeenCalled()
    fireEvent.click(button())
    await waitFor(() => expect(push).toHaveBeenCalledExactlyOnceWith('/chat/chat-1?seed=session'))
    expect(startMock).toHaveBeenCalledExactlyOnceWith(EVENT)
  })

  it('starts one chat however often it is pressed', async () => {
    let land: (value: { data: { id: string } }) => void = () => undefined
    startMock.mockReturnValue(new Promise((resolve) => (land = resolve)))
    render(<WalkThroughStart eventId={EVENT} />)
    fireEvent.click(button())
    fireEvent.click(button())
    land({ data: { id: 'chat-1' } })
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1))
    expect(startMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['the reason a session was refused', 'This session is already checked in.', null],
    [
      'that there are no tokens left',
      NO_TOKENS_ERROR,
      "You're out of tokens. You can still check in on this page.",
    ],
  ])('says %s and stays put', async (_, error, shown) => {
    startMock.mockResolvedValue({ error })
    render(<WalkThroughStart eventId={EVENT} />)
    fireEvent.click(button())
    expect(await screen.findByRole('alert')).toHaveTextContent(shown ?? error)
    expect(push).not.toHaveBeenCalled()
  })

  it('says a failed start plainly, and a second try can work', async () => {
    startMock.mockRejectedValueOnce(new Error('network down'))
    render(<WalkThroughStart eventId={EVENT} />)
    fireEvent.click(button())
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not start the chat. Try again.',
    )
    fireEvent.click(button())
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('adds no second line when the shared notice already said it', async () => {
    noticeMock.mockReturnValue(true)
    startMock.mockRejectedValue(new Error('signed out'))
    render(<WalkThroughStart eventId={EVENT} />)
    fireEvent.click(button())
    await waitFor(() => expect(noticeMock).toHaveBeenCalled())
    await waitFor(() => expect(button()).toBeEnabled())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(push).not.toHaveBeenCalled()
  })

  it.each(['light', 'dark'])('has no axe violations, with an error too (%s)', async (theme) => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    startMock.mockResolvedValue({ error: 'Too many requests' })
    render(
      <main>
        <WalkThroughStart eventId={EVENT} />
      </main>,
    )
    expect(await axe(document.body)).toHaveNoViolations()
    fireEvent.click(button())
    await screen.findByRole('alert')
    expect(await axe(document.body)).toHaveNoViolations()
  })
})

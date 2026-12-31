import type { ReactElement } from 'react'
import { render, screen, userEvent } from '@testing-library/react-native'
import { AccessibilityInfo } from 'react-native'
import { useReducedMotion } from 'react-native-reanimated'
import { SessionDone, type SessionDoneProps } from './SessionDone'
import { inScreen } from './testing'

// Its native half is missing in Jest.
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: jest.requireActual<typeof import('react-native')>('react-native').View },
  useReducedMotion: jest.fn(),
}))

const WAITING = 'Saved on this phone. It will be sent as soon as it can be.'
const onClose = jest.fn()

function done(props: Partial<SessionDoneProps>): ReactElement {
  return inScreen(
    <SessionDone
      answer="did"
      progress={{ text: '2 of 3 this week', segments: 3, filled: 2 }}
      again={{ text: 'The next one is on Thursday at 5:30 PM.', day: 'Thu' }}
      next={{ title: 'Read a chapter', timeText: '7:15 PM', icon: 'repeat' }}
      delivery="sent"
      onClose={onClose}
      {...props}
    />,
  )
}

async function show(props: Partial<SessionDoneProps> = {}): Promise<void> {
  await render(done(props))
}

function confetti(): number {
  return screen.queryAllByTestId('confetti', { includeHiddenElements: true }).length
}

function circles(state: 'filled' | 'open'): number {
  return screen.queryAllByTestId(`circle-${state}`, { includeHiddenElements: true }).length
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(useReducedMotion).mockReturnValue(false)
})

describe('SessionDone', () => {
  it('counts the week in words and circles, and names what is next', async () => {
    await show()

    expect(screen.getByRole('header', { name: "That's 2 of 3" })).toBeOnTheScreen()
    expect(circles('filled')).toBe(2)
    expect(circles('open')).toBe(1)
    expect(screen.getByLabelText('Next, Read a chapter, 7:15 PM')).toBeOnTheScreen()
    expect(screen.getByText('The next one is on Thursday at 5:30 PM.')).toBeOnTheScreen()
    expect(screen.getByText('Thu', { includeHiddenElements: true })).toBeOnTheScreen()
  })

  it('leaves the circles out for a target too large to draw', async () => {
    await show({ progress: { text: '4 of 9 this week', segments: null, filled: 4 } })

    expect(screen.getByRole('header', { name: "That's 4 of 9" })).toBeOnTheScreen()
    expect(circles('filled') + circles('open')).toBe(0)
  })

  it('has a plain line without a weekly count, and nothing for no next', async () => {
    await show({ progress: null, again: null, next: null })

    expect(screen.getByRole('header', { name: "That's done" })).toBeOnTheScreen()
    expect(screen.queryByText('Next')).toBeNull()
  })

  it('does not celebrate a session that was skipped', async () => {
    await show({ answer: 'didnt' })

    expect(screen.getByRole('header', { name: 'Checked in' })).toBeOnTheScreen()
    expect(screen.getByText('2 of 3 this week')).toBeOnTheScreen()
    expect(confetti()).toBe(0)

    await show({ answer: 'didnt', progress: null })
    expect(screen.queryByText('2 of 3 this week')).toBeNull()
  })

  it('says where the check-in is', async () => {
    await show()
    expect(screen.getByText('Your check-in is saved.')).toBeOnTheScreen()

    await show({ delivery: 'waiting' })
    expect(screen.getByText(WAITING)).toBeOnTheScreen()
    expect(screen.queryByText('Your check-in is saved.')).toBeNull()

    await show({ keptNewer: true })
    expect(screen.getByText(/^This event already had a newer check-in/)).toBeOnTheScreen()
  })

  it('says aloud on an iPhone, too, that a waiting check-in was sent', async () => {
    const announce = jest
      .spyOn(AccessibilityInfo, 'announceForAccessibilityWithOptions')
      .mockClear()
    announce.mockImplementation(() => undefined)
    await show({ delivery: 'waiting' })
    expect(announce).toHaveBeenLastCalledWith(WAITING, { queue: true })

    await screen.rerender(done({ delivery: 'sent' }))

    expect(announce).toHaveBeenLastCalledWith('Your check-in is saved.', { queue: true })
    expect(announce).toHaveBeenCalledTimes(2)
  })

  it('has a little confetti, hidden from the screen reader and from touches', async () => {
    await show()

    expect(confetti()).toBe(1)
    expect(screen.queryByTestId('confetti')).toBeNull()
    expect(
      screen.getByTestId('confetti', { includeHiddenElements: true }).props.pointerEvents,
    ).toBe('none')
  })

  it('has none with reduced motion', async () => {
    jest.mocked(useReducedMotion).mockReturnValue(true)

    await show()

    expect(confetti()).toBe(0)
  })

  it('goes back to Today', async () => {
    await show()

    await userEvent.press(screen.getByRole('button', { name: 'Back to Today' }))

    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

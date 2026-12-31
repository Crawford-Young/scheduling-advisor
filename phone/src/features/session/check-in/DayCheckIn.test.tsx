import { fireEvent, screen, userEvent } from '@testing-library/react-native'
import { AccessibilityInfo, Alert } from 'react-native'
import { DayCheckIn, type DayCheckInProps } from './DayCheckIn'
import { renderScreen, TAP, TAP_MS } from './testing'

const user = userEvent.setup()
const onSave = jest.fn<Promise<void>, Parameters<DayCheckInProps['onSave']>>()
const onBack = jest.fn()

async function show(props: Partial<DayCheckInProps> = {}): Promise<void> {
  await renderScreen(
    <DayCheckIn
      title="Read a chapter"
      saved={null}
      nowMs={() => TAP_MS}
      onSave={onSave}
      onBack={onBack}
      {...props}
    />,
  )
}

async function save(): Promise<void> {
  await user.press(screen.getByRole('button', { name: 'Save' }))
}

beforeEach(() => {
  jest.clearAllMocks()
  onSave.mockResolvedValue(undefined)
  jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {})
  jest.spyOn(Alert, 'alert').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

describe('DayCheckIn', () => {
  it('sends the answer and a trimmed note at the moment of the tap', async () => {
    await show()
    expect(screen.getByText('Read a chapter')).toBeOnTheScreen()
    await user.press(screen.getByRole('radio', { name: 'Did it' }))
    const note = screen.getByLabelText('Note (optional)')
    expect(note.props.maxLength).toBe(500)
    await fireEvent.changeText(note, ' Two chapters ')

    await save()

    expect(onSave).toHaveBeenCalledWith({
      kind: 'day',
      answer: 'did',
      note: 'Two chapters',
      checkedInAt: TAP,
    })
  })

  it('sends no note as none', async () => {
    await show()
    await user.press(screen.getByRole('radio', { name: "Didn't" }))

    await save()

    expect(onSave.mock.calls[0]?.[0]).toMatchObject({ answer: 'didnt', note: null })
  })

  it('asks for an answer', async () => {
    await show()

    await save()

    const problem = "Choose Did it or Didn't."
    expect(screen.getByText(problem)).toBeOnTheScreen()
    expect(AccessibilityInfo.announceForAccessibility).toHaveBeenCalledWith(problem)
    expect(onSave).not.toHaveBeenCalled()

    await user.press(screen.getByRole('radio', { name: 'Did it' }))
    expect(screen.queryByText(problem)).toBeNull()
  })

  it('starts from the check-in saved before', async () => {
    await show({ saved: { kind: 'day', answer: 'didnt', note: 'Too tired', checkedInAt: TAP } })

    expect(screen.getByRole('radio', { name: "Didn't" })).toBeChecked()
    expect(screen.getByLabelText('Note (optional)')).toHaveDisplayValue('Too tired')
    await user.press(screen.getByRole('button', { name: 'Back' }))
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['an answer', () => user.press(screen.getByRole('radio', { name: 'Did it' }))],
    ['a note', () => fireEvent.changeText(screen.getByLabelText('Note (optional)'), 'Good')],
  ])('asks before leaving %s behind', async (_, enter) => {
    await show()
    await enter()

    await user.press(screen.getByRole('button', { name: 'Back' }))

    expect(Alert.alert).toHaveBeenCalledTimes(1)
    expect(onBack).not.toHaveBeenCalled()
  })

  it('says that a save is on its way before it leaves during one', async () => {
    onSave.mockReturnValue(new Promise(() => undefined))
    await show()
    await user.press(screen.getByRole('radio', { name: 'Did it' }))
    await save()

    await user.press(screen.getByRole('button', { name: 'Back' }))

    const [title, , buttons] = jest.mocked(Alert.alert).mock.calls[0]!
    expect(title).toBe('Still saving')
    expect(onBack).not.toHaveBeenCalled()
    buttons?.find(({ text }) => text === 'Leave')?.onPress?.()
    expect(onBack).toHaveBeenCalledTimes(1)
  })
})

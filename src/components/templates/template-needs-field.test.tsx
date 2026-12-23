import * as React from 'react'
import { createEvent, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TEMPLATE_NEEDS_CAP_ERROR } from '@/lib/event-templates'
import { TemplateNeedsField } from './template-needs-field'

const GEAR_NAME_REFUSAL =
  "Use letters, numbers, spaces and - ' & + . / ( ), starting with a letter or number"
const changeMock = vi.fn<(needs: readonly string[]) => void>()
const submitMock = vi.fn((e: React.FormEvent) => e.preventDefault())

interface HarnessProps {
  readonly initial?: readonly string[]
  readonly ownedGear?: readonly string[]
}

/** Holds what the dialog holds, inside a form as the dialog's is. */
function Harness({ initial = [], ownedGear = [] }: HarnessProps): React.JSX.Element {
  const [needs, setNeeds] = React.useState(initial)
  const [text, setText] = React.useState('')
  const [error, setError] = React.useState<string | undefined>()
  return (
    <form onSubmit={submitMock}>
      <TemplateNeedsField
        inputId="needs"
        needs={needs}
        onNeedsChange={(next) => {
          changeMock(next)
          setNeeds(next)
        }}
        text={text}
        onTextChange={setText}
        ownedGear={ownedGear}
        error={error}
        onError={setError}
      />
    </form>
  )
}

function group(): HTMLElement {
  return screen.getByRole('group', { name: 'Gear needed' })
}

function choices(): string[] {
  return within(group())
    .getAllByRole('button')
    .filter((button) => button.hasAttribute('aria-pressed'))
    .map((button) => `${button.textContent}:${button.getAttribute('aria-pressed')}`)
}

function input(): HTMLElement {
  return screen.getByRole('textbox', { name: 'Gear needed' })
}

beforeEach(() => {
  changeMock.mockClear()
  submitMock.mockClear()
})

describe('TemplateNeedsField', () => {
  it('offers the owned gear, with what the template already needs first and chosen', () => {
    render(<Harness initial={['Rower', 'bench']} ownedGear={['Bench', 'Yoga mat']} />)
    expect(choices()).toEqual(['Rower:true', 'bench:true', 'Yoga mat:false'])
  })

  it('a held Enter adds once: its repeats neither add nor reach the form', () => {
    render(<Harness ownedGear={['Bench']} />)
    fireEvent.change(input(), { target: { value: 'Rower' } })
    expect(fireEvent.keyDown(input(), { key: 'Enter' })).toBe(false)
    expect(input()).toHaveValue('')
    // `fireEvent` answers false when the key's default (the form's submit) was prevented.
    expect(fireEvent.keyDown(input(), { key: 'Enter', repeat: true })).toBe(false)
    expect(changeMock).toHaveBeenCalledTimes(1)
    expect(fireEvent.keyDown(input(), { key: 'Enter' })).toBe(true)
  })

  it('says a typed item was added, by the name it was added under', async () => {
    const user = userEvent.setup()
    render(<Harness ownedGear={['Yoga mat']} />)
    const status = within(group()).getByRole('status')
    expect(status).toBeEmptyDOMElement()
    await user.type(input(), 'YOGA MAT{Enter}')
    expect(status).toHaveTextContent(/^Added Yoga mat$/)
    // Typed again while it is on the list: nothing was added.
    await user.type(input(), 'yoga mat{Enter}')
    expect(input()).toHaveValue('')
    expect(status).toBeEmptyDOMElement()
    await user.type(input(), 'Rower{Enter}')
    expect(status).toHaveTextContent(/^Added Rower$/)
    // Emptied by the next typing, so adding the same item again is said again.
    await user.type(input(), '<')
    expect(status).toBeEmptyDOMElement()
    await user.type(input(), '{Enter}')
    expect(status).toBeEmptyDOMElement()
  })

  it('stops saying an item was added once it is taken off again', async () => {
    const user = userEvent.setup()
    render(<Harness ownedGear={['Bench']} />)
    await user.type(input(), 'Rower{Enter}')
    await user.click(within(group()).getByRole('button', { name: 'Rower' }))
    expect(choices()).toEqual(['Rower:false', 'Bench:false'])
    expect(within(group()).getByRole('status')).toBeEmptyDOMElement()
  })

  it('offers no choices while there is nothing to choose', () => {
    render(<Harness />)
    expect(within(group()).queryAllByRole('button')).toHaveLength(1)
    expect(input()).toHaveValue('')
  })

  it('a tap chooses a piece of owned gear by its exact name, and a second tap undoes it', async () => {
    const user = userEvent.setup()
    render(<Harness ownedGear={['Yoga mat']} />)
    const choice = within(group()).getByRole('button', { name: 'Yoga mat' })
    await user.click(choice)
    expect(changeMock).toHaveBeenLastCalledWith(['Yoga mat'])
    expect(choice).toHaveFocus()
    await user.click(choice)
    expect(changeMock).toHaveBeenLastCalledWith([])
    expect(choices()).toEqual(['Yoga mat:false'])
  })

  it('adds a typed name, cleaned, and keeps it on offer once it is unchosen', async () => {
    const user = userEvent.setup()
    render(<Harness ownedGear={['Bench']} />)
    await user.type(input(), '  Rowing   machine ')
    await user.click(screen.getByRole('button', { name: 'Add gear' }))
    expect(changeMock).toHaveBeenLastCalledWith(['Rowing machine'])
    expect(input()).toHaveValue('')
    expect(input()).toHaveFocus()
    await user.click(within(group()).getByRole('button', { name: 'Rowing machine' }))
    expect(choices()).toEqual(['Rowing machine:false', 'Bench:false'])
  })

  it('a typed name that matches owned gear chooses that one, by its listed name', async () => {
    const user = userEvent.setup()
    render(<Harness ownedGear={['Yoga mat']} />)
    await user.type(input(), 'YOGA MAT{Enter}')
    expect(changeMock).toHaveBeenLastCalledWith(['Yoga mat'])
    expect(choices()).toEqual(['Yoga mat:true'])
  })

  it('Enter adds the typed name and never submits; with nothing typed it submits', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.type(input(), 'Bench{Enter}')
    expect(changeMock).toHaveBeenLastCalledWith(['Bench'])
    expect(submitMock).not.toHaveBeenCalled()
    expect(fireEvent.keyDown(input(), { key: 'Enter' })).toBe(true)
  })

  it('leaves the Enter that ends a composition alone', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.type(input(), 'Bench')
    const enter = createEvent.keyDown(input(), { key: 'Enter', isComposing: true })
    fireEvent(input(), enter)
    expect(enter.defaultPrevented).toBe(false)
    expect(changeMock).not.toHaveBeenCalled()
  })

  it('shows why a name is refused at the field, keeps it typed, and clears it on the next change', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.type(input(), '<b>{Enter}')
    expect(input()).toHaveAccessibleDescription(GEAR_NAME_REFUSAL)
    expect(input()).toBeInvalid()
    expect(input()).toHaveValue('<b>')
    expect(changeMock).not.toHaveBeenCalled()
    await user.type(input(), 'x')
    expect(input()).toBeValid()
    expect(screen.queryByText(GEAR_NAME_REFUSAL)).toBeNull()
  })

  it('refuses an eleventh choice with a readable line', async () => {
    const user = userEvent.setup()
    const ten = Array.from({ length: 10 }, (_, index) => `Item ${index + 1}`)
    render(<Harness initial={ten} ownedGear={['Bench']} />)
    await user.click(within(group()).getByRole('button', { name: 'Bench' }))
    expect(screen.getByText(TEMPLATE_NEEDS_CAP_ERROR)).toBeInTheDocument()
    expect(changeMock).not.toHaveBeenCalled()
    await user.click(within(group()).getByRole('button', { name: 'Item 1' }))
    expect(screen.queryByText(TEMPLATE_NEEDS_CAP_ERROR)).toBeNull()
  })

  it('gives every button and the input a 44px height', () => {
    render(<Harness ownedGear={['Bench']} />)
    for (const control of [...within(group()).getAllByRole('button'), input()]) {
      expect(control).toHaveClass('h-11')
    }
  })
})

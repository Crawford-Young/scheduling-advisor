import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/lib/ui'
import { IconTooltip } from './icon-tooltip'

// Radix menus rely on pointer-capture and scrollIntoView, which happy-dom lacks.
beforeAll(() => {
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

afterEach(() => vi.restoreAllMocks())

const NAME = 'Options for Ada'
const LABEL = 'Options'

function renderPlain(): HTMLElement {
  render(
    <main>
      <IconTooltip label={LABEL}>
        <Button type="button" size="icon" aria-label={NAME}>
          x
        </Button>
      </IconTooltip>
    </main>,
  )
  return screen.getByRole('button', { name: NAME })
}

/** happy-dom calls every focused element focus-visible; a browser does not after a pointer. */
function focusNotVisible(element: HTMLElement): void {
  const matches = element.matches.bind(element)
  vi.spyOn(element, 'matches').mockImplementation((selector: string) =>
    selector === ':focus-visible' ? false : matches(selector),
  )
}

describe('IconTooltip', () => {
  it('shows its label on hover, leaving the button its own name and no title', async () => {
    const user = userEvent.setup()
    const button = renderPlain()
    expect(screen.queryByRole('tooltip')).toBeNull()

    await user.hover(button)

    expect(await screen.findByRole('tooltip', {}, { timeout: 2000 })).toHaveTextContent(LABEL)
    expect(button).toHaveAccessibleName(NAME)
    expect(button).not.toHaveAttribute('title')
  })

  it('opens on keyboard focus', async () => {
    const user = userEvent.setup()
    const button = renderPlain()

    await user.tab()

    expect(button).toHaveFocus()
    expect(screen.getByRole('tooltip')).toHaveTextContent(LABEL)
  })

  it('stays closed when focus lands without being visible, as after a pointer action', () => {
    const button = renderPlain()
    focusNotVisible(button)

    act(() => button.focus())

    expect(button).toHaveFocus()
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('stays closed when focus comes back after a click, even if it is focus-visible', async () => {
    // A browser keeps focus visible for someone who typed in a dialog, then clicked outside it.
    const user = userEvent.setup()
    const button = renderPlain()
    await user.keyboard('typed')
    fireEvent.pointerDown(document.body)

    act(() => button.focus())
    expect(button).toHaveFocus()
    expect(screen.queryByRole('tooltip')).toBeNull()

    act(() => button.blur())
    await user.tab()
    expect(button).toHaveFocus()
    expect(screen.getByRole('tooltip')).toHaveTextContent(LABEL)
  })

  it('composes with a menu trigger: the button still opens it and carries aria-expanded', async () => {
    const user = userEvent.setup()
    render(
      <DropdownMenu modal={false}>
        <IconTooltip label={LABEL}>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="icon" aria-label={NAME}>
              x
            </Button>
          </DropdownMenuTrigger>
        </IconTooltip>
        <DropdownMenuContent>
          <DropdownMenuItem>Remove</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    )
    const button = screen.getByRole('button', { name: NAME })
    expect(button).toHaveAttribute('aria-expanded', 'false')
    focusNotVisible(button)

    await user.click(button)

    expect(await screen.findByRole('menu')).toBeInTheDocument()
    expect(button).toHaveAttribute('aria-expanded', 'true')
    // The open menu is not covered by its trigger's tooltip.
    expect(screen.queryByRole('tooltip')).toBeNull()

    await user.keyboard('{Escape}')

    // Focus handed back by script after a pointer action opens nothing.
    expect(button).toHaveFocus()
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('has no axe violations while open', async () => {
    const button = renderPlain()
    act(() => button.focus())
    expect(screen.getByRole('tooltip')).toBeInTheDocument()

    // `region` is a page rule; a component on its own has no landmarks.
    const results = await axe(document.body, { rules: { region: { enabled: false } } })
    expect(results).toHaveNoViolations()
  })

  it('stays closed while the button already shows its label as text', () => {
    render(
      <IconTooltip label="Add" isRedundant={() => true}>
        <button type="button">Add</button>
      </IconTooltip>,
    )
    act(() => screen.getByRole('button', { name: 'Add' }).focus())

    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('keeps a click on the tooltip itself from its React parents', () => {
    const onRowClick = vi.fn()
    render(
      <div onClick={onRowClick}>
        <IconTooltip label="Delete">
          <button type="button" aria-label="Delete item" />
        </IconTooltip>
      </div>,
    )
    act(() => screen.getByRole('button', { name: 'Delete item' }).focus())
    fireEvent.click(document.querySelector('[data-radix-popper-content-wrapper] > div')!)

    expect(onRowClick).not.toHaveBeenCalled()
  })
})

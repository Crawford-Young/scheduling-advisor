import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UNSURE_SAVE, UnsureSave } from './unsure-save'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('UnsureSave', () => {
  it('says the save may be stored, as an alert', async () => {
    const { container } = render(<UnsureSave />)
    expect(screen.getByRole('alert')).toHaveTextContent(UNSURE_SAVE)
    expect(await axe(container)).toHaveNoViolations()
  })

  it('reloads only when asked', async () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    render(<UnsureSave />)
    expect(reload).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }))
    expect(reload).toHaveBeenCalledOnce()
  })
})

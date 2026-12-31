import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { SaveAsTemplate } from './save-as-template'

it('says what a template keeps and what it leaves out', async () => {
  render(<SaveAsTemplate onSave={vi.fn()} defaultName="Gym" />)
  await userEvent.click(screen.getByRole('button', { name: 'Save as template' }))

  expect(screen.getByRole('textbox', { name: 'Template name' })).toHaveAccessibleDescription(
    "Keeps the saved title, length, color, notes, checklists and links. Exercises, location and description aren't kept.",
  )
})

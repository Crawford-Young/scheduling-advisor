// What one repeating, tracked series with every field the old habit form could
// set looks like, typed into the event form and as sent (cybond-specs#87). The
// calendar's Add and the Events page's "New event" are held to the same one.
import { screen, within } from '@testing-library/react'
import type { UserEvent } from '@testing-library/user-event'
import { expect } from 'vitest'
import { FIXED_SWITCH_LABEL } from '@/lib/fixed-label'

export const DAY_WINDOWS = Array.from({ length: 7 }, () => ({ wake: 7, sleep: 23 }))
/** A Tuesday morning, local: the next full hour is 10:00. */
export const NOW = new Date(2026, 0, 6, 9, 22)
export const TUESDAY_TEN = new Date(2026, 0, 6, 10, 0).toISOString()

export async function choose(user: UserEvent, combobox: string, option: string): Promise<void> {
  await user.click(screen.getByRole('combobox', { name: combobox }))
  await user.click(within(await screen.findByRole('listbox')).getByText(option))
}

export async function fillEveryField(user: UserEvent, dialog: HTMLElement): Promise<void> {
  await user.type(within(dialog).getByLabelText('Title'), 'Swim')
  await user.click(within(dialog).getByRole('button', { name: 'Color: blue' }))
  await choose(user, 'Repeat', 'Weekly')
  await user.click(within(dialog).getByRole('button', { name: 'Thursday' }))
  await user.click(within(dialog).getByRole('button', { name: /^Ends on/ }))
  await user.click(await screen.findByRole('button', { name: /January 29/ }))
  await user.click(within(dialog).getByRole('button', { name: 'Add a time' }))
  const target = within(dialog).getByLabelText('Weekly target')
  await user.clear(target)
  await user.type(target, '3')
  await choose(user, 'Remind me', '10 min before')
  await choose(user, 'Visibility', 'Friends')
  await user.type(within(dialog).getByRole('textbox', { name: 'Location' }), 'Pool')
  await user.click(within(dialog).getByRole('button', { name: 'Share location' }))
  await user.type(within(dialog).getByRole('textbox', { name: 'Description' }), 'Lanes')
  await user.click(within(dialog).getByRole('button', { name: 'Share description' }))
  await user.click(within(dialog).getByRole('button', { name: 'Add note' }))
  await user.type(within(dialog).getByRole('textbox', { name: 'Note 1 text' }), 'Towel')
  // Last: Fixed locks the time and the repeat rule.
  await user.click(within(dialog).getByRole('switch', { name: FIXED_SWITCH_LABEL }))
}

/** Everything that save sends; the two ids are the form's own. */
export function everyFieldSent(): Record<string, unknown> {
  return {
    id: expect.any(String),
    title: 'Swim',
    color: 'blue',
    location: 'Pool',
    description: 'Lanes',
    visibility: 'friends',
    locationVisible: true,
    descriptionVisible: true,
    details: [expect.objectContaining({ kind: 'note', text: 'Towel' })],
    fixed: true,
    tracked: true,
    weeklyTarget: 3,
    remindMinutesBefore: 10,
    freq: 'weekly',
    weekdays: [2, 4],
    startMinutes: 600,
    durationMin: 60,
    anchorStartAt: TUESDAY_TEN,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    until: new Date(2026, 0, 29, 23, 59, 59, 999),
    slots: [{ slot: 1, startMinutes: 660, durationMin: 60 }],
  }
}

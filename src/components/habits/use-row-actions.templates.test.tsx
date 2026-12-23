import * as React from 'react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EventTemplatesProvider } from '@/components/events/event-templates-context'
import type { EventTemplate } from '@/lib/event-templates'
import { useEventActions, type EventActionsRow } from './use-row-actions'

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: vi.fn() }),
}))
vi.mock('@/server/actions/events', () => ({ updateEvent: vi.fn(), deleteEvent: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ updateSeries: vi.fn(), deleteSeries: vi.fn() }))

const saveEventAsTemplate = vi.fn()

const LEG_DAY: EventTemplate = {
  id: 'tpl-1',
  name: 'Leg day',
  title: 'Legs',
  durationMinutes: 45,
  allDay: false,
  color: null,
  details: [],
}

const DENTIST: EventActionsRow = {
  id: 'evt-1',
  title: 'Dentist',
  startAt: '2026-07-02T09:00:00.000Z',
  endAt: '2026-07-02T10:00:00.000Z',
  allDay: false,
  color: null,
  location: null,
  description: null,
  status: 'pending',
  visibility: 'private',
  locationVisible: false,
  descriptionVisible: false,
  fixed: false,
  details: [],
  remindMinutesBefore: null,
  imported: false,
}

function Row(): React.JSX.Element {
  const { openEdit, dialogs } = useEventActions({ event: DENTIST })
  return (
    <>
      <button onClick={openEdit}>Edit</button>
      {dialogs}
    </>
  )
}

describe('useEventActions: templates, as the calendar offers them (#799)', () => {
  beforeEach(() => {
    saveEventAsTemplate.mockReset().mockResolvedValue({ data: LEG_DAY })
  })

  it('lists the person’s own templates in the editor', async () => {
    const user = userEvent.setup()
    render(
      <EventTemplatesProvider myTemplates={[LEG_DAY]} saveEventAsTemplate={saveEventAsTemplate}>
        <Row />
      </EventTemplatesProvider>,
    )
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.click(screen.getByRole('button', { name: /add from template/i }))
    expect(await screen.findByRole('menuitem', { name: /leg day/i })).toBeInTheDocument()
  })

  it('saves the edited event as a template, by its id', async () => {
    const user = userEvent.setup()
    render(
      <EventTemplatesProvider myTemplates={[]} saveEventAsTemplate={saveEventAsTemplate}>
        <Row />
      </EventTemplatesProvider>,
    )
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    await user.click(screen.getByRole('button', { name: /save as template/i }))
    await user.click(screen.getByRole('button', { name: /^save template$/i }))
    expect(saveEventAsTemplate).toHaveBeenCalledWith({ eventId: 'evt-1', name: 'Dentist' })
  })

  it('offers no Save as template where the page hands none down', async () => {
    const user = userEvent.setup()
    render(<Row />)
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /save as template/i })).not.toBeInTheDocument()
  })
})

import * as React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EventTemplatesProvider } from '@/components/events/event-templates-context'
import { useEventActions, type EventActionsRow } from './use-row-actions'

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: vi.fn() }),
}))
vi.mock('@/server/actions/events', () => ({ updateEvent: vi.fn(), deleteEvent: vi.fn() }))
// Asked when a series' delete question opens: nothing was added in these cases.
vi.mock('@/server/actions/series-added', () => ({
  countAddedEvents: () => Promise.resolve({ data: { count: 0, deletable: 0, kept: [] } }),
}))
vi.mock('@/server/actions/series', () => ({ updateSeries: vi.fn(), deleteSeries: vi.fn() }))

const saveEventAsTemplate = vi.fn()

const LEG_DAY = {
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

function Row({ tracked = false }: { readonly tracked?: boolean }): React.JSX.Element {
  const { openEdit, dialogs } = useEventActions({ event: DENTIST, tracked })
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

describe('useEventActions: the calendar’s editor on the Events page (#799)', () => {
  it('offers Remind me on a tracked event with no reminder yet', async () => {
    const user = userEvent.setup()
    render(<Row tracked />)
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.getByRole('combobox', { name: 'Remind me' })).toBeInTheDocument()
  })

  it('leaves Remind me out on an event that is not tracked', async () => {
    const user = userEvent.setup()
    render(<Row />)
    await user.click(screen.getByRole('button', { name: 'Edit' }))
    expect(screen.queryByRole('combobox', { name: 'Remind me' })).not.toBeInTheDocument()
  })

  it('opens on the title and hands focus back to the row when it closes', async () => {
    const user = userEvent.setup()
    render(<Row />)
    const opener = screen.getByRole('button', { name: 'Edit' })
    await user.click(opener)
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Title' })).toHaveFocus())
    await user.keyboard('{Escape}')
    await waitFor(() => expect(opener).toHaveFocus())
  })
})

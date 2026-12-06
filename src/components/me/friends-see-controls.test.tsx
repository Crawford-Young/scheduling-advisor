import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FriendsSeeControls } from './friends-see-controls'

const setSharingDefaults = vi.fn()

vi.mock('@/server/actions/calendar-prefs', () => ({
  setSharingDefaults: (...args: unknown[]) => setSharingDefaults(...args),
}))

const EVENTS = 'Calendar events'
const DETAILS = 'Event and habit details'

async function choose(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
  option: string,
): Promise<void> {
  await user.click(screen.getByRole('combobox', { name }))
  const listbox = await screen.findByRole('listbox')
  await user.click(within(listbox).getByText(option))
}

beforeEach(() => {
  setSharingDefaults.mockReset().mockResolvedValue({ data: {} })
})

describe('FriendsSeeControls', () => {
  it('shows the saved defaults, each control described by its help line', () => {
    render(<FriendsSeeControls defaultVisibility="busy" shareDetailsByDefault={false} />)
    const events = screen.getByRole('combobox', { name: EVENTS })
    expect(events).toHaveTextContent('Busy (time only)')
    expect(events).toHaveAccessibleDescription('New events start with this')
    const details = screen.getByRole('combobox', { name: DETAILS })
    expect(details).toHaveTextContent('Hidden')
    expect(details).toHaveAccessibleDescription('Location, description and detail blocks')
  })

  it('reads Shared when details are shared by default', () => {
    render(<FriendsSeeControls defaultVisibility="private" shareDetailsByDefault />)
    expect(screen.getByRole('combobox', { name: DETAILS })).toHaveTextContent('Shared')
  })

  it('saves a new event visibility at once, alone', async () => {
    const user = userEvent.setup()
    render(<FriendsSeeControls defaultVisibility="private" shareDetailsByDefault={false} />)
    await choose(user, EVENTS, 'Friends')
    expect(setSharingDefaults).toHaveBeenCalledWith({ defaultVisibility: 'friends' })
    expect(screen.getByRole('combobox', { name: EVENTS })).toHaveTextContent('Friends')
  })

  it('saves detail sharing at once, alone', async () => {
    const user = userEvent.setup()
    render(<FriendsSeeControls defaultVisibility="private" shareDetailsByDefault={false} />)
    await choose(user, DETAILS, 'Shared')
    expect(setSharingDefaults).toHaveBeenCalledWith({ shareDetailsByDefault: true })
    expect(screen.getByRole('combobox', { name: DETAILS })).toHaveTextContent('Shared')
  })

  it('puts the old value back and alerts when the save returns an error', async () => {
    const user = userEvent.setup()
    setSharingDefaults.mockResolvedValueOnce({ error: 'Too many requests' })
    render(<FriendsSeeControls defaultVisibility="busy" shareDetailsByDefault={false} />)
    await choose(user, EVENTS, 'Public')
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save. Try again.')
    expect(screen.getByRole('combobox', { name: EVENTS })).toHaveTextContent('Busy (time only)')
  })

  it('puts the old value back and alerts when the save throws', async () => {
    const user = userEvent.setup()
    setSharingDefaults.mockRejectedValueOnce(new Error('network'))
    render(<FriendsSeeControls defaultVisibility="busy" shareDetailsByDefault />)
    await choose(user, DETAILS, 'Hidden')
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save. Try again.')
    expect(screen.getByRole('combobox', { name: DETAILS })).toHaveTextContent('Shared')
  })

  it('clears the alert once a later save succeeds', async () => {
    const user = userEvent.setup()
    setSharingDefaults.mockResolvedValueOnce({ error: 'x' })
    render(<FriendsSeeControls defaultVisibility="busy" shareDetailsByDefault={false} />)
    await choose(user, EVENTS, 'Public')
    await screen.findByRole('alert')
    await choose(user, EVENTS, 'Public')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('rolls back only its own field when an earlier save fails after a later one succeeded', async () => {
    const user = userEvent.setup()
    let failFirst: (value: unknown) => void = () => {}
    setSharingDefaults
      .mockImplementationOnce(() => new Promise((resolve) => (failFirst = resolve)))
      .mockResolvedValueOnce({ data: {} })
    render(<FriendsSeeControls defaultVisibility="busy" shareDetailsByDefault={false} />)
    await choose(user, EVENTS, 'Public')
    await choose(user, DETAILS, 'Shared')
    failFirst({ error: 'x' })
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: EVENTS })).toHaveTextContent('Busy (time only)')
    expect(screen.getByRole('combobox', { name: DETAILS })).toHaveTextContent('Shared')
  })

  it('makes both triggers 44px tall', () => {
    render(<FriendsSeeControls defaultVisibility="busy" shareDetailsByDefault={false} />)
    for (const name of [EVENTS, DETAILS]) {
      expect(screen.getByRole('combobox', { name }).className.split(/\s+/)).toContain('h-11')
    }
  })

  it('passes axe', async () => {
    render(
      <main>
        <FriendsSeeControls defaultVisibility="busy" shareDetailsByDefault={false} />
      </main>,
    )
    expect(await axe(document.body)).toHaveNoViolations()
  })
})

import { createLiveSource, type CybondSource } from './source'

const CALLS = [
  'getProfile',
  'getSchedule',
  'getEvent',
  'getHabits',
  'saveCheckIn',
  'createEvent',
  'editEvent',
  'deleteEvent',
  'getSeriesDeletePreview',
] as const
const CY_CALLS = [
  'getChats',
  'createChat',
  'getChat',
  'sendMessage',
  'confirmCard',
  'declineCard',
] as const

const NEW_EVENT = {
  id: '00000000-0000-4000-8000-000000000001',
  title: 'Water the plants',
  startAt: '2027-01-04T15:30:00.000Z',
  endAt: '2027-01-04T16:15:00.000Z',
}
const EDIT = {
  scope: 'event',
  timeSeen: { startAt: NEW_EVENT.startAt, endAt: NEW_EVENT.endAt, allDay: false },
  title: 'Water all plants',
} as const

it('answers every call with the client', async () => {
  const client = Object.fromEntries(
    CALLS.map((name) => [name, jest.fn(async () => ({ ok: true, data: name }))]),
  ) as unknown as CybondSource
  const source = createLiveSource(client, () => true)
  const day = { from: '2027-01-03', to: '2027-01-09' }
  const answer = { kind: 'day', answer: 'did', checkedInAt: '2027-01-04T15:30:00.000Z' } as const

  await source.getProfile()
  await source.getSchedule(day)
  await source.getEvent('e1')
  await source.getHabits({ timeZone: 'Etc/UTC' })
  await source.saveCheckIn('e1', answer)
  await source.createEvent(NEW_EVENT)
  await source.editEvent('e1', EDIT)
  await source.deleteEvent('e1', { scope: 'event' })
  await source.getSeriesDeletePreview('e1')

  expect(client.getProfile).toHaveBeenCalledWith()
  expect(client.getSchedule).toHaveBeenCalledWith(day)
  expect(client.getEvent).toHaveBeenCalledWith('e1')
  expect(client.getHabits).toHaveBeenCalledWith({ timeZone: 'Etc/UTC' })
  expect(client.saveCheckIn).toHaveBeenCalledWith('e1', answer)
  expect(client.createEvent).toHaveBeenCalledWith(NEW_EVENT)
  expect(client.editEvent).toHaveBeenCalledWith('e1', EDIT)
  expect(client.deleteEvent).toHaveBeenCalledWith('e1', { scope: 'event' })
  expect(client.getSeriesDeletePreview).toHaveBeenCalledWith('e1')
})

const CLOSED = { ok: false, error: { kind: 'unauthorized' } }

it('answers nothing once the sign-in it belongs to is over', async () => {
  let open = true
  const client = {
    getProfile: async () => ({ ok: true, data: 'theirs' }),
  } as unknown as CybondSource
  const source = createLiveSource(client, () => open)
  const asked = source.getProfile()
  open = false
  expect(await asked).toEqual(CLOSED)
})

it('sends nothing once the sign-in it belongs to is over', async () => {
  const send = jest.fn(async () => ({ ok: true, data: 'theirs' }))
  const client = Object.fromEntries(CALLS.map((name) => [name, send])) as unknown as CybondSource
  const source = createLiveSource(client, () => false)

  const answers = await Promise.all([
    source.getProfile(),
    source.getSchedule({ from: '2027-01-03', to: '2027-01-09' }),
    source.getEvent('e1'),
    source.getHabits(),
    source.saveCheckIn('e1', {
      kind: 'day',
      answer: 'did',
      checkedInAt: '2027-01-04T15:30:00.000Z',
    }),
    source.createEvent(NEW_EVENT),
    source.editEvent('e1', EDIT),
    source.deleteEvent('e1', { scope: 'event' }),
    source.getSeriesDeletePreview('e1'),
  ])

  expect(answers).toEqual(CALLS.map(() => CLOSED))
  expect(send).toHaveBeenCalledTimes(0)
})

describe('the chats with Cy', () => {
  const REQUEST = { id: 'm1', text: 'Hi', timeZone: 'Etc/UTC' }
  const CARD = { id: 'k1', kind: 'habit', proposal: {} } as const
  const DECLINE = { card: CARD, timeZone: 'Etc/UTC' }
  const askAll = ({ cy }: CybondSource): Promise<unknown[]> =>
    Promise.all([
      cy.getChats(),
      cy.createChat('c1'),
      cy.getChat('c1'),
      cy.sendMessage('c1', REQUEST, () => undefined),
      cy.confirmCard('c1', CARD),
      cy.declineCard('c1', DECLINE),
    ])
  const clientOf = () =>
    Object.fromEntries(
      CY_CALLS.map((name) => [
        name,
        jest.fn<Promise<object>, unknown[]>(async () => ({ ok: true, data: name })),
      ]),
    )

  it('come from the client', async () => {
    const cy = clientOf()
    const answers = await askAll(createLiveSource({ cy } as unknown as CybondSource, () => true))

    expect(answers).toEqual(CY_CALLS.map((name) => ({ ok: true, data: name })))
    expect(CY_CALLS.map((name) => cy[name]!.mock.calls[0])).toEqual([
      [],
      ['c1'],
      ['c1'],
      ['c1', REQUEST, expect.any(Function)],
      ['c1', CARD],
      ['c1', DECLINE],
    ])
  })

  it('answer nothing, and are not asked for, once the sign-in is over', async () => {
    const cy = clientOf()
    const answers = await askAll(createLiveSource({ cy } as unknown as CybondSource, () => false))

    expect(answers).toEqual(CY_CALLS.map(() => CLOSED))
    for (const name of CY_CALLS) expect(cy[name]).not.toHaveBeenCalled()
  })

  it('hand on no more of a reply once the sign-in it belongs to is over', async () => {
    let open = true
    const sendMessage: CybondSource['cy']['sendMessage'] = async (_, __, onLine) => {
      onLine({ type: 'text', text: 'Yours' })
      open = false
      onLine({ type: 'text', text: 'not for the next one' })
      return { ok: true, data: 'done' }
    }
    const client = { cy: { sendMessage } } as unknown as CybondSource
    const seen = jest.fn()

    const answer = await createLiveSource(client, () => open).cy.sendMessage('c1', REQUEST, seen)

    expect(answer).toEqual(CLOSED)
    expect(seen.mock.calls).toEqual([[{ type: 'text', text: 'Yours' }]])
  })
})

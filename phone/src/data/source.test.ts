import { createLiveSource, type CybondSource } from './source'

const CALLS = ['getProfile', 'getSchedule', 'getEvent', 'getHabits', 'saveCheckIn'] as const

it('answers the five calls with the client', async () => {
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

  expect(client.getProfile).toHaveBeenCalledWith()
  expect(client.getSchedule).toHaveBeenCalledWith(day)
  expect(client.getEvent).toHaveBeenCalledWith('e1')
  expect(client.getHabits).toHaveBeenCalledWith({ timeZone: 'Etc/UTC' })
  expect(client.saveCheckIn).toHaveBeenCalledWith('e1', answer)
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
  ])

  expect(answers).toEqual(CALLS.map(() => CLOSED))
  expect(send).toHaveBeenCalledTimes(0)
})

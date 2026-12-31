import { outboxAfter, type Outbox, type OutboxEvent, type Unsent } from './outbox'

const message = (id: string, over: Partial<Unsent> = {}): Unsent => ({
  chatId: 'a',
  id,
  text: `Text of ${id}`,
  state: 'not_sent',
  why: { kind: 'offline' },
  above: [],
  ...over,
})
const after = (outbox: Outbox, ...events: readonly OutboxEvent[]): Outbox =>
  events.reduce(outboxAfter, outbox)

it('holds a message from the moment it is sent until a first line comes', () => {
  const typed = after([], { type: 'typed', chatId: 'a', id: 'm1', text: 'Hi', above: null })
  expect(typed).toEqual([message('m1', { text: 'Hi', state: 'sending', why: null, above: null })])
  expect(after(typed, { type: 'taken', id: 'm1' })).toEqual([])
})

it.each(['turn_in_flight', 'turn_in_flight_elsewhere', 'invalid_request', undefined] as const)(
  'keeps a message that was refused with %s, and says why',
  (code) => {
    const why = { kind: 'refused', code } as const
    const sending = message('m1', { state: 'sending', why: null })
    expect(after([sending], { type: 'failed', id: 'm1', why })).toEqual([message('m1', { why })])
  },
)

it.each(['already_stored', 'already_answered'] as const)(
  'lets go of a message that was refused with %s',
  (code) => {
    const failed: OutboxEvent = { type: 'failed', id: 'm1', why: { kind: 'refused', code } }
    expect(after([message('m1', { state: 'sending' })], failed)).toEqual([])
  },
)

it('learns from a list what arrived, and the place of what did not', () => {
  const held = [message('m1', { above: null }), message('m2'), message('m3', { above: null })]
  const elsewhere = message('m4', { chatId: 'b', above: null })
  const listed: OutboxEvent = { type: 'listed', chatId: 'a', ids: ['x', 'm2'] }
  expect(after([...held, elsewhere], listed)).toEqual([
    message('m1', { above: ['x', 'm2'] }),
    message('m3', { above: ['x', 'm2', 'm1'] }),
    elsewhere,
  ])
})

it('is sent again as it was, and not deleted while it is on its way', () => {
  const again = message('m1', { state: 'sending', why: null })
  expect(after([message('m1')], { type: 'retried', id: 'm1' })).toEqual([again])
  expect(after([again], { type: 'deleted', id: 'm1' })).toEqual([again])
  expect(after([message('m1'), message('m2')], { type: 'deleted', id: 'm1' })).toEqual([
    message('m2'),
  ])
})

it('puts what an earlier run left first, as not sent, and each once', () => {
  const kept = [message('m1', { state: 'sending', why: null }), message('m1'), message('m2')]
  expect(after([message('m2')], { type: 'started', kept })).toEqual([
    message('m1', { why: null }),
    message('m2'),
  ])
})

it('goes on under the new id of its chat, and is cleared by id', () => {
  const held = [message('m1'), message('m2', { chatId: 'b' })]
  expect(after(held, { type: 'moved', from: 'a', to: 'c' })).toEqual([
    message('m1', { chatId: 'c' }),
    message('m2', { chatId: 'b' }),
  ])
  expect(after(held, { type: 'cleared', ids: ['m1'] })).toEqual([message('m2', { chatId: 'b' })])
})

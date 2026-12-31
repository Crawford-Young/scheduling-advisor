import type { ChatCard, ChatMessage } from './chat-types'
import { piecesOf, rowsOf, tailOf, withLine, type Piece, type Turn } from './chat-turns'

const CARD: ChatCard = {
  id: 'k1',
  kind: 'change_event',
  action: 'move',
  title: 'Yoga',
  before: [],
  lines: [],
  notes: [],
  proposal: {},
}
const text = (words: string): Piece => ({ kind: 'text', text: words })
const card = (id = 'k1'): Piece => ({ kind: 'card', card: { ...CARD, id } })
const me = (id: string): ChatMessage => ({ id, role: 'user', text: `ask ${id}` })
const cy = (id: string, words = `answer ${id}`): ChatMessage => ({
  id,
  role: 'assistant',
  text: words,
})
const cutOff: ChatMessage = { id: 'x', role: 'cut_off', text: '' }
const turn = (state: Turn['state'], pieces: readonly Piece[] = [], messageId = 'm1'): Turn => ({
  chatId: 'c1',
  messageId,
  text: `ask ${messageId}`,
  pieces,
  state,
})

describe('a reply as it comes', () => {
  it('grows its last words, and starts new ones after a card', () => {
    const read = [
      { type: 'waiting' },
      { type: 'text', text: 'One ' },
      { type: 'text', text: 'two' },
      { type: 'card', card: CARD },
      { type: 'text', text: 'three' },
    ] as const
    expect(read.reduce<readonly Piece[]>(withLine, [])).toEqual([
      text('One two'),
      card(),
      text('three'),
    ])
  })
})

describe('a stored reply', () => {
  it('has its cards as plain lines', () => {
    expect(piecesOf('Two ideas.\n\nProposed: Yoga\nConfirmed: Walk\n\nBye\nnow', [])).toEqual([
      text('Two ideas.'),
      { kind: 'line', said: 'Proposed', text: 'Yoga' },
      { kind: 'line', said: 'Confirmed', text: 'Walk' },
      text('Bye\nnow'),
    ])
  })

  it('keeps the cards that are on the screen, in the place of their lines', () => {
    const cards = [CARD, { ...CARD, id: 'k2' }]
    expect(piecesOf('Proposed: Yoga\nor', cards)).toEqual([card(), text('or'), card('k2')])
  })

  it('takes only a line that starts like a card for one', () => {
    expect(piecesOf('I wrote Proposed: Yoga', [])).toEqual([text('I wrote Proposed: Yoga')])
  })
})

describe('the rows of a chat', () => {
  it('are its messages, without the marks', () => {
    expect(rowsOf([me('m1'), cy('a1'), me('m2'), cutOff], [])).toEqual([
      { id: 'm1', text: 'ask m1' },
      { id: 'a1', pieces: [text('answer a1')] },
      { id: 'm2', text: 'ask m2' },
    ])
  })

  it('have a message the loaded chat does not hold yet at the end', () => {
    expect(rowsOf([me('m0')], [turn('writing', [text('So')])])).toEqual([
      { id: 'm0', text: 'ask m0' },
      { id: 'm1', text: 'ask m1' },
      { id: 'reply-m1', pieces: [text('So')] },
    ])
  })

  it.each(['writing', 'done', 'stopped_early'] as const)(
    'show a reply that is %s as it came, not once more as it is stored',
    (state) => {
      const live = turn(state, [text('Here'), card()])
      expect(rowsOf([me('m1'), cy('a1', 'Here\nProposed: Yoga'), me('m2')], [live])).toEqual([
        { id: 'm1', text: 'ask m1' },
        { id: 'reply-m1', pieces: [text('Here'), card()] },
        { id: 'm2', text: 'ask m2' },
      ])
    },
  )

  it('show what came of a lost reply until the whole one is there, and keep its cards', () => {
    const lost = turn('lost', [text('He'), card()])
    expect(rowsOf([me('m1')], [lost])[1]).toEqual({
      id: 'reply-m1',
      pieces: [text('He'), card()],
    })
    expect(rowsOf([me('m1'), cy('a1', 'Here\nProposed: Yoga')], [lost])).toEqual([
      { id: 'm1', text: 'ask m1' },
      { id: 'a1', pieces: [text('Here'), card()] },
    ])
  })
})

describe('what stands below the last message', () => {
  const again = { id: 'm1', text: 'ask m1' }

  it.each<[string, readonly ChatMessage[], readonly Turn[], boolean, ReturnType<typeof tailOf>]>([
    ['an empty chat', [], [], false, null],
    ['a reply', [me('m1'), cy('a1')], [], false, null],
    ['a reply being written', [], [turn('writing')], true, { how: 'writing' }],
    ['a reply on its way', [me('m1')], [], true, { how: 'looking' }],
    ['a lost reply not looked for yet', [me('m1'), cutOff], [turn('finding')], false, LOOKING()],
    ['a lost reply that is there', [me('m1'), cy('a1')], [turn('lost')], false, null],
    ['a reply that never came', [me('m1')], [], false, { how: 'unanswered', again }],
    ['a reply cut off', [me('m1'), cutOff], [], false, { how: 'cut_off', again }],
    ['a reply cut off just now', [], [turn('cut_off')], false, { how: 'cut_off', again }],
    ['a reply that failed', [me('m1')], [turn('failed')], false, { how: 'failed', again }],
    ['a refused message', [me('m1')], [turn('refused')], false, { how: 'refused' }],
    ['a reply stopped early', [me('m1')], [turn('stopped_early')], false, STOPPED()],
    ['a whole reply', [me('m1')], [turn('done')], false, null],
    ['an older failure', [me('m1'), me('m2'), cy('a2')], [turn('failed')], false, null],
  ])('of %s', (_, messages, turns, pending, tail) => {
    expect(tailOf(messages, turns, pending)).toEqual(tail)
  })

  function LOOKING() {
    return { how: 'looking' } as const
  }
  function STOPPED() {
    return { how: 'stopped_early' } as const
  }
})

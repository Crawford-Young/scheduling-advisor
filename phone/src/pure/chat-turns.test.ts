import type { Chat, ChatCard, ChatMessage } from './chat-types'
import {
  askedIn,
  piecesOf,
  rowsOf,
  settled,
  tailOf,
  withLine,
  type Piece,
  type Row,
  type Turn,
} from './chat-turns'
import type { Unsent } from './outbox'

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
const turn = (
  state: Turn['state'],
  pieces: readonly Piece[] = [],
  messageId = 'm1',
  above: Turn['above'] = [],
): Turn => ({ messageId, text: `ask ${messageId}`, pieces, state, above })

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

const chat = (messages: readonly ChatMessage[]): Chat => ({
  id: 'c1',
  title: null,
  updatedAt: '',
  canSend: true,
  replyPending: false,
  messages,
})
const unsent = (id: string, above: Unsent['above'], over: Partial<Unsent> = {}): Unsent => ({
  ...{ chatId: 'c1', id, text: `ask ${id}`, state: 'not_sent', why: null, above },
  ...over,
})
const ids = (rows: readonly Row[]): readonly string[] => rows.map(({ id }) => id)

describe('the rows of a chat', () => {
  it('are its messages, without the marks', () => {
    expect(rowsOf([me('m1'), cy('a1'), me('m2'), cutOff], [])).toEqual([
      { id: 'm1', text: 'ask m1' },
      { id: 'a1', pieces: [text('answer a1')] },
      { id: 'm2', text: 'ask m2' },
    ])
  })

  it('have a message the server took since the load, with its reply', () => {
    const turns = [turn('writing', [text('So')], 'm2', ['m1'])]
    const rows = rowsOf([me('m1'), cy('a1')], turns)
    expect(ids(rows)).toEqual(['m1', 'a1', 'm2', 'reply-m2'])
    expect(rowsOf([me('m1'), cy('a1'), me('m2')], turns)).toEqual(rows)
  })

  it('show what came of a lost reply until the whole one is there, and keep its cards', () => {
    const turns = [turn('left', [text('Half'), card()])]
    expect(rowsOf([me('m1')], turns)[1]).toEqual({ id: 'reply-m1', pieces: [text('Half'), card()] })
    expect(rowsOf([me('m1'), cy('a1', 'Whole.\n\nProposed: Yoga')], turns)[1]).toEqual({
      id: 'a1',
      pieces: [text('Whole.'), card()],
    })
  })

  it('show a whole reply as it came', () => {
    const turns = [turn('done', [card()])]
    expect(rowsOf([me('m1'), cy('a1', 'Proposed: Yoga')], turns)).toEqual([
      { id: 'm1', text: 'ask m1' },
      { id: 'reply-m1', pieces: [card()] },
    ])
  })

  it('leave out words that were sent again right after, as the server does', () => {
    const again = { ...me('m2'), text: 'ask m1' }
    expect(ids(rowsOf([again], [turn('left', [], 'm1', [])]))).toEqual(['m2'])
  })
})

describe('a message that was not sent', () => {
  it('stands below what was above it when it was typed, and above what came later', () => {
    const outbox = [unsent('m2', ['m1']), unsent('m3', ['m1', 'm2'])]
    expect(ids(rowsOf([me('m1'), cy('a1')], [], outbox))).toEqual(['m1', 'a1', 'm2', 'm3'])
    const later = [me('m1'), cy('a1'), me('m4'), cy('a4')]
    expect(ids(rowsOf(later, [], outbox))).toEqual(['m1', 'a1', 'm2', 'm3', 'm4', 'a4'])
    const taken = [turn('done', [text('Yes')], 'm5', ['m1'])]
    expect(ids(rowsOf([me('m1'), cy('a1')], taken, outbox))).toEqual([
      ...['m1', 'a1', 'm2', 'm3', 'm5', 'reply-m5'],
    ])
  })

  it('says so in its row, and is at the end while nothing was loaded', () => {
    const why = { kind: 'offline' }
    expect(rowsOf([me('m1')], [], [unsent('m2', null, { why })])).toEqual([
      { id: 'm1', text: 'ask m1' },
      { id: 'm2', text: 'ask m2', unsent: { state: 'not_sent', why } },
    ])
  })

  it('is not drawn twice', () => {
    expect(ids(rowsOf([me('m1')], [], [unsent('m1', [])]))).toEqual(['m1'])
  })
})

it('knows which messages are above the next one', () => {
  expect(askedIn([me('m1'), cy('a1')], [turn('done', [], 'm2', ['m1'])])).toEqual(['m1', 'm2'])
})

it('waits no more for a reply that is there', () => {
  const turns = [turn('finding'), turn('finding', [], 'm2')]
  const now = settled(turns, chat([me('m1'), cy('a1'), me('m2')]))
  expect(now.map(({ state }) => state)).toEqual(['left', 'finding'])
})

describe('what stands below the last message', () => {
  const again = { id: 'm1', text: 'ask m1' }
  const why = { kind: 'offline' }

  it.each<[string, ReturnType<typeof tailOf>, Turn[], ChatMessage[], boolean]>([
    ['nothing in a new chat', null, [], [], false],
    ['nothing below an answer', null, [], [me('m1'), cy('a1')], false],
    ['a reply that is written', { how: 'writing' }, [turn('writing')], [], false],
    ['one that was asked for again', { how: 'writing' }, [turn('asking')], [me('m1')], false],
    ['one that is looked for', { how: 'looking' }, [turn('finding')], [me('m1')], false],
    ['one the server still writes', { how: 'looking' }, [], [me('m1')], true],
    ['one it writes after all', { how: 'looking' }, [turn('left')], [me('m1')], true],
    ['nothing when it is done', null, [turn('done')], [me('m1')], false],
    ['an early end', { how: 'stopped_early' }, [turn('stopped_early')], [me('m1')], false],
    ['a refusal', { how: 'refused' }, [turn('refused')], [me('m1')], false],
    ['no help', { how: 'stuck' }, [{ ...turn('left'), isStuck: true }], [me('m1')], false],
    ['a failure', { how: 'failed', again }, [turn('failed')], [me('m1')], false],
    ['a cut off reply', { how: 'cut_off', again }, [], [me('m1'), cutOff], false],
    ['no reply', { how: 'unanswered', again }, [], [me('m1')], false],
    [
      'why asking again came to nothing',
      { how: 'unanswered', again, why },
      [{ ...turn('left'), why }],
      [me('m1'), cutOff],
      false,
    ],
  ])('%s', (_, tail, turns, messages, replyPending) => {
    expect(tailOf(messages, turns, replyPending)).toEqual(tail)
  })
})

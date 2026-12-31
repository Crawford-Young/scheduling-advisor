import { richLines } from './rich-text'

const plain = (text: string) => ({ text })

it('keeps line breaks, and draws a list with bullets', () => {
  expect(richLines('Tomorrow:\n- Stretch\n* Walk\n1. Read\n\nBye')).toEqual([
    [plain('Tomorrow:')],
    [plain('• Stretch')],
    [plain('• Walk')],
    [plain('1. Read')],
    [],
    [plain('Bye')],
  ])
})

it('makes bold words and headings bold', () => {
  expect(richLines('## Plan\nA **big** day')).toEqual([
    [{ text: 'Plan', bold: true }],
    [plain('A '), { text: 'big', bold: true }, plain(' day')],
  ])
})

it.each(['2 ** 3 ** 4', '**', '****', 'an *odd* one', '<b>no</b>'])(
  'leaves %s as it is',
  (text) => {
    expect(richLines(text)).toEqual([[plain(text)]])
  },
)

it('opens only https links, and leaves the end of the sentence out', () => {
  expect(
    richLines('See https://example.com/a?b=1. Not http://example.com or javascript:x'),
  ).toEqual([
    [
      plain('See '),
      { text: 'https://example.com/a?b=1', url: 'https://example.com/a?b=1' },
      plain('. Not http://example.com or javascript:x'),
    ],
  ])
})

it('reads a link with a name, and only the words of one that leads elsewhere', () => {
  expect(richLines('[the guide](https://example.com/g) and [this](app://x)')).toEqual([
    [{ text: 'the guide', url: 'https://example.com/g' }, plain(' and '), plain('this')],
  ])
})

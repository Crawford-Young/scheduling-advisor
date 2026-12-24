import { afterEach, describe, expect, it } from 'vitest'
import { closeCard, forgetOpenCards, keepOpenCard, openCards, settleOpenCards } from './open-cards'

const CHAT = 'conv-1'
const keep = (unfinished: boolean): void =>
  keepOpenCard(CHAT, {
    toolCallId: 'card',
    title: 'Dentist',
    date: '2027-01-05',
    start: '09:00',
    end: '10:00',
    questionId: 'asked',
    unfinished,
  })
const marks = (): readonly unknown[] => openCards(CHAT).map(({ unfinished }) => unfinished)
const asked = { id: 'asked', role: 'user' }
const line = { id: 'line', role: 'user' }
const reply = { id: 'reply', role: 'assistant' }

afterEach(() => closeCard(CHAT, 'card'))

describe('settleOpenCards', () => {
  it('keeps the card of a question answered directly, as an answered one', () => {
    keep(true)
    settleOpenCards(CHAT, [asked, reply])
    expect(marks()).toEqual([false])
  })

  // The reply at the end answered the line, and drew the card again.
  it('drops a card whose question failed, though a later turn was answered', () => {
    keep(true)
    settleOpenCards(CHAT, [asked, line, reply])
    expect(marks()).toEqual([])
  })

  it('settles nothing for a question the history does not hold', () => {
    keep(true)
    settleOpenCards(CHAT, [line, reply])
    expect(marks()).toEqual([true])
  })

  it('leaves the card of an answered reply alone, whatever follows its question', () => {
    keep(false)
    settleOpenCards(CHAT, [asked, line])
    expect(marks()).toEqual([false])
  })
})

it('forgets the cards of every conversation', () => {
  keep(false)
  keepOpenCard('conv-2', { ...openCards(CHAT)[0]!, toolCallId: 'other' })
  forgetOpenCards()
  expect(openCards(CHAT)).toEqual([])
  expect(openCards('conv-2')).toEqual([])
})

import { describe, expect, it } from 'vitest'
import type { ItemDraft } from '@/lib/check-in-draft'
import {
  changedFields,
  type ItemTouches,
  settleItem,
  startAgain,
  touchItem,
  withTouches,
} from './check-in-touches'

const DONE: ItemDraft = { status: 'done', values: ['8', '7'], weight: '20 kg', note: '' }
const SKIPPED: ItemDraft = { ...DONE, status: 'skipped' }
const touch = (value: string | null, fresh = false) => ({ value, fresh })

describe('withTouches', () => {
  it('lays each changed field over what is stored', () => {
    expect(withTouches(DONE, {})).toEqual(DONE)
    const touches: ItemTouches = {
      status: touch('partial'),
      value1: touch('5'),
      weight: touch('25 kg'),
      note: touch('Slow'),
    }
    expect(withTouches(DONE, touches)).toEqual({
      status: 'partial',
      values: ['8', '5'],
      weight: '25 kg',
      note: 'Slow',
    })
  })
})

describe('touchItem', () => {
  it('holds every edited field as typed, and leaves the others alone', () => {
    const touches = touchItem(DONE, {}, { ...DONE, values: ['8', '6'], note: ' ' })
    expect(touches).toEqual({ value1: touch('6'), note: touch(' ') })
    const back = touchItem(DONE, touches, { ...DONE, note: ' ' })
    expect(back).toEqual({ value1: touch('7'), note: touch(' ') })
    expect(changedFields(DONE, back)).toEqual([])
  })

  it('drops the numbers typed on a stored Skipped once it is Skipped again', () => {
    const typed: ItemTouches = { status: touch('done'), value0: touch('12'), note: touch('Slow') }
    const again: ItemDraft = { ...withTouches(SKIPPED, typed), status: 'skipped' }
    expect(touchItem(SKIPPED, typed, again)).toEqual({
      status: touch('skipped'),
      note: touch('Slow'),
    })
  })
})

describe('changedFields', () => {
  it('names what differs from the stored item', () => {
    expect(changedFields(DONE, {})).toEqual([])
    expect(changedFields(DONE, { value1: touch('6'), note: touch('Slow') })).toEqual([
      'note',
      'value1',
    ])
    const partly: ItemDraft = { ...DONE, status: 'partial' }
    expect(changedFields(partly, { status: touch('done') })).toEqual(['status'])
  })

  it('takes a number typed another way as the same, and a text only spaces aside', () => {
    const stored: ItemDraft = { ...DONE, values: ['2.5', '0'], note: '2.5' }
    expect(changedFields(stored, { value0: touch('2.50'), note: touch(' 2.5') })).toEqual([])
    expect(changedFields(stored, { value1: touch(''), note: touch('2.50') })).toEqual([
      'note',
      'value1',
    ])
  })

  it('names no number or weight under a skip', () => {
    const touches: ItemTouches = {
      status: touch('skipped'),
      value0: touch('12'),
      weight: touch('5 kg'),
      note: touch('Slow'),
    }
    expect(changedFields(DONE, touches)).toEqual(['status', 'note'])
  })

  it('names every field of an item that started again from a changed plan', () => {
    const touches = startAgain(DONE, { status: touch('skipped'), note: touch('Slow') })
    expect(touches.note).toEqual(touch('Slow'))
    expect(changedFields(DONE, touches)).toEqual(['status', 'weight', 'note', 'value0', 'value1'])
  })
})

describe('settleItem', () => {
  it('drops what a reading shows as stored', () => {
    const touches: ItemTouches = { status: touch('done'), note: touch('Slow') }
    expect(settleItem(DONE, touches)).toEqual({ note: touch('Slow') })
  })

  it('drops what was saved, and keeps what changed since it was sent', () => {
    const sent: ItemTouches = { status: touch('partial'), value0: touch('6') }
    const now: ItemTouches = { ...sent, value0: touch('5') }
    const stored: ItemDraft = { ...DONE, status: 'partial', values: ['6', '7'] }
    expect(settleItem(stored, now, sent, ['status', 'value0'])).toEqual({ value0: touch('5') })
  })

  it('keeps a number that was not sent, and drops one that is stored anyway', () => {
    const touches: ItemTouches = { value0: touch('12'), value1: touch('7') }
    expect(settleItem(DONE, touches, touches, ['status'])).toEqual({ value0: touch('12') })
  })

  it('keeps an item that started again from a changed plan while the save ran', () => {
    const fresh = startAgain(DONE, {})
    expect(settleItem(DONE, fresh, {}, ['status'])).toEqual(fresh)
    expect(settleItem(DONE, fresh, fresh, Object.keys(fresh))).toEqual({})
  })
})

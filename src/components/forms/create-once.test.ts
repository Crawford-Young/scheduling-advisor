import { beforeEach, describe, expect, it, vi } from 'vitest'

const { createEventMock, toastErrorMock } = vi.hoisted(() => ({
  createEventMock: vi.fn(),
  toastErrorMock: vi.fn(),
}))
vi.mock('@/lib/ui', () => ({ toast: { error: toastErrorMock } }))
vi.mock('@/server/actions/events', () => ({ createEvent: createEventMock }))

import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { ALREADY_SAVED } from '@/lib/already-saved'
import { SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import {
  EARLIER_TRY_REFUSED,
  NOT_SENT_AGAIN,
  createEventOnce,
  noticeNotCreated,
  openCreateForm,
  sendTry,
  type CreateForm,
  type CreateKind,
} from './create-once'

const INPUT = {
  title: 'Swim',
  startAt: '2026-07-06T09:00:00.000Z',
  endAt: '2026-07-06T10:00:00.000Z',
  allDay: false,
  color: null,
  location: null,
  description: null,
  visibility: 'private' as const,
  fixed: false,
}

/** The row a stored `INPUT` reads back as, with `changed` in it. */
function rowOf(changed: object): object {
  const times = { startAt: new Date(INPUT.startAt), endAt: new Date(INPUT.endAt) }
  return { ...openCreateForm().leftOut, ...INPUT, ...times, ...changed }
}

const lost = (): Promise<never> => Promise.reject(new TypeError('Failed to fetch'))
const signedOut = (): Promise<never> => Promise.reject(new Error(SIGNED_OUT_ACTION_MESSAGE))

/** One more try of `INPUT` with `typed` in it, answered with the row that has `stored`. */
async function tryAgain(
  form: CreateForm,
  typed: object,
  stored: object,
): Promise<{ row: object; result: object }> {
  const row = rowOf(stored)
  createEventMock.mockResolvedValueOnce({ data: row })
  const save = (): Promise<object> => createEventOnce(form, { ...INPUT, ...typed })
  return { row, result: await sendTry(form, 'event', save) }
}

/** A form whose first try had no answer. */
async function afterLostTry(duplicateOf?: string): Promise<CreateForm> {
  const form = openCreateForm(duplicateOf)
  createEventMock.mockImplementationOnce(lost)
  await sendTry(form, 'event', () => createEventOnce(form, INPUT)).catch(() => undefined)
  return form
}

beforeEach(() => {
  vi.resetAllMocks()
})

describe('createEventOnce', () => {
  it('sends one id and one source on every try, and another id for another form', async () => {
    const form = await afterLostTry('source')
    const { row, result } = await tryAgain(form, { title: 'Swim club' }, { title: 'Swim club' })
    const named = { id: form.eventId, duplicateOf: 'source' }
    expect(createEventMock.mock.calls).toEqual([
      [{ ...INPUT, ...named }],
      [{ ...INPUT, ...named, title: 'Swim club' }],
    ])
    expect(result).toEqual({ data: row })
    expect(openCreateForm().eventId).not.toBe(form.eventId)
  })

  it('names each field a stored event has otherwise, the ones left out included', async () => {
    const stored = { title: 'Swim team', startAt: null, tracked: true, details: [{ id: 'b1' }] }
    const { row, result } = await tryAgain(await afterLostTry(), { title: 'Swim club' }, stored)
    expect(result).toEqual({
      error: ALREADY_SAVED,
      stored: row,
      differing: expect.arrayContaining(Object.keys(stored)) as string[],
    })
    expect(result).toHaveProperty('differing.length', Object.keys(stored).length)
  })

  it('takes the answer to a first try as it is: a copy may be stored stricter', async () => {
    const form = openCreateForm('source')
    const { row, result } = await tryAgain(form, { visibility: 'public' }, {})
    expect(result).toEqual({ data: row })
  })

  const note = (more: object): object => ({ id: 'b1', kind: 'note', text: 'Cap', ...more })
  it.each([
    ['spaces at the ends', { location: 'Pool' }, { location: 'Pool ' }],
    ['text of spaces alone', { description: null }, { description: '  ' }],
    ['one instant spelled otherwise', { startAt: '2026-07-06T11:00:00+02:00' }, {}],
    ['a switch left out', { details: [note({ shared: false })] }, { details: [note({})] }],
  ])('reads %s as the same', async (_, typed, stored) => {
    const { row, result } = await tryAgain(await afterLostTry(), typed, stored)
    expect(result).toEqual({ data: row })
  })

  it('passes a refusal on, and can be sent again', async () => {
    const form = await afterLostTry()
    createEventMock.mockResolvedValueOnce({ error: 'Too many requests' })
    await expect(createEventOnce(form, INPUT)).resolves.toEqual({ error: 'Too many requests' })
    expect((await tryAgain(form, {}, {})).result).toHaveProperty('data')
  })
})

/** What each notice that is more than one short line is shown with. */
const LONG = { duration: 15_000, className: 'whitespace-pre-line' }

describe('noticeNotCreated', () => {
  const refused = { error: 'refused' }
  const saved = { error: ALREADY_SAVED, stored: rowOf({}), differing: ['title'] }

  it('shows the failure of a first try as any other notice', () => {
    noticeNotCreated(refused, openCreateForm(), 'Failed', false)
    expect(toastErrorMock.mock.calls).toEqual([['Failed']])
  })

  it.each([
    ['an earlier try', refused, EARLIER_TRY_REFUSED],
    ['a save that was not sent', { error: NOT_SENT_AGAIN }, NOT_SENT_AGAIN],
    ['a saved event, a line for each field', saved, `${ALREADY_SAVED}\nStored title: Swim.`],
  ])('leaves time to read of %s', async (_, result, text) => {
    noticeNotCreated(result, await afterLostTry(), 'Failed', false)
    expect(toastErrorMock.mock.calls).toEqual([[text, LONG]])
  })
})

describe('sendTry', () => {
  it('runs nothing once the event is known to be saved otherwise', async () => {
    const form = await afterLostTry()
    const { result } = await tryAgain(form, {}, { title: 'Swim team' })
    const save = vi.fn()
    await expect(sendTry(form, 'series', save)).resolves.toBe(result)
    expect(save).not.toHaveBeenCalled()
  })

  const KINDS: readonly CreateKind[] = ['event', 'events', 'series']
  it.each<[CreateKind, readonly CreateKind[]]>([
    ['event', ['event']],
    ['series', ['series']],
    ['events', []],
  ])('after %s with no answer sends only %j, however often it is asked', async (lostKind, sent) => {
    const form = openCreateForm()
    await expect(sendTry(form, lostKind, lost)).rejects.toThrow('Failed to fetch')
    for (const kind of [...KINDS, ...KINDS]) {
      const save = vi.fn().mockResolvedValue({ error: 'refused' })
      const isSent = sent.includes(kind)
      await expect(sendTry(form, kind, save)).resolves.toEqual({
        error: isSent ? 'refused' : NOT_SENT_AGAIN,
      })
      expect(save).toHaveBeenCalledTimes(isSent ? 1 : 0)
    }
  })

  it.each([
    ['a refusal', () => Promise.resolve({ error: 'refused' })],
    ['a signed-out answer', signedOut],
    ['an older build', () => Promise.reject(new UnrecognizedActionError('not found'))],
  ])('sends any kind after %s, which stored nothing', async (_, save) => {
    const form = openCreateForm()
    await sendTry<object>(form, 'events', save).catch(() => undefined)
    for (const kind of KINDS) {
      await expect(sendTry(form, kind, () => Promise.resolve('sent'))).resolves.toBe('sent')
    }
  })
})

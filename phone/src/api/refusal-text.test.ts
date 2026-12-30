import { refusalText, type RefusedAction } from '@/pure/refusal-text'

import schema from './schema.json'

const ROUTES: readonly (readonly [RefusedAction, readonly string[]])[] = [
  ['create', schema.routes.createEvent.errors],
  ['edit', schema.routes.editEvent.errors],
  ['delete', schema.routes.deleteEvent.errors],
  ['preview', schema.routes.getSeriesDeletePreview.errors],
]
/** What reads as no answer (the sign-in, the limit, the server), or is a mistake of the app. */
const GENERAL = [
  'unauthorized',
  'too_many_requests',
  'server_error',
  'invalid_request',
  'method_not_allowed',
  'payload_too_large',
  'unsupported_media_type',
]

describe.each(ROUTES)('%s', (action, codes) => {
  const general = refusalText(undefined, action)

  it('has a sentence for a code it does not know', () => {
    expect(general).toMatch(/^[A-Z].*\.$/)
    expect(refusalText('made_up_later', action)).toBe(general)
    expect(refusalText('toString', action)).toBe(general)
  })

  it.each(codes.filter((code) => !GENERAL.includes(code)))(
    'has its own sentence for %s',
    (code) => {
      const text = refusalText(code, action)
      expect(text).not.toBe(general)
      expect(text).toMatch(/^[A-Z].*\.$/)
      expect(text).not.toMatch(/[\u2013\u2014]| - /)
    },
  )
})

it('says what did not happen', () => {
  expect(refusalText(undefined, 'create')).toBe('The event was not saved.')
  expect(refusalText(undefined, 'edit')).toBe('The change was not saved.')
  expect(refusalText(undefined, 'delete')).toBe('The event was not deleted.')
  expect(refusalText('event_fixed', 'edit')).toBe('This event is fixed, so it was not changed.')
  expect(refusalText('event_fixed', 'delete')).toBe('This event is fixed, so it was not deleted.')
})

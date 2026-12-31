import { unknownText } from './unknown-text'

it('says that nothing is known to be saved, whatever went wrong', () => {
  expect(unknownText('offline', 'create')).toBe(
    'There is no connection, so the event may not be saved. What you entered is still here.',
  )
  expect(unknownText('server', 'edit')).toBe(
    'Cybond did not answer, so the change may not be saved. What you entered is still here.',
  )
  expect(unknownText('unreadable', 'edit')).toBe(unknownText('server', 'edit'))
  expect(unknownText('offline', 'delete')).toBe(
    'There is no connection, so the event may still be there.',
  )
  expect(unknownText('offline', 'preview')).toBe(
    'There is no connection, so the series could not be looked up. Nothing was deleted.',
  )
})

it('has words of its own for too many tries and an ended sign-in', () => {
  expect(unknownText('rate_limited', 'delete')).toBe(
    'That was a lot at once, so the event may still be there. Wait a moment.',
  )
  expect(unknownText('unauthorized', 'edit')).toBe(
    'You are signed out, so the change may not be saved. What you entered is still here.',
  )
})

import { allDone } from './all-done'

it('waits for every one before it rejects', async () => {
  let finish = (): void => undefined
  const slow = new Promise<void>((resolve) => {
    finish = resolve
  })
  const ended = jest.fn()
  const all = allDone([Promise.reject(new Error('full')), slow]).catch(ended)

  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(ended).not.toHaveBeenCalled()
  finish()
  await all
  expect(ended).toHaveBeenCalledWith(new Error('full'))
})

it('resolves when all of them did', async () => {
  await expect(allDone([Promise.resolve(), Promise.resolve()])).resolves.toBeUndefined()
})

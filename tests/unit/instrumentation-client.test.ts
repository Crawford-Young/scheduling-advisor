import { expect, it, vi } from 'vitest'

// #799: `popstate` listeners on window run in the order they were added, and the
// router adds its own as the page hydrates. Next loads this file before that, so
// the guard hears the browser's Back first and can keep it from the router.
it('adds the Back guard listener as it loads', async () => {
  const add = vi.spyOn(window, 'addEventListener')
  await import('@/instrumentation-client')
  expect(add.mock.calls.map(([type]) => type)).toContain('popstate')
  add.mockRestore()
})

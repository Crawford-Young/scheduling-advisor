/** What `installWebLocks` gives a test: a way to hold a lock as another tab would. */
export interface WebLocks {
  /** Takes the lock `name` and keeps it until the returned function is called. */
  readonly holdElsewhere: (name: string) => () => void
}

/**
 * Gives the test browser `navigator.locks`, which happy-dom lacks: exclusive
 * locks by name, granted in the order asked, where `signal` gives up a request
 * that is still waiting and does nothing once the lock is granted.
 */
export function installWebLocks(): WebLocks {
  const lastHeld = new Map<string, Promise<unknown>>()

  async function request<T>(
    name: string,
    options: { readonly signal?: AbortSignal },
    work: () => Promise<T>,
  ): Promise<T> {
    const { signal } = options
    const before = lastHeld.get(name) ?? Promise.resolve()
    const gaveUp = new Promise<'gave up'>((resolve) => {
      signal?.addEventListener('abort', () => resolve('gave up'))
    })
    const turn = Promise.race([before.then(() => 'granted' as const), gaveUp])
    const run = turn.then((outcome) => {
      if (outcome === 'gave up') throw signal!.reason
      return work()
    })
    // The next request waits for this one to end and, when this one gave up
    // early, for the holder it was itself waiting on.
    lastHeld.set(name, Promise.all([before, run.catch(() => undefined)]))
    return run
  }

  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true })
  return {
    holdElsewhere: (name) => {
      let release = (): void => {}
      void request(name, {}, () => new Promise<void>((resolve) => (release = resolve)))
      return () => release()
    },
  }
}

export function removeWebLocks(): void {
  Reflect.deleteProperty(navigator, 'locks')
}

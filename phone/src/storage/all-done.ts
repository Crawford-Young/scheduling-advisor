/** Rejects like `Promise.all`, but only once every one has ended: nothing still runs after it. */
export async function allDone(work: readonly Promise<void>[]): Promise<void> {
  await Promise.allSettled(work)
  await Promise.all(work)
}

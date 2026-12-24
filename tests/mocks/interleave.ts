import { AsyncLocalStorage } from 'node:async_hooks'

// Runs a few async actors in every order their steps can take, for tests only.
// An actor stops at each `step()` it reaches (from anywhere in its own async
// work) until the schedule lets it go on, so one actor moves at a time and a
// schedule replays exactly.

type Actor = () => Promise<void>

interface Choice {
  readonly options: number
  taken: number
}

export class Interleaver {
  private readonly current = new AsyncLocalStorage<number>()
  private readonly parked = new Map<number, () => void>()
  private arrived: () => void = () => undefined

  /** Waits for this actor's turn. Outside `everyOrder` it does nothing. */
  step(): Promise<void> {
    const actor = this.current.getStore()
    if (actor === undefined) return Promise.resolve()
    return new Promise((resolve) => {
      this.parked.set(actor, resolve)
      this.arrived()
    })
  }

  /**
   * Calls `run` once per possible order. `run` sets up fresh state, answers the
   * actors, and `check` looks at the end state. Answers how many orders ran.
   */
  async everyOrder(
    run: () => { actors: readonly Actor[]; check: () => void | Promise<void> },
  ): Promise<number> {
    const choices: Choice[] = []
    let orders = 0
    do {
      const { actors, check } = run()
      await this.play(actors, choices)
      await check()
      orders += 1
      // The next order: the last choice that has an option left takes it.
      while (choices.length > 0 && choices.at(-1)!.taken === choices.at(-1)!.options - 1) {
        choices.pop()
      }
      if (choices.length > 0) choices.at(-1)!.taken += 1
    } while (choices.length > 0)
    return orders
  }

  private async play(actors: readonly Actor[], choices: Choice[]): Promise<void> {
    const failures: unknown[] = []
    this.parked.clear()
    // Resolves when the one actor that moves has stopped at a step or finished.
    const moved = (go: () => void): Promise<void> =>
      new Promise((resolve) => {
        this.arrived = resolve
        go()
      })
    for (const [index, actor] of actors.entries()) {
      await moved(() => {
        void this.current
          .run(index, actor)
          .catch((error: unknown) => failures.push(error))
          .finally(() => this.arrived())
      })
    }
    for (let turn = 0; this.parked.size > 0; turn += 1) {
      const waiting = [...this.parked.keys()].sort((a, b) => a - b)
      const choice = (choices[turn] ??= { options: waiting.length, taken: 0 })
      const chosen = waiting[choice.taken]!
      const go = this.parked.get(chosen)!
      this.parked.delete(chosen)
      await moved(go)
    }
    if (failures.length > 0) throw failures[0]
  }
}

import { afterEach, describe, expect, it, vi } from 'vitest'
import { watchDayHeaderExpansion } from './day-header-expansion'

// The library's header markup: a region whose first `.grid` holds the day
// header buttons, each a toggle with `aria-pressed`.
interface MountedHeaders {
  readonly wrapper: HTMLElement
  readonly buttons: readonly HTMLButtonElement[]
}

function mountHeaders(pressed: readonly boolean[]): MountedHeaders {
  const wrapper = document.createElement('div')
  const region = document.createElement('div')
  region.setAttribute('role', 'region')
  const row = document.createElement('div')
  row.className = 'grid'
  const buttons = pressed.map((on) => {
    const button = document.createElement('button')
    button.setAttribute('aria-pressed', String(on))
    row.append(button)
    return button
  })
  region.append(row)
  wrapper.append(region)
  document.body.append(wrapper)
  return { wrapper, buttons }
}

/** Lets the MutationObserver's queued records reach its callback. */
async function flushObserver(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

afterEach(() => {
  document.body.innerHTML = ''
})

describe('watchDayHeaderExpansion', () => {
  it('ignores a detached ref', () => {
    expect(watchDayHeaderExpansion(vi.fn())(null)).toBeUndefined()
  })

  it('reports a header already held when it attaches', () => {
    const { wrapper } = mountHeaders([false, true])
    const onChange = vi.fn()
    watchDayHeaderExpansion(onChange)(wrapper)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(true)
  })

  it('reports only changes, and nothing once detached', async () => {
    const { wrapper, buttons } = mountHeaders([false, false])
    const onChange = vi.fn()
    const detach = watchDayHeaderExpansion(onChange)(wrapper)!
    expect(onChange).not.toHaveBeenCalled()
    buttons[1]!.setAttribute('aria-pressed', 'true')
    await flushObserver()
    expect(onChange).toHaveBeenLastCalledWith(true)
    // A chip or other aria-pressed control outside the header row is not a hold.
    const other = document.createElement('button')
    other.setAttribute('aria-pressed', 'true')
    wrapper.append(other)
    buttons[1]!.setAttribute('aria-pressed', 'false')
    await flushObserver()
    expect(onChange).toHaveBeenLastCalledWith(false)
    expect(onChange).toHaveBeenCalledTimes(2)
    detach()
    buttons[0]!.setAttribute('aria-pressed', 'true')
    await flushObserver()
    expect(onChange).toHaveBeenCalledTimes(2)
  })
})

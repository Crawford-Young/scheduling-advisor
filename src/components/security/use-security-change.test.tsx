import { act, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useSecurityChange } from './use-security-change'

const pending = vi.hoisted(() => ({ finish: (): void => undefined }))

function Harness(): React.JSX.Element {
  const { busy, change, anchor } = useSecurityChange()
  const run = (): Promise<{ readonly done: true }> =>
    new Promise((resolve) => {
      pending.finish = () => resolve({ done: true })
    })
  return (
    <>
      <button ref={anchor} disabled={busy} onClick={() => change(run, () => undefined)}>
        Change
      </button>
      <button>Other</button>
    </>
  )
}

const button = (name: string): HTMLElement => screen.getByRole('button', { name })

describe('useSecurityChange', () => {
  it.each([
    ['gives the focus back when the change dropped it', false, 'Change'],
    ['leaves the focus where the person has moved it', true, 'Other'],
  ])('%s', async (_case, moves, focused) => {
    render(<Harness />)
    act(() => button('Change').click())
    expect(button('Change')).toBeDisabled()
    if (moves) act(() => button('Other').focus())
    else act(() => (document.activeElement as HTMLElement).blur())
    await act(async () => pending.finish())
    expect(button('Change')).toBeEnabled()
    expect(button(focused)).toHaveFocus()
  })
})

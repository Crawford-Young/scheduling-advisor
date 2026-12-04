import { render, screen } from '@testing-library/react'
import { act } from 'react'
import { describe, expect, it } from 'vitest'
import { SplashProvider, useSplash } from '@/components/splash/splash-provider'

function Probe(): React.JSX.Element {
  const { splashActive, showSplash, endSplash } = useSplash()
  return (
    <div>
      <span data-testid="state">{splashActive ? 'on' : 'off'}</span>
      <button onClick={showSplash}>show</button>
      <button onClick={endSplash}>end</button>
    </div>
  )
}

function SettledProbe(): React.JSX.Element {
  const { splashSettled, showSplash, endSplash, skipSplash } = useSplash()
  return (
    <div>
      <span data-testid="settled">{splashSettled ? 'settled: yes' : 'settled: no'}</span>
      <button onClick={showSplash}>show</button>
      <button onClick={endSplash}>end</button>
      <button onClick={skipSplash}>skip</button>
    </div>
  )
}

describe('SplashProvider', () => {
  it('starts inactive, toggles via showSplash/endSplash', async () => {
    render(
      <SplashProvider>
        <Probe />
      </SplashProvider>,
    )
    expect(screen.getByTestId('state')).toHaveTextContent('off')
    await act(async () => screen.getByText('show').click())
    expect(screen.getByTestId('state')).toHaveTextContent('on')
    await act(async () => screen.getByText('end').click())
    expect(screen.getByTestId('state')).toHaveTextContent('off')
  })

  it('useSplash throws outside the provider', () => {
    expect(() => render(<Probe />)).toThrow('useSplash must be used within SplashProvider')
  })

  // cybond-specs#8: the one-time sharing setup step waits for the splash to be
  // settled (ended, or skipped because it will not play this session), so it
  // never opens in the gap before the splash's own effect decides to play.
  it('is unsettled until the splash ends, then settled', async () => {
    render(
      <SplashProvider>
        <SettledProbe />
      </SplashProvider>,
    )
    expect(screen.getByTestId('settled')).toHaveTextContent('settled: no')
    await act(async () => screen.getByText('show').click())
    expect(screen.getByTestId('settled')).toHaveTextContent('settled: no')
    await act(async () => screen.getByText('end').click())
    expect(screen.getByTestId('settled')).toHaveTextContent('settled: yes')
  })

  it('is settled by skipSplash without ever playing', async () => {
    render(
      <SplashProvider>
        <SettledProbe />
      </SplashProvider>,
    )
    await act(async () => screen.getByText('skip').click())
    expect(screen.getByTestId('settled')).toHaveTextContent('settled: yes')
  })
})

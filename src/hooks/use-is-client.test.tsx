import { render } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { useIsClient } from './use-is-client'

function Probe(): React.JSX.Element {
  return <span>{useIsClient() ? 'client' : 'server'}</span>
}

describe('useIsClient', () => {
  it('is false in a server render', () => {
    expect(renderToString(<Probe />)).toContain('server')
  })

  it('is true once rendered in the browser, and unmounts cleanly', () => {
    const { container, unmount } = render(<Probe />)
    expect(container).toHaveTextContent('client')
    unmount()
  })
})

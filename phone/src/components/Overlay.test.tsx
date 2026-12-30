import { act, render, screen } from '@testing-library/react-native'
import type { ReactElement } from 'react'
import { AccessibilityInfo, BackHandler, Keyboard, Platform, Text } from 'react-native'

import { useGuardedBack } from '@/features/session/check-in/useCheckInForm'

import { Overlay, Title, UnderOverlays } from './Overlay'

const handlers: Parameters<typeof BackHandler.addEventListener>[1][] = []

/** Android asks the last one that listens first, and goes on until one takes it. */
function pressBack(): void {
  handlers.findLast((handler) => handler({} as never) === true)
}

function Form({ onBack }: { readonly onBack: () => void }): ReactElement {
  useGuardedBack({ hasEntries: false, saving: false, onBack })
  return <Text>Form</Text>
}

interface AppProps {
  readonly onForm?: () => void
  readonly onOverlay?: (() => void) | undefined
}

function App({ onForm, onOverlay }: AppProps): ReactElement {
  return (
    <>
      <UnderOverlays>{onForm ? <Form onBack={onForm} /> : <Text>Today</Text>}</UnderOverlays>
      {onOverlay ? (
        <Overlay onBack={onOverlay}>
          <Title className="text-lg">Question</Title>
        </Overlay>
      ) : null}
    </>
  )
}

/** What Android's screen reader leaves out; an iPhone's goes by `accessibilityViewIsModal`. */
const hiddenOnAndroid = () =>
  screen.container.queryAll(({ props }) => props['aria-hidden'] === true)

beforeEach(() => {
  handlers.length = 0
  jest.replaceProperty(Platform, 'OS', 'android')
  jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_, handler) => {
    handlers.push(handler)
    return { remove: () => void handlers.splice(handlers.indexOf(handler), 1) }
  })
})
afterEach(() => jest.restoreAllMocks())

it('hides what is under it only while it is up', async () => {
  const app = await render(<App />)
  expect(screen.getByText('Today')).toBeOnTheScreen()

  await app.rerender(<App onOverlay={jest.fn()} />)
  expect(screen.queryByText('Today')).toBeNull()
  expect(hiddenOnAndroid()).toHaveLength(1)
  expect(screen.getByRole('header', { name: 'Question' })).toBeOnTheScreen()

  await app.rerender(<App />)
  expect(hiddenOnAndroid()).toHaveLength(0)
  expect(screen.getByText('Today')).toBeOnTheScreen()
})

it('puts the keyboard away and moves the screen reader to its title', async () => {
  const dismiss = jest.spyOn(Keyboard, 'dismiss')
  const focus = jest.spyOn(AccessibilityInfo, 'sendAccessibilityEvent').mockClear()
  await render(<App onOverlay={jest.fn()} />)
  expect(dismiss).toHaveBeenCalledTimes(1)
  expect(focus.mock.calls.map(([, event]) => event)).toEqual(['focus'])
})

it("takes Android's back, with what it does now, also from a form that opened under it", async () => {
  const [first, now, onForm] = [jest.fn(), jest.fn(), jest.fn()]
  const app = await render(<App onOverlay={first} />)
  await app.rerender(<App onForm={onForm} onOverlay={now} />)
  await act(pressBack)
  expect(now).toHaveBeenCalledTimes(1)
  expect(first).not.toHaveBeenCalled()
  expect(onForm).not.toHaveBeenCalled()

  await app.rerender(<App onForm={onForm} />)
  await act(pressBack)
  expect(onForm).toHaveBeenCalledTimes(1)
})

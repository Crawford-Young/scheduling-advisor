import { act, fireEvent, render, screen } from '@testing-library/react-native'
import { useCallback, type ReactElement } from 'react'
import { Text } from 'react-native'

import { Sheet, SheetHost, useSheetBack } from './Sheet'

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, left: 0, right: 0, bottom: 0 }),
}))

const HIDDEN = { includeHiddenElements: true }
const START = 300

/** One finger that went from the start by this much. */
function touch(dx: number, dy: number, time: number): object {
  return {
    nativeEvent: { touches: [{}] },
    touchHistory: {
      numberActiveTouches: 1,
      indexOfSingleActiveTouch: 0,
      mostRecentTimeStamp: time,
      touchBank: [
        {
          touchActive: true,
          startPageX: START,
          startPageY: START,
          startTimeStamp: 1,
          previousPageX: START,
          previousPageY: START,
          previousTimeStamp: 1,
          currentPageX: START + dx,
          currentPageY: START + dy,
          currentTimeStamp: time,
        },
      ],
    },
  }
}

/** Puts a finger on the handle, moves it and lets go. Answers whether the sheet took it. */
async function pull(dx: number, dy: number): Promise<boolean> {
  const handlers = screen.getByTestId('sheet-handle', HIDDEN).props as Record<
    string,
    (event: object) => unknown
  >
  handlers.onStartShouldSetResponderCapture!(touch(0, 0, 1))
  const takes = handlers.onMoveShouldSetResponderCapture!(touch(dx, dy, 2)) as boolean
  if (takes) {
    await act(async () => {
      handlers.onResponderGrant!(touch(0, 0, 2))
      handlers.onResponderMove!(touch(dx, dy, 3))
      handlers.onResponderRelease!(touch(dx, dy, 4))
    })
  }
  return takes
}

/** The phone's back, which the system gives to the modal. */
const back = () =>
  fireEvent(screen.container.queryAll(({ type }) => type === 'Modal')[0]!, 'requestClose')

async function show(): Promise<jest.Mock> {
  const onClose = jest.fn()
  await render(
    <SheetHost>
      <Sheet onClose={onClose}>
        <Text>Inside</Text>
      </Sheet>
    </SheetHost>,
  )
  return onClose
}

it('is closed by the back of the phone', async () => {
  const onClose = await show()
  await back()

  expect(onClose).toHaveBeenCalledTimes(1)
})

it('gives the back to what is in it now, and to nothing once that is gone', async () => {
  const onBack = jest.fn()
  function Taker(): ReactElement {
    useSheetBack(
      useCallback(() => {
        onBack()
      }, []),
    )
    return <Text>Taker</Text>
  }
  const view = await render(
    <SheetHost>
      <Text>Inside</Text>
      <Taker />
    </SheetHost>,
  )
  await back()
  await view.rerender(
    <SheetHost>
      <Text>Inside</Text>
    </SheetHost>,
  )
  await back()

  expect(onBack).toHaveBeenCalledTimes(1)
})

it('draws without a host too, where there is no back to take', async () => {
  await render(
    <Sheet onClose={jest.fn()}>
      <Text>Inside</Text>
    </Sheet>,
  )

  expect(screen.getByText('Inside')).toBeOnTheScreen()
})

it('is closed by a pull down', async () => {
  const onClose = await show()

  expect(await pull(5, 60)).toBe(true)
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('stays after a short pull', async () => {
  const onClose = await show()

  expect(await pull(0, 20)).toBe(true)
  expect(onClose).not.toHaveBeenCalled()
})

it.each([
  ['up', 0, -60],
  ['to the side', 60, 40],
])('leaves a finger that goes %s', async (_name, dx, dy) => {
  const onClose = await show()

  expect(await pull(dx, dy)).toBe(false)
  expect(onClose).not.toHaveBeenCalled()
})

it('waits a moment with what comes right after it was closed, and loses nothing', async () => {
  jest.useFakeTimers()
  const inside = (text: string | null) => (
    <SheetHost>{text === null ? null : <Text>{text}</Text>}</SheetHost>
  )
  const { rerender } = await render(inside('Question'))
  await rerender(inside(null))
  await rerender(inside('Answer'))
  expect(screen.queryByText('Answer')).toBeNull()

  await act(() => jest.advanceTimersByTimeAsync(250))
  expect(screen.getByText('Answer')).toBeOnTheScreen()
  jest.useRealTimers()
})

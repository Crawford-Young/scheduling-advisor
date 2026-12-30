import { render, screen } from '@testing-library/react-native'
import { useSession } from '@/data/session-store'
import type { SignedInData } from '@/data/signed-in'
import { SignedInContext } from '@/data/signed-in-context'
import { useWeek } from '@/data/useWeek'
import { TodayScreen } from './TodayScreen'
import { makeWeek } from './testing'

jest.mock('@/data/DataProvider', () => ({ useData: () => ({ checkIns: null }) }))
jest.mock('@/data/useWaitingCheckIns', () => ({ useWaitingEvents: () => new Set() }))
jest.mock('./useCheckInProblems', () => ({ useCheckInProblems: () => [] }))
jest.mock('@/data/useWeek', () => ({ useWeek: jest.fn() }))
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, left: 0, right: 0, bottom: 34 }),
}))

it('shows the loaded week', async () => {
  jest.mocked(useWeek).mockReturnValue(makeWeek())

  await render(<TodayScreen />)

  expect(screen.getByRole('header', { name: 'Tuesday, January 5' })).toBeOnTheScreen()
})

it.each(['demo', 'signed-out'] as const)('marks only the demo (%s)', async (mode) => {
  useSession.setState({ mode })
  jest.mocked(useWeek).mockReturnValue(makeWeek())

  await render(<TodayScreen />)

  expect(screen.queryAllByText('Demo')).toHaveLength(mode === 'demo' ? 1 : 0)
})

it.each(['demo', 'signed-out'] as const)('marks only the demo while loading (%s)', async (mode) => {
  useSession.setState({ mode })
  jest.mocked(useWeek).mockReturnValue({ status: 'loading' })

  await render(<TodayScreen />)

  expect(screen.queryAllByText('Demo')).toHaveLength(mode === 'demo' ? 1 : 0)
})

it.each([
  ['the day', makeWeek()],
  ['a day that did not load', { status: 'error', reason: 'offline', retry: jest.fn() }],
] as const)('asks about check-ins of an earlier sign-in above %s', async (_what, week) => {
  jest.mocked(useWeek).mockReturnValue(week)
  const earlier = { asks: () => true, subscribe: () => () => undefined }

  await render(
    <SignedInContext value={{ earlier } as unknown as SignedInData}>
      <TodayScreen />
    </SignedInContext>,
  )

  expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled()
})

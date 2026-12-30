import { render, screen } from '@testing-library/react-native'
import { useSession } from '@/data/session-store'
import { useWeek } from '@/data/useWeek'
import { TodayScreen } from './TodayScreen'
import { makeWeek } from './testing'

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

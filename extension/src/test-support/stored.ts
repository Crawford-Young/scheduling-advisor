import type { FakeCybond } from './fake-cybond'

const HALF_HOUR_MS = 1_800_000

/** What the extension keeps after a sign-in to `cybond` and one good check at `time`. */
export function blockingState(cybond: FakeCybond, time: number): Record<string, unknown> {
  return {
    session: {
      id: 's1',
      accessToken: cybond.accessToken,
      refreshToken: cybond.refreshToken,
      expiresAt: time + HALF_HOUR_MS,
    },
    list: { ...cybond.list, fetchedAt: time },
    lastCheck: { at: time, problem: null },
  }
}

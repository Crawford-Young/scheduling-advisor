import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { localEndOfDay } from '@/lib/local-end-of-day'

let savedTz: string | undefined

function useZone(zone: string): void {
  process.env.TZ = zone
}

beforeEach(() => {
  savedTz = process.env.TZ
})
afterEach(() => {
  if (savedTz === undefined) delete process.env.TZ
  else process.env.TZ = savedTz
})

describe('localEndOfDay', () => {
  it('is 23:59:59.999 local on an ordinary day', () => {
    useZone('America/New_York')
    const end = localEndOfDay('2026-01-07')
    expect([end.getFullYear(), end.getMonth(), end.getDate()]).toEqual([2026, 0, 7])
    expect([end.getHours(), end.getMinutes(), end.getSeconds(), end.getMilliseconds()]).toEqual([
      23, 59, 59, 999,
    ])
  })

  it.each(['America/Nuuk', 'America/Scoresbysund'])(
    'stays on the Saturday of a day-ending spring-forward gap (%s)',
    (zone) => {
      useZone(zone)
      // Sat 28 Mar 2026: 23:00 -> 00:00 skips 23:59, which Date moves to Sunday 00:59.
      const end = localEndOfDay('2026-03-28')
      expect(end.getDate()).toBe(28)
      expect(end.getDay()).toBe(6)
      // The last instant before the gap: 22:59:59.999 local.
      expect([end.getHours(), end.getMinutes(), end.getSeconds(), end.getMilliseconds()]).toEqual([
        22, 59, 59, 999,
      ])
      // Sunday 00:00 is not covered.
      expect(end.getTime()).toBeLessThan(new Date(2026, 2, 29, 0, 0).getTime())
    },
  )

  it('takes the later 23:59 of a day-ending fall-back overlap', () => {
    useZone('America/Santiago')
    const end = localEndOfDay('2026-04-04')
    expect(end.getDate()).toBe(4)
    expect([end.getHours(), end.getMinutes(), end.getSeconds(), end.getMilliseconds()]).toEqual([
      23, 59, 59, 999,
    ])
    expect(new Date(end.getTime() + 1).getDate()).toBe(5)
  })
})

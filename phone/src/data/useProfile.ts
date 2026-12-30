import { useQuery, type UseQueryResult } from '@tanstack/react-query'

import type { Profile } from '@/pure/types'

import { useData } from './DataProvider'
import { dataOf, profileKey } from './queries'

/** Whose data this is, loaded once for all screens. */
export function useProfile(): UseQueryResult<Profile> {
  const { mode, source, ready } = useData()
  return useQuery({
    queryKey: profileKey(mode),
    queryFn: () => dataOf(source.getProfile()),
    enabled: ready,
  })
}

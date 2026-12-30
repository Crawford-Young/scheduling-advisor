import { useQuery } from '@tanstack/react-query'

import { useData } from './DataProvider'
import { dataOf, eventKey } from './queries'

/** The words kept with an event, which the list of events leaves out. */
export function useEventDescription(eventId: string | null): string | null | undefined {
  const { mode, source } = useData()
  const event = useQuery({
    queryKey: eventKey(mode, eventId ?? ''),
    queryFn: () => dataOf(source.getEvent(eventId!)),
    enabled: eventId !== null,
  })

  return event.data?.description
}

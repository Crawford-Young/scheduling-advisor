import { useState } from 'react'

import { isDoubleTap } from '@/pure/double-tap'

/** `act`, but not under the second half of the tap that the caller's screen came up under. */
export function useNotAtOnce(act: () => void): () => void {
  const [upSinceMs] = useState(() => Date.now())
  return () => {
    if (!isDoubleTap(upSinceMs, Date.now())) act()
  }
}

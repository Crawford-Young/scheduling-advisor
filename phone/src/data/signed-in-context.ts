import { createContext, useContext } from 'react'

import type { SignedInData } from './signed-in'

export const SignedInContext = createContext<SignedInData | null>(null)

/** The queue and what an earlier sign-in left, of the sign-in on screen. Null in the demo. */
export const useSignedInData = (): SignedInData | null => useContext(SignedInContext)

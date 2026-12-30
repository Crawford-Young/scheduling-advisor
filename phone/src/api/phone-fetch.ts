import { fetch } from 'expo/fetch'

import type { FetchLike } from './transport'

/**
 * The phone's network. Expo's own `fetch` by name, because it ends a request at a redirect when told
 * to, on iOS and on Android. The global one is React Native's when EXPO_PUBLIC_USE_RN_FETCH is set.
 */
export const phoneFetch: FetchLike = (url, init) => fetch(url, init)

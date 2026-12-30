import type { NativeIntent } from 'expo-router'

const CALLBACK = '/oauth/callback'

/**
 * Every link into the app passes here before the router reads it. The one that ends a sign-in
 * carries its code, so the router gets only the route; the screen there reads the link itself.
 */
export const redirectSystemPath = (({ path }) => {
  const [address = ''] = path.split(/[?#]/)
  return address.endsWith(CALLBACK) ? CALLBACK : path
}) satisfies NativeIntent['redirectSystemPath']

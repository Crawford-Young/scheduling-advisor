import { SITE_URL } from '@/lib/site-routes'

/**
 * The Cybond the extension talks to, fixed when it is built. The shipped build
 * is always the live app; `build.mjs --origin=http://localhost:3000`
 * swaps this module for a local one (extension/build/bundle.mjs).
 */
export const ORIGIN: string = SITE_URL

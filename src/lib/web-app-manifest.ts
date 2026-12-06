import type { MetadataRoute } from 'next'

/**
 * The dark theme's `--background` token (rgb 9 9 11) from `@crawfordyoung/ui`.
 * The app defaults to dark, so the launch screen and title bar match the first
 * paint. The manifest is JSON, so it takes a literal, not the CSS variable;
 * `tests/unit/lib/web-app-manifest.test.ts` pins it to the library token.
 */
const DARK_BACKGROUND = '#09090b'

/**
 * Where the installed app opens: the signed-in home. A signed-out launch is
 * sent on to `/login` by the proxy, as for any app route.
 */
const START_URL = '/calendar'

/** The web app manifest (cybond-specs#5), served by `src/app/manifest.ts`. */
export function webAppManifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'Cybond',
    short_name: 'Cybond',
    description: 'Bond to what matters.',
    start_url: START_URL,
    scope: '/',
    display: 'standalone',
    background_color: DARK_BACKGROUND,
    theme_color: DARK_BACKGROUND,
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  }
}

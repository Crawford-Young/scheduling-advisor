import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { webAppManifest } from '@/lib/web-app-manifest'

const ROOT = path.resolve(__dirname, '../../..')
const PNG_WIDTH_OFFSET = 16
const PNG_HEIGHT_OFFSET = 20
const HEX_RADIX = 16
const HEX_PAIR = 2

/** The dark theme's `--background` token from the owned UI library, as #rrggbb. */
function darkBackgroundToken(): string {
  const css = readFileSync(
    path.join(ROOT, 'node_modules/@crawfordyoung/ui/dist/styles.css'),
    'utf8',
  )
  const darkBlock = css.slice(css.indexOf('.dark {'))
  const match = /--background:\s*(\d+)\s+(\d+)\s+(\d+);/.exec(darkBlock)
  if (!match) throw new Error('no dark --background token in the library styles')
  const channels = match.slice(1).map((c) => Number(c).toString(HEX_RADIX).padStart(HEX_PAIR, '0'))
  return `#${channels.join('')}`
}

/** A PNG's pixel size, read from its IHDR chunk. */
function pngSize(publicPath: string): string {
  const bytes = readFileSync(path.join(ROOT, 'public', publicPath))
  return `${bytes.readUInt32BE(PNG_WIDTH_OFFSET)}x${bytes.readUInt32BE(PNG_HEIGHT_OFFSET)}`
}

describe('webAppManifest', () => {
  const manifest = webAppManifest()

  it('names the app Cybond and opens standalone at the signed-in home', () => {
    expect(manifest).toMatchObject({
      name: 'Cybond',
      short_name: 'Cybond',
      id: '/',
      scope: '/',
      start_url: '/calendar',
      display: 'standalone',
    })
    expect(manifest.description).toBeTruthy()
  })

  it("paints the launch screen and title bar in the dark theme's background token", () => {
    expect(manifest.background_color).toBe(darkBackgroundToken())
    expect(manifest.theme_color).toBe(darkBackgroundToken())
  })

  it('offers 192 and 512 px icons plus a maskable one', () => {
    const icons = manifest.icons ?? []
    expect(icons.filter((i) => i.purpose === 'any').map((i) => i.sizes)).toEqual([
      '192x192',
      '512x512',
    ])
    expect(icons.filter((i) => i.purpose === 'maskable').map((i) => i.sizes)).toEqual(['512x512'])
  })

  it('points every icon at a PNG in public/ of the size it declares', () => {
    for (const icon of webAppManifest().icons ?? []) {
      expect(icon.type).toBe('image/png')
      expect(existsSync(path.join(ROOT, 'public', icon.src))).toBe(true)
      expect(pngSize(icon.src)).toBe(icon.sizes)
    }
  })
})

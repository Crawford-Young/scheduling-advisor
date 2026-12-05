import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import tailwindConfig from '../../tailwind.config'

const ROOT = path.resolve(__dirname, '../..')
const APP_SOURCE_DIRS = ['src/components', 'src/app'] as const

// A raw Tailwind palette class for one of the status hues (text-green-500,
// bg-emerald-500/15, dark:text-red-400, border-blue-500/30, ...). Status and
// feedback colour comes from the library's semantic tokens instead, whose
// -text shades are tuned to clear 4.5:1 in both themes.
const RAW_STATUS_PALETTE =
  /\b(?:text|bg|border|ring|fill|stroke|outline|divide|from|via|to)-(?:emerald|green|red|blue|purple|amber)-\d{2,3}\b/

function sourceFiles(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
    .filter((entry) => !/\.test\.tsx?$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
}

describe('design tokens', () => {
  it('app components use no raw status palette classes', () => {
    const offenders = APP_SOURCE_DIRS.flatMap(sourceFiles).flatMap((file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .flatMap((line, index) =>
          RAW_STATUS_PALETTE.test(line) ? [`${path.relative(ROOT, file)}:${index + 1}`] : [],
        ),
    )
    expect(offenders).toEqual([])
  })

  // The library's components (TokenChip's low/zero states among them) and this
  // app's status text use the tone-as-text utilities, so the app's Tailwind
  // config has to generate them, as the library preset does.
  it.each(['accent', 'success', 'warning', 'destructive', 'info'])(
    'generates the %s-text utility from its token',
    (tone) => {
      const colors = tailwindConfig.theme?.extend?.colors as Record<string, Record<string, string>>
      expect(colors[tone]?.text).toBe(`rgb(var(--${tone}-text) / <alpha-value>)`)
    },
  )
})

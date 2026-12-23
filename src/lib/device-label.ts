// A coarse name for the browser someone signed in with, for their own list of
// signed-in devices. Only these fixed words are ever stored: no version, no
// device model, and never the browser's own text.

type Named = readonly [pattern: RegExp, name: string]

/** In order: most browsers also claim to be Chrome, and Chrome claims to be Safari. */
const BROWSERS: readonly Named[] = [
  [/\bEdg(?:e|A|iOS)?\//, 'Edge'],
  [/\bOPR\//, 'Opera'],
  [/\bSamsungBrowser\//, 'Samsung Internet'],
  [/\b(?:Firefox|FxiOS)\//, 'Firefox'],
  [/\b(?:Chrome|CriOS)\//, 'Chrome'],
  [/\bSafari\//, 'Safari'],
]

/** In order: an iPhone claims to be a Mac, and Android claims to be Linux. */
const SYSTEMS: readonly Named[] = [
  [/\biPhone\b/, 'iPhone'],
  [/\biPad\b/, 'iPad'],
  [/\bAndroid\b/, 'Android'],
  [/\bCrOS\b/, 'ChromeOS'],
  [/\bWindows\b/, 'Windows'],
  [/\bMacintosh\b/, 'Mac'],
  [/\bLinux\b/, 'Linux'],
]

function nameIn(userAgent: string, names: readonly Named[]): string | undefined {
  return names.find(([pattern]) => pattern.test(userAgent))?.[1]
}

/** "Chrome on Windows", as much of it as is known, or null. */
export function deviceLabel(userAgent: string | null | undefined): string | null {
  if (!userAgent) return null
  const known = [nameIn(userAgent, BROWSERS), nameIn(userAgent, SYSTEMS)]
  return known.filter((name) => name !== undefined).join(' on ') || null
}

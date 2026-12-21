/** Opt-in local override: path of a Chromium binary for the browser projects. */
export const CHROMIUM_EXECUTABLE_ENV = 'PW_CHROMIUM_EXECUTABLE'

export interface ChromiumLaunchOptions {
  readonly executablePath?: string
}

/**
 * Launch options for the Chromium projects. Unset or blank adds nothing, so CI
 * keeps Playwright's own downloaded browser; set, it names the binary to run.
 */
export function chromiumLaunchOptions(
  env: Readonly<Record<string, string | undefined>>,
): ChromiumLaunchOptions {
  const executablePath = env[CHROMIUM_EXECUTABLE_ENV]?.trim()
  return executablePath ? { executablePath } : {}
}

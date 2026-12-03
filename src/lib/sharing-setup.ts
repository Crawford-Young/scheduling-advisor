// Whether the one-time sharing setup step (cybond-specs#8) still needs an
// answer. Server truth only: the `(app)` layout reads the session user's
// prefs and mounts the step when this is true — never localStorage.

interface SharingSetupPrefs {
  readonly sharingSetupAt: Date | null
}

/** True until `sharingSetupAt` is recorded; no prefs row counts as unanswered. */
export function needsSharingSetup(prefs: SharingSetupPrefs | null | undefined): boolean {
  return (prefs?.sharingSetupAt ?? null) === null
}

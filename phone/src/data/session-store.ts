/** Who uses the app: nobody yet, the demo, or a person who signed in. */
import { create, type StoreApi, type UseBoundStore } from 'zustand'

import type { SignInResult, SignOutResult } from '@/auth/session'
import { demoReminders } from '@/features/reminders/demo-reminders'
import { createAsyncStorageStore, withinLimit, type KeyValueStore } from '@/storage/key-value'
import { clearRuns } from '@/storage/kept-runs'
import { createWeekCache } from '@/storage/week-cache'

import { agreeToSignOut, type SignOutQuestion } from './sign-out'
import { getSignedIn, type SignedIn } from './signed-in'

const KEY = 'cybond.session'
const DEMO = 'demo'

/** What the sign-in screen has to say, if anything. */
export type Notice =
  /** The server ended the sign-in. */
  | { readonly kind: 'ended' }
  /** Signed out, but not everywhere. */
  | Extract<SignOutResult, { readonly kind: 'signed_out' }>
  /** Why a sign-in failed. */
  | Exclude<SignInResult, { readonly kind: 'signed_in' | 'ignored' | 'cancelled' }>

export interface Session {
  /** `starting` until what the phone keeps has been read. */
  readonly mode: 'starting' | 'signed-out' | 'demo' | 'signed-in'
  /** How many sign-ins finished since the app started: each takes its own data. */
  readonly signIns: number
  /** The browser is open, or its answer is being checked. */
  readonly signingIn: boolean
  readonly signingOut: boolean
  /** Set while a sign-out waits for the person to say what becomes of their check-ins. */
  readonly signOutQuestion: SignOutQuestion | null
  readonly notice: Notice | null
  /** How many tries of `restore` the keychain did not open for. */
  readonly unreadable: number
  /**
   * Picks up where the app was closed. With a locked keychain it stays `starting`: call again. A
   * call during another one joins it, and both are one try.
   */
  readonly restore: () => Promise<void>
  /** Out of `starting` without what the keychain holds: the next sign-in replaces that. */
  readonly startOver: () => void
  readonly startDemo: () => Promise<void>
  readonly leaveDemo: () => Promise<void>
  /** None of these rejects: how it went is in `mode` and `notice`. */
  readonly signIn: () => Promise<void>
  /** The redirect as the phone handed it to the app. Answers what became of it. */
  readonly completeFromLink: (link: string) => Promise<SignInResult['kind']>
  /** Asks with `signOutQuestion` first when it would lose check-ins. */
  readonly signOut: () => Promise<void>
}

/** For what the person's choice does not wait for. It is followed until the app closes. */
async function quietly(job: Promise<void>): Promise<void> {
  try {
    await job
  } catch {
    // The next start asks again.
  }
}

/**
 * `getSignedIn` answers null where there is only the demo. `clearDemoReminders` ends the demo's
 * reminders from the moment it is called.
 */
export function createSessionStore(
  store: KeyValueStore,
  getSignedIn: () => SignedIn | null,
  clearDemoReminders: () => Promise<void> = demoReminders.clear,
): UseBoundStore<StoreApi<Session>> {
  return create<Session>()((set, get, api) => {
    let phone: SignedIn | null | undefined
    /** The redirect can come in two ways at once, and only one of them does the work. */
    let running = 0
    let restoring: Promise<void> | null = null

    // Whoever was asked is gone: the question is not for the next person.
    api.subscribe((now, before) => {
      if (now.mode === before.mode && now.signIns === before.signIns) return
      now.signOutQuestion?.answer('stay')
    })

    /** Listens before the first use: a sign-in can end with any request. */
    function thisPhone(): SignedIn | null {
      if (phone !== undefined) return phone
      const app = (phone = getSignedIn())
      app?.auth.tokens.onExpired(() => {
        if (get().mode === 'signed-in') set({ mode: 'signed-out', notice: { kind: 'ended' } })
        void quietly(app.clearData())
      })
      return app
    }

    async function forgetDemo(): Promise<void> {
      // Before anything is waited for: the demo can be entered again meanwhile.
      const reminders = quietly(clearDemoReminders())
      await quietly(store.removeItem(KEY))
      await quietly(createWeekCache(store, 'demo').clear())
      await quietly(clearRuns(store, 'demo'))
      await reminders
    }

    async function follow(result: SignInResult, { auth }: SignedIn): Promise<void> {
      if (result.kind === 'ignored' || result.kind === 'cancelled') return
      if (result.kind === 'signed_in') {
        set(({ signIns }) => ({ mode: 'signed-in', signIns: signIns + 1, notice: null }))
        await forgetDemo()
        return
      }
      // A failure can come so late that it ended the sign-in before it, too.
      if (get().mode === 'signed-in' && (await auth.session.restore()) === 'signed_out') {
        set({ mode: 'signed-out' })
      }
      if (get().mode === 'signed-out') set({ notice: result })
    }

    async function whileSigningIn(
      app: SignedIn,
      call: Promise<SignInResult>,
    ): Promise<SignInResult['kind']> {
      running += 1
      set({ signingIn: true })
      const result = await call.catch((): SignInResult => ({ kind: 'try_again' }))
      await quietly(follow(result, app))
      running -= 1
      set({ signingIn: running > 0 })
      return result.kind
    }

    async function readPhone(): Promise<void> {
      const kept = await store.getItem(KEY).catch(() => null)
      if (get().mode !== 'starting') return
      const app = thisPhone()
      // A keychain that never answers would hold up every later try too.
      const found =
        app === null
          ? 'signed_out'
          : await withinLimit(app.auth.session.restore()).catch(() => 'unreadable' as const)
      if (get().mode !== 'starting') return
      if (found === 'signed_in') {
        set({ mode: 'signed-in' })
        // The app was closed before the sign-in could remove it.
        if (kept === DEMO) await forgetDemo()
        else void quietly(clearDemoReminders())
        return
      }
      if (kept !== DEMO && found === 'unreadable') {
        return set(({ unreadable }) => ({ unreadable: unreadable + 1 }))
      }
      // Also with a locked keychain, which the demo has no use for.
      set({ mode: kept === DEMO ? 'demo' : 'signed-out' })
      // What a sign-out, or leaving the demo, could not remove.
      if (kept !== DEMO) void quietly(clearDemoReminders())
      if (app !== null && found === 'signed_out') await quietly(app.clearData())
    }

    return {
      mode: 'starting',
      signIns: 0,
      signingIn: false,
      signingOut: false,
      signOutQuestion: null,
      notice: null,
      unreadable: 0,
      restore() {
        restoring ??= readPhone().finally(() => {
          restoring = null
        })
        return restoring
      },
      startOver() {
        if (get().mode !== 'starting') return
        set({ mode: 'signed-out' })
        // Reminders of who was signed in must not show now. The rest stays: a start with an open
        // keychain finds that sign-in again.
        const app = thisPhone()
        if (app !== null) void quietly(app.clearReminders())
      },
      async startDemo() {
        set({ mode: 'demo', notice: null })
        await quietly(store.setItem(KEY, DEMO))
      },
      /** What was loaded goes with the DataProvider, which only the signed-in part of the app has. */
      async leaveDemo() {
        set({ mode: 'signed-out', notice: null })
        await forgetDemo()
      },
      async signIn() {
        const app = thisPhone()
        if (app === null) return
        set({ notice: null })
        await whileSigningIn(app, app.auth.session.signIn({ clearCaches: app.clearData }))
      },
      async completeFromLink(link) {
        const app = thisPhone()
        if (app === null) return 'ignored'
        const { session } = app.auth
        return whileSigningIn(app, session.completeFromLink(link, { clearCaches: app.clearData }))
      },
      async signOut() {
        const app = thisPhone()
        if (app === null || get().signingOut) return
        set({ signingOut: true })
        const before = get()
        const { session } = app.auth
        const mark = session.mark()
        const agree = (): Promise<boolean> =>
          agreeToSignOut({
            queue: app.openData().queue,
            isCurrent: () => session.isCurrent(mark),
            show: (signOutQuestion) => set({ signOutQuestion }),
          })
        const result = await session.signOut({ confirm: [agree], clearCaches: app.clearData })
        set({ signingOut: false })
        if (result.kind === 'kept') return
        // The sign-in ended by itself meanwhile, and perhaps the demo or another one began.
        const { mode, signIns } = get()
        if (mode !== before.mode || signIns !== before.signIns) return
        set({ mode: 'signed-out', notice: result.revoked && result.wiped ? null : result })
      },
    }
  })
}

export const useSession = createSessionStore(createAsyncStorageStore(), getSignedIn)

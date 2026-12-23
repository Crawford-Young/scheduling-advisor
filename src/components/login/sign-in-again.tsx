import { signInWithGoogle, signOut } from '@/auth'
import { loginCallbackTarget } from '@/lib/login-callback'
import { Button } from '@/lib/ui'

interface GoogleAgainProps {
  readonly target: string
  readonly label?: string
}

/** For a session too old to trust with what comes next, and with nothing else to prove itself by. */
export function GoogleAgain({
  target,
  label = 'Sign in again with Google',
}: GoogleAgainProps): React.JSX.Element {
  return (
    <form
      action={async (formData: FormData) => {
        'use server'
        const back = formData.get('callbackUrl')
        await signInWithGoogle(loginCallbackTarget(typeof back === 'string' ? back : undefined))
      }}
    >
      <input type="hidden" name="callbackUrl" value={target} />
      <Button type="submit" className="min-h-11 w-full">
        {label}
      </Button>
    </form>
  )
}

interface GoogleFirstProps {
  readonly target: string
  /** What it is for, where the page does not say so already. */
  readonly why?: string
}

/** For a session an emailed code opened, where only Google can vouch for what comes next. */
export function GoogleFirst({ target, why }: GoogleFirstProps): React.JSX.Element {
  return (
    <div className="flex w-full flex-col gap-3">
      <p className="text-foreground text-sm leading-relaxed">
        {why === undefined ? null : `${why} `}Sign in with Google to do this.
      </p>
      <GoogleAgain target={target} label="Sign in with Google" />
    </div>
  )
}

export function UseAnotherAccount(): React.JSX.Element {
  return (
    <form
      action={async () => {
        'use server'
        await signOut()
      }}
    >
      <Button type="submit" variant="ghost" className="min-h-11 w-full">
        Use a different account
      </Button>
    </form>
  )
}

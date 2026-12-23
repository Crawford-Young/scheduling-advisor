import { signInWithGoogle, signOut } from '@/auth'
import { loginCallbackTarget } from '@/lib/login-callback'
import { Button } from '@/lib/ui'

interface GoogleAgainProps {
  readonly target: string
}

/** For a session too old to trust with what comes next, and with nothing else to prove itself by. */
export function GoogleAgain({ target }: GoogleAgainProps): React.JSX.Element {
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
        Sign in again with Google
      </Button>
    </form>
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

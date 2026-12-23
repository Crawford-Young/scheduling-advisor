import type { Email } from '@/server/email/send'
import { EMAIL_CODE_MINUTES } from '@/server/emailed-code'
import type { IssuedSignInCode } from './sign-in-code'

// What signing in with an emailed code says by email
// (docs/agents/auth-and-google.md). Pure: words in, words out. It goes to any
// address, with or without an account, so it says nothing about one.

/** The code stays out of the subject, which a locked screen shows. */
export function signInCodeEmail(address: string, { id, code }: IssuedSignInCode): Email {
  return {
    to: address,
    subject: 'Your Cybond sign-in code',
    text: [
      `Your code is ${code}`,
      `Type it on the page that asked for it to sign in to Cybond. It works for ${EMAIL_CODE_MINUTES} minutes.`,
      'Never share it. Nobody from Cybond will ask you for it.',
      'If you did not ask for it, you can ignore this email.',
      'Cybond',
    ].join('\n\n'),
    idempotencyKey: `sign-in-code-${id}`,
  }
}

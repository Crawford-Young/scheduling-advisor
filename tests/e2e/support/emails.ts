import { FAKE_RESEND_ROOT } from './e2e-config'

/** What the fake email provider took (support/fake-resend.mjs). */
export interface SentEmail {
  readonly to: string
  readonly subject: string
  readonly text: string
}

export async function emailsTo(address: string): Promise<readonly SentEmail[]> {
  const response = await fetch(
    `${FAKE_RESEND_ROOT}__e2e/sent?${new URLSearchParams({ to: address })}`,
  )
  return (await response.json()) as readonly SentEmail[]
}

/** Makes the provider refuse one kind of email to an address; null accepts them all again. */
export async function refuseEmails(address: string, subject: string | null): Promise<void> {
  const body = JSON.stringify({ to: address, subject })
  const response = await fetch(`${FAKE_RESEND_ROOT}__e2e/refuse`, { method: 'POST', body })
  if (!response.ok) throw new Error(`fake-resend answered ${response.status}`)
}

import 'server-only'
import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import { accounts } from '@/db/schema'
import { emailIsOn } from '@/server/email/send'

// How a person can sign in again (docs/agents/auth-and-google.md). A plain
// module that takes a user id, so it is never `'use server'`.

export async function signsInWithGoogle(userId: string): Promise<boolean> {
  const [google] = await db
    .select({ userId: accounts.userId })
    .from(accounts)
    .where(and(eq(accounts.userId, userId), eq(accounts.provider, 'google')))
    .limit(1)
  return google !== undefined
}

/** Whether an emailed code is the way to sign in again. Never while no email can be sent. */
export async function signsInByEmailOnly(userId: string): Promise<boolean> {
  return emailIsOn() && !(await signsInWithGoogle(userId))
}

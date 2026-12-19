import { FAKE_UPSTASH_URL } from './e2e-config'

// #899: the fake Upstash (support/fake-upstash.mjs) never stores a SET, so no
// page reads a Cy turn as in flight. These set what its GET answers for one
// user's turn lock: the key and the `<conversationId>:<turn token>` value
// shape `src/server/chat-turn-lock.ts` writes.
const GET_VALUE_URL = `${FAKE_UPSTASH_URL}/__e2e/get-value`
const LOCK_KEY_PREFIX = 'chat-turn:'
const HTTP_NO_CONTENT = 204

async function setLockValue(userId: string, value: string | null): Promise<void> {
  const res = await fetch(GET_VALUE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ key: `${LOCK_KEY_PREFIX}${userId}`, value }),
  })
  if (res.status !== HTTP_NO_CONTENT) throw new Error(`fake-upstash refused: ${res.status}`)
}

/** Makes `userId`'s Cy turn read as running in `conversationId`. */
export async function holdChatTurnLock(userId: string, conversationId: string): Promise<void> {
  await setLockValue(userId, `${conversationId}:e2e-turn`)
}

/** Ends the turn `holdChatTurnLock` started: no turn of the user's is in flight. */
export async function releaseChatTurnLock(userId: string): Promise<void> {
  await setLockValue(userId, null)
}

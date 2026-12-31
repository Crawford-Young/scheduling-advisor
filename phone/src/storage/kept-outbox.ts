/**
 * The messages to Cy that were not sent, kept over a restart. A sign-in that ends by itself puts
 * them aside: only the same account gets them back. A sign-out removes them.
 */
import { z } from 'zod'

import type { Outbox, Unsent } from '@/pure/outbox'

import { allDone } from './all-done'
import type { KeyValueStore } from './key-value'

/** Raise when the stored shape changes: older messages are then dropped. */
const VERSION = 1
const KEY = 'cybond.unsent.live'
const ASIDE_KEY = 'cybond.unsent.aside'

export interface KeptMessages {
  /** Whose they are. Null when nobody knew when they were kept. */
  readonly account: string | null
  readonly outbox: Outbox
}

const NONE: KeptMessages = { account: null, outbox: [] }

const message = z.object({
  chatId: z.string().min(1),
  id: z.string().min(1),
  text: z.string().min(1),
  state: z.enum(['sending', 'not_sent']),
  // How long to wait was true then, and is not kept.
  why: z.object({ kind: z.string(), code: z.string().optional() }).nullable(),
  above: z.array(z.string()).nullable(),
})
const kept = z.object({
  version: z.literal(VERSION),
  account: z.string().nullable(),
  outbox: z.array(z.unknown()),
})

/** What makes no sense is left out, and the rest still counts. */
function parsed(text: string | null): KeptMessages {
  if (text === null) return NONE
  try {
    const { account, outbox } = kept.parse(JSON.parse(text))
    const known = outbox.flatMap((one): Unsent[] => {
      const { data } = message.safeParse(one)
      return data === undefined ? [] : [data as Unsent]
    })
    return { account, outbox: known }
  } catch {
    return NONE
  }
}

export interface KeptOutbox {
  /** Never rejects: what can't be read is not there. */
  read(): Promise<KeptMessages>
  /** Whether it is on the phone. Never rejects: a message that can't be kept is still sent. */
  save(messages: KeptMessages): Promise<boolean>
  /** What an earlier sign-in of this account left. What another one left is removed. */
  readAside(account: string): Promise<Outbox>
  /** Once they are saved with the others. */
  forgetAside(): Promise<void>
  /** The sign-in is over. Rejects when they stay: the next person must not see them. */
  putAside(): Promise<void>
  /** Rejects when one stays behind, once all was tried. */
  clear(): Promise<void>
}

export function createKeptOutbox(store: KeyValueStore): KeptOutbox {
  const readAt = async (key: string): Promise<KeptMessages> =>
    parsed(await store.getItem(key).catch(() => null))
  const forgetAside = (): Promise<void> => store.removeItem(ASIDE_KEY).catch(() => undefined)

  return {
    read: () => readAt(KEY),
    async save({ account, outbox }) {
      try {
        if (outbox.length === 0) await store.removeItem(KEY)
        else await store.setItem(KEY, JSON.stringify({ version: VERSION, account, outbox }))
        return true
      } catch {
        return false
      }
    },
    async readAside(account) {
      const aside = await readAt(ASIDE_KEY)
      if (aside.account === account) return aside.outbox
      await forgetAside()
      return []
    },
    forgetAside,
    async putAside() {
      const { account, outbox } = await readAt(KEY)
      // Whose they are can't be told later, so nobody gets them.
      if (account !== null && outbox.length > 0) {
        const before = await readAt(ASIDE_KEY)
        const both = before.account === account ? [...before.outbox, ...outbox] : outbox
        await store.setItem(ASIDE_KEY, JSON.stringify({ version: VERSION, account, outbox: both }))
      }
      await store.removeItem(KEY)
    },
    clear: () => allDone([store.removeItem(KEY), store.removeItem(ASIDE_KEY)]),
  }
}

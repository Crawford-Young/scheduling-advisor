import { describe, it, expect } from 'vitest'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { messages } from '@/db/schema'

// #878: a user turn is stored under the client's own id for it, once per
// conversation. The index is the guard the route's insert relies on, so two
// POSTs of one message (a resend, a second tab, two at once) store one row.
const config = getTableConfig(messages)

function column(name: string) {
  const col = config.columns.find((c) => c.name === name)
  if (!col) throw new Error(`no column ${name}`)
  return col
}

describe('messages table', () => {
  it('stores the client message id as a nullable uuid with no default', () => {
    const clientMessageId = column('client_message_id')
    expect(clientMessageId.notNull).toBe(false)
    expect(clientMessageId.hasDefault).toBe(false)
    expect(clientMessageId.getSQLType()).toBe('uuid')
  })

  it('keys the client message id unique per conversation, not across conversations', () => {
    const index = config.indexes.find(
      (i) => i.config.name === 'messages_conversation_client_message_id_idx',
    )
    expect(index?.config.unique).toBe(true)
    expect(index?.config.columns.map((c) => (c as { name: string }).name)).toEqual([
      'conversation_id',
      'client_message_id',
    ])
    // Not partial: Postgres keeps NULLs distinct, so rows with no id never collide.
    expect(index?.config.where).toBeUndefined()
  })
})

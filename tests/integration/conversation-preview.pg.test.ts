import { beforeAll, describe, expect, it, vi } from 'vitest'

// The conversation list's preview filter is SQL over the json content column
// (cybond-specs#48, #50, #52), so it is read back from a real Postgres.

const session = vi.hoisted(() => ({ user: { id: '5a000000-0000-4000-8000-00000000005a' } }))

vi.mock('server-only', () => ({}))
vi.mock('@/auth', () => ({ auth: vi.fn(async () => session) }))

import { randomUUID } from 'node:crypto'
import { db } from '@/db'
import { conversations, messages, users } from '@/db/schema'
import { CUT_OFF_ROLE } from '@/lib/chat/cut-off'
import { SESSION_LINK_ROLE } from '@/lib/chat/session-link'
import { listConversations, listConversationTitles } from '@/server/queries/conversations'
import { resetDatabase } from '../e2e/support/database'

const SECOND_MS = 1_000
const BASE = Date.UTC(2026, 11, 1, 9)
const SIGNAL = '[CONFIRMED] Gym'

type Row = readonly ['user' | 'assistant' | typeof CUT_OFF_ROLE | typeof SESSION_LINK_ROLE, unknown]

/** A new conversation whose rows are stored a second apart, oldest first. */
async function stored(rows: readonly Row[]): Promise<string> {
  const id = randomUUID()
  await db.insert(conversations).values({ id, userId: session.user.id })
  await db.insert(messages).values(
    rows.map(([role, content], index) => ({
      conversationId: id,
      role,
      content,
      createdAt: new Date(BASE + index * SECOND_MS),
    })),
  )
  return id
}

async function previewOf(rows: readonly Row[]): Promise<string> {
  const id = await stored(rows)
  const listed = await listConversations()
  return listed.find((row) => row.id === id)!.lastMessagePreview
}

describe('listConversations preview on Postgres', () => {
  beforeAll(async () => {
    await resetDatabase()
    await db.insert(users).values({ id: session.user.id, email: 'preview@example.com' })
  })

  it('reads past any run of hidden and blank rows', async () => {
    const hidden: Row[] = [
      ['user', SIGNAL],
      ['assistant', ''],
    ]
    expect(await previewOf([['user', 'Add a gym block'], ...hidden, ...hidden, ...hidden])).toBe(
      'Add a gym block',
    )
  })

  it('reads past denial lines, named, reasoned or bare (cybond-specs#52)', async () => {
    expect(
      await previewOf([
        ['user', 'Add a gym block'],
        ['assistant', ''],
        ['user', '[DENY] Gym — 2026-12-02 07:00–08:00'],
        ['user', '[DENY]'],
        ['user', '[DENY] Gym — 2026-12-02 07:00–08:00 reason: too early'],
      ]),
    ).toBe('Add a gym block')
  })

  it('keeps a typed line that only mentions a denial', async () => {
    expect(await previewOf([['user', '[DENY]ed twice already']])).toBe('[DENY]ed twice already')
  })

  it('keeps a reply that starts with the signal prefix', async () => {
    expect(await previewOf([['assistant', SIGNAL]])).toBe(SIGNAL)
  })

  it('is empty when nothing was seen', async () => {
    expect(
      await previewOf([
        ['user', SIGNAL],
        [CUT_OFF_ROLE, ''],
      ]),
    ).toBe('')
  })

  it('reads a saved card as done, and an unsaved one as proposed', async () => {
    const line = 'Proposed: Gym — 2026-12-02 07:00–08:00'
    const rows: Row[] = [
      ['user', 'Add a gym block'],
      ['assistant', line],
    ]
    expect(await previewOf(rows)).toBe(line)
    expect(await previewOf([...rows, ['user', '[CONFIRMED] Gym — 2026-12-02 07:00–08:00']])).toBe(
      'Confirmed: Gym — 2026-12-02 07:00–08:00',
    )
  })

  // cybond-specs#5: the row that ties a walk-through to its session.
  it('lists a walk-through only once it is used, and never shows its session id', async () => {
    const unused = await stored([[SESSION_LINK_ROLE, 'an-event-id']])
    const used = await stored([
      [SESSION_LINK_ROLE, 'an-event-id'],
      ['user', SIGNAL],
    ])
    const listed = await listConversations()
    expect(listed.some((row) => row.id === unused)).toBe(false)
    expect(listed.find((row) => row.id === used)?.lastMessagePreview).toBe('')
    // Told apart from every other chat, the day check-in included.
    expect(listed.filter((row) => row.walkThrough).map((row) => row.id)).toEqual([used])
    expect(listed.every((row) => typeof row.walkThrough === 'boolean')).toBe(true)
    const titles = await listConversationTitles(session.user.id)
    expect(titles.map((row) => row.id)).toContain(used)
    expect(titles.map((row) => row.id)).not.toContain(unused)
  })
})

import 'server-only'
import { isNotNull, lt, or } from 'drizzle-orm'
import { db } from '@/db'
import { conversations } from '@/db/schema'
import { logger } from '@/lib/logger'

/** What the weekly clean-up removed. */
export interface CleanupCounts {
  readonly conversations: number
}

// Weekly (.github/workflows/cron.yml, /api/cron/cleanup-conversations): every
// conversation past its expiry or soft-deleted, in one statement. A plain
// server-only module.
export async function cleanupConversations(): Promise<CleanupCounts> {
  const result = await db
    .delete(conversations)
    .where(or(lt(conversations.expiresAt, new Date()), isNotNull(conversations.deletedAt)))
  const counts = { conversations: result.rowCount ?? 0 }

  logger.info(counts, 'Cleaned up expired/deleted conversations')
  return counts
}

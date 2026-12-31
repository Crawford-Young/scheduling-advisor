import type { LanguageModel } from 'ai'
import type { ChatToolName } from '@/lib/chat/tools'
import type { HistoryWindow } from '@/lib/chat/request-parts'
import type { TurnRefs } from '@/lib/chat/turn-refs'

export type ChatMode = 'advisor'

export interface ModeConfig {
  readonly name: ChatMode
  readonly model: LanguageModel
  readonly maxSteps: number
  readonly historyWindow: HistoryWindow
  readonly persisted: boolean // false → no DB reads/writes for messages
  readonly toolNames: readonly ChatToolName[]
  buildSystem(): string // STABLE prefix only — no dates, no user data
  /** Volatile block, opens the newest user turn; names its rows by `refs` (cybond-specs#52). */
  buildContext(userId: string, timezone: string, refs: TurnRefs): Promise<string>
}

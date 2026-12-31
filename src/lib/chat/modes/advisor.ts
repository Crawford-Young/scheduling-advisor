import { MODEL_TIERS } from '@/lib/chat/model-tiers'
import { buildSystemPrompt } from '@/lib/chat/system-prompt'
import { buildContextBlock } from '@/lib/chat/context-builder'
import type { ModeConfig } from './types'
import { ADVISOR_HISTORY_WINDOW, ADVISOR_MAX_STEPS, ADVISOR_TOOL_NAMES } from './advisor-core'

export const advisorMode: ModeConfig = {
  name: 'advisor',
  model: MODEL_TIERS.sonnet.model,
  maxSteps: ADVISOR_MAX_STEPS,
  historyWindow: ADVISOR_HISTORY_WINDOW,
  persisted: true,
  toolNames: ADVISOR_TOOL_NAMES,
  buildSystem: () => buildSystemPrompt(),
  buildContext: (userId, timezone, refs) => buildContextBlock(userId, timezone, refs),
}

import type { StopCondition, ToolSet } from 'ai'
import { CAPPED_FINISH_REASON } from '@/lib/chat/turn-ending'

/**
 * Ends the turn at a step the output cap cut (#894). The SDK stops there by
 * itself unless the step holds a call it rejected: from @ai-sdk/anthropic
 * 4.0.126 a call the cap cut off is reported with the input it had so far, and
 * the tool-error for that input would start another step, which can be cut too.
 */
export const stopAfterCappedStep: StopCondition<ToolSet> = ({ steps }) =>
  steps.at(-1)?.finishReason === CAPPED_FINISH_REASON

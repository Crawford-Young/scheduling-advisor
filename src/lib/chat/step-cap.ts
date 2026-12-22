import type { StopCondition, ToolSet } from 'ai'

// #894 owner ruling, "cap reply length": a step that hits the output cap ends
// the turn. The provider reports a tool call the cap cut off, with the input it
// had so far. The SDK runs no tool in such a step, but it answers a call whose
// cut input is invalid with a tool error, and would start another step on it.

/** The finish reason of a step that hit the output cap. */
export const CAPPED_FINISH_REASON = 'length'

/** `streamText` stop condition: true once the latest step hit the output cap. */
export const stopAfterCappedStep: StopCondition<ToolSet> = ({ steps }) =>
  steps.at(-1)?.finishReason === CAPPED_FINISH_REASON

/** Whether this step content or stream part is a tool call's answer: a result, or an error. */
export function isToolAnswer(part: { readonly type: string }): boolean {
  return part.type === 'tool-result' || part.type === 'tool-error'
}

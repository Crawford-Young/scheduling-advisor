import { createAnthropic } from '@ai-sdk/anthropic'
import { generateText, isStepCount, type LanguageModel, type Tool } from 'ai'
import { z } from 'zod'
import type { TokenUsage } from './ledger'
import type { ModelRequest } from './request'
import { EvalRequestError, type EvalClient, type ModelResponse } from './runner'

/** One model request per `send`: the reply after a tool result is never produced. */
const SINGLE_STEP = 1
/** The runner owns retries and reserves each one, so the SDK must not add its own. */
const NO_SDK_RETRIES = 0

/**
 * The SDK's usage shape, reduced to the four classes the ledger prices. The
 * SDK's top-level `inputTokens` is the TOTAL (uncached + cache read + cache
 * write); the uncached share is `inputTokenDetails.noCacheTokens`.
 */
const sdkUsageSchema = z.object({
  inputTokenDetails: z.object({
    noCacheTokens: z.number().optional(),
    cacheReadTokens: z.number().optional(),
    cacheWriteTokens: z.number().optional(),
  }),
  outputTokens: z.number().optional(),
})

type SdkUsage = z.infer<typeof sdkUsageSchema>

function toTokenUsage(usage: SdkUsage): TokenUsage {
  return {
    inputTokens: usage.inputTokenDetails.noCacheTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.inputTokenDetails.cacheReadTokens,
    cacheWriteTokens: usage.inputTokenDetails.cacheWriteTokens,
  }
}

/** The usage a thrown error carries, when it carries one in the SDK's shape. */
function usageOfError(error: unknown): TokenUsage | undefined {
  const parsed = z.object({ usage: sdkUsageSchema }).safeParse(error)
  return parsed.success ? toTokenUsage(parsed.data.usage) : undefined
}

/**
 * The tools with any `execute` removed. `request.ts` never adds one; this
 * holds the rule at the last step before the SDK, so a tool call can only come
 * back as data and one `send` is always one request.
 */
function withoutExecutors(tools: Record<string, Tool>): Record<string, Tool> {
  return Object.fromEntries(
    Object.entries(tools).map(([name, definition]) => [
      name,
      { ...definition, execute: undefined } as Tool,
    ]),
  )
}

/**
 * The `EvalClient` over the AI SDK. `resolveModel` turns a model id into the
 * SDK model to call: the provider's in a real run, the SDK's mock in tests.
 */
export function createEvalClient(resolveModel: (modelId: string) => LanguageModel): EvalClient {
  return {
    async send(request: ModelRequest): Promise<ModelResponse> {
      try {
        const result = await generateText({
          model: resolveModel(request.model),
          instructions: request.instructions,
          messages: request.messages,
          tools: withoutExecutors(request.tools),
          maxOutputTokens: request.maxOutputTokens,
          maxRetries: NO_SDK_RETRIES,
          stopWhen: isStepCount(SINGLE_STEP),
        })
        return {
          text: result.text,
          toolCalls: result.toolCalls.map((call) => ({ name: call.toolName, args: call.input })),
          finishReason: result.finishReason,
          rawFinishReason: result.rawFinishReason,
          usage: toTokenUsage(result.usage),
        }
      } catch (error) {
        throw new EvalRequestError(
          error instanceof Error ? error.message : String(error),
          usageOfError(error),
        )
      }
    },
  }
}

/**
 * The client for a real run. The key is handed in by the caller, who reads it
 * from the environment; the provider sends it in a request header. `fetch` is
 * replaceable so tests can inspect the wire request without a network.
 */
export function createAnthropicEvalClient(apiKey: string, fetchImpl?: typeof fetch): EvalClient {
  const provider = createAnthropic({ apiKey, ...(fetchImpl ? { fetch: fetchImpl } : {}) })
  return createEvalClient((modelId) => provider(modelId))
}

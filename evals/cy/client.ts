import { createAnthropic } from '@ai-sdk/anthropic'
import { generateText, isStepCount, Output, type LanguageModel, type Tool } from 'ai'
import { z } from 'zod'
import { API_KEY_ENV, redactKey } from './config'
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
 * write); the uncached share is `inputTokenDetails.noCacheTokens`. A count
 * that is not a non-negative integer fails the whole shape.
 */
const tokenCountSchema = z.number().int().nonnegative().optional()
const sdkUsageSchema = z.object({
  inputTokenDetails: z.object({
    noCacheTokens: tokenCountSchema,
    cacheReadTokens: tokenCountSchema,
    cacheWriteTokens: tokenCountSchema,
  }),
  outputTokens: tokenCountSchema,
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

/**
 * The usage of a response, or of a thrown error that carries one. Anything
 * that is not the SDK's shape with sound counts is no usage at all, so the
 * ledger charges the request its full reservation.
 */
function usageOf(source: unknown): TokenUsage | undefined {
  const parsed = z.object({ usage: sdkUsageSchema }).safeParse(source)
  return parsed.success ? toTokenUsage(parsed.data.usage) : undefined
}

/**
 * The model the raw response body names. The SDK's `response.modelId` is
 * filled in from the requested id when the body names none, so it cannot
 * tell a swapped or missing model from the one asked for; the body can.
 */
function servedModelOf(result: unknown): string | undefined {
  const parsed = z
    .object({ response: z.object({ body: z.object({ model: z.string() }) }) })
    .safeParse(result)
  return parsed.success ? parsed.data.response.body.model : undefined
}

/** The provider's native structured output (`output_config.format`), never its forced-tool fallback. */
const NATIVE_STRUCTURED_OUTPUT = 'outputFormat'

/**
 * The provider options of a request: for a grader request, thinking off at an
 * explicit effort and native structured output for the schema it asks for (the
 * mode acts only on a schema, which `buildGraderRequest` always sets); none at
 * all for a turn, which goes out as the route sends it.
 */
function providerOptionsOf(request: ModelRequest): {
  providerOptions?: {
    anthropic: {
      thinking: { type: 'disabled' }
      effort: string
      structuredOutputMode: typeof NATIVE_STRUCTURED_OUTPUT
    }
  }
} {
  if (request.thinkingOff === undefined) return {}
  return {
    providerOptions: {
      anthropic: {
        thinking: { type: 'disabled' },
        effort: request.thinkingOff.effort,
        structuredOutputMode: NATIVE_STRUCTURED_OUTPUT,
      },
    },
  }
}

/**
 * The output of a request that asks for a schema: structured output the SDK
 * sends but does not parse, i.e. the response format of `Output.object` (the
 * schema, as JSON schema) with the text output's identity parse. `Output.object`
 * would throw on a reply cut short or refused, so it would come back as a failed
 * request and be sent again; this way every reply comes back as text with its
 * finish reason, and the caller validates it (`parseGrade`). A turn asks for no
 * schema and gets the SDK's default.
 */
function outputOf(request: ModelRequest): { output?: ReturnType<typeof Output.text> } {
  const schema = request.outputSchema
  if (schema === undefined) return {}
  return { output: { ...Output.text(), responseFormat: Output.object({ schema }).responseFormat } }
}

/** The HTTP status a thrown provider error carries, when the failure was an answer. */
function statusOf(source: unknown): number | undefined {
  const parsed = z.object({ statusCode: z.number().int() }).safeParse(source)
  return parsed.success ? parsed.data.statusCode : undefined
}

/**
 * The class of a thrown value and of its cause, and the cause's error code
 * (`ECONNREFUSED`, `UND_ERR_CONNECT_TIMEOUT`): what tells a refused
 * connection from a refused certificate, as names only.
 */
function errorClassOf(error: unknown): string {
  if (!(error instanceof Error)) return typeof error
  const cause: unknown = error.cause
  const code = z.object({ code: z.string() }).safeParse(cause)
  return [
    error.name,
    ...(cause instanceof Error ? [cause.name] : []),
    ...(code.success ? [code.data.code] : []),
  ].join(' / ')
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
 * `scrub` is applied to the text of every error before it is thrown.
 */
export function createEvalClient(
  resolveModel: (modelId: string) => LanguageModel,
  scrub: (text: string) => string = (text) => text,
): EvalClient {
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
          // Kept on the result only, for the served model; nothing on the wire changes.
          include: { responseBody: true },
          ...providerOptionsOf(request),
          ...outputOf(request),
        })
        const servedModel = servedModelOf(result)
        return {
          text: result.text,
          toolCalls: result.toolCalls.map((call) => ({ name: call.toolName, args: call.input })),
          finishReason: result.finishReason,
          rawFinishReason: result.rawFinishReason,
          usage: usageOf(result),
          ...(servedModel === undefined ? {} : { servedModel }),
        }
      } catch (error) {
        // Only the scrubbed message, the usage, the status and the class names
        // leave here: never the error object, whose request and response fields
        // are not ours to vouch for.
        throw new EvalRequestError(
          scrub(error instanceof Error ? error.message : String(error)),
          usageOf(error),
          { status: statusOf(error), errorClass: scrub(errorClassOf(error)) },
        )
      }
    },
  }
}

/**
 * The client for a real run. The key is handed in by the caller, who reads it
 * from `API_KEY_ENV`, and is given to the provider explicitly; the provider
 * sends it in a request header. Given no key the provider factory would read
 * its own default variable from the process environment, so a missing or blank
 * key is refused here, before a provider exists. The key is replaced in the
 * text of every error this client throws. `fetch` is replaceable so tests can
 * inspect the wire request without a network.
 *
 * With no `fetch` handed in the provider uses Node's global one, as Node
 * was started: it does not read `HTTPS_PROXY` on its own, and TLS is verified
 * against Node's trust store plus `NODE_EXTRA_CA_CERTS`. Nothing here changes
 * either; `probe` (`probe.ts`) is the check that this transport reaches the
 * API from where the harness runs.
 */
export function createAnthropicEvalClient(
  apiKey: string | undefined,
  fetchImpl?: typeof fetch,
): EvalClient {
  if (!apiKey?.trim()) {
    throw new Error(
      `${API_KEY_ENV} is not set or is blank: no provider client is built without it.`,
    )
  }
  const provider = createAnthropic({ apiKey, ...(fetchImpl ? { fetch: fetchImpl } : {}) })
  return createEvalClient(
    (modelId) => provider(modelId),
    (text) => redactKey(text, apiKey),
  )
}

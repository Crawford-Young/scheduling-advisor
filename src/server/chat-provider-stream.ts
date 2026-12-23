import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from 'ai'

// The connection to the model, lost mid-reply. A provider that fails says so
// with an error part, and the AI SDK ends that turn as failed. A provider
// stream that throws instead (its socket closed) is rethrown by the SDK past
// every callback: onError, onEnd and onAbort never run and the response body
// breaks, so the browser takes the loss for its own connection dropping. Here
// the loss becomes an error part, so the turn ends as any failed one does. A
// server module: only the chat route's model calls go through it.

type StreamResult = Awaited<ReturnType<NonNullable<LanguageModelMiddleware['wrapStream']>>>
type ProviderStream = StreamResult['stream']
type ProviderStreamPart = ProviderStream extends ReadableStream<infer Part> ? Part : never

/** The provider's stream threw, or closed, before its reply had finished. */
export class ProviderStreamCutError extends Error {
  override readonly name = 'ProviderStreamCutError'

  constructor(cause?: unknown) {
    super('The provider stream ended before its finish part', { cause })
  }
}

/**
 * The provider's parts as they come. A stream that ends or throws before its
 * finish or error part gets a ProviderStreamCutError part last; one that throws
 * after it only ends, as its reply is whole. A throw once `abortSignal` has
 * fired is the turn's own deadline, and stays one for the SDK to read.
 */
export function endCutStream(stream: ProviderStream, abortSignal?: AbortSignal): ProviderStream {
  const reader = stream.getReader()
  let ended = false
  return new ReadableStream<ProviderStreamPart>(
    {
      async pull(controller) {
        let cause: unknown
        try {
          const { done, value } = await reader.read()
          if (!done) {
            if (value.type === 'finish' || value.type === 'error') ended = true
            controller.enqueue(value)
            return
          }
        } catch (error) {
          if (abortSignal?.aborted) {
            controller.error(error)
            return
          }
          cause = error
        }
        if (!ended) controller.enqueue({ type: 'error', error: new ProviderStreamCutError(cause) })
        controller.close()
      },
      cancel: (reason) => reader.cancel(reason),
    },
    // Reads the provider only when asked, as the unwrapped stream is read.
    { highWaterMark: 0 },
  )
}

/**
 * The model, its streams ended by `endCutStream`. A connection lost before the
 * reply's first event is not seen here: the provider then refuses the call
 * itself, which the SDK reports as any failed call. A gateway id has no stream
 * to wrap and is left as it is; the model tiers' type allows none.
 */
export function withCutStreamsEnded(model: LanguageModel): LanguageModel {
  if (typeof model === 'string') return model
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: 'v4',
      wrapStream: async ({ doStream, params }) => {
        const result = await doStream()
        return { ...result, stream: endCutStream(result.stream, params.abortSignal) }
      },
    },
  })
}

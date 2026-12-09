import pino from 'pino'
import { LOG_SERIALIZERS } from '@/lib/log-error'
import { LOG_REDACT } from '@/lib/log-redact'

// Errors are logged through LOG_SERIALIZERS (src/lib/log-error.ts): a failed
// query never writes its statement or bound values to a log line. LOG_REDACT
// (src/lib/log-redact.ts) censors tokens, codes, verifiers and bearer headers.
export const logger = pino({
  level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
  serializers: LOG_SERIALIZERS,
  redact: LOG_REDACT,
  ...(process.env.NODE_ENV !== 'production' && {
    transport: { target: 'pino-pretty', options: { colorize: true } },
  }),
})

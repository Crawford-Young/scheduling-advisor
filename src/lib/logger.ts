import pino from 'pino'
import { LOG_HOOKS, LOG_SERIALIZERS } from '@/lib/log-error'
import { LOG_REDACT } from '@/lib/log-redact'

// Errors are logged through LOG_SERIALIZERS and LOG_HOOKS (src/lib/log-error.ts):
// a failed query never writes its statement or bound values to a log line,
// under any key, at any depth or as a printf-style argument. LOG_REDACT
// (src/lib/log-redact.ts) censors tokens, codes, verifiers and bearer headers.
export const logger = pino({
  level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
  serializers: LOG_SERIALIZERS,
  hooks: LOG_HOOKS,
  redact: LOG_REDACT,
  ...(process.env.NODE_ENV !== 'production' && {
    transport: { target: 'pino-pretty', options: { colorize: true } },
  }),
})

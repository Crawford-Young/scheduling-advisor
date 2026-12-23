// Fault injection for the forced-failure checks. Both drivers' drizzle loggers
// call `observeStatement` before a statement is sent, so a throw here stops that
// statement from ever running: it reaches Better Auth as that write failing. An
// armed fault fires on the next write after a write matching `after`, so the
// flow fails right after its first write. The observer also tracks BEGIN ...
// COMMIT/ROLLBACK, so a check can prove where the fault fired: inside a
// transaction, and after that transaction's first write.
//
// `armDrop` is the same trigger without the throw: it marks a drop as requested
// and lets the statement go on to the client, where pool-guard.mjs kills the
// client's backend before sending it (a dropped connection mid-transaction).
const WRITE_SQL = /^\s*(insert|update|delete)\b/i
const BEGIN_SQL = /^\s*begin\b/i
const END_SQL = /^\s*(commit|rollback)\b/i
const SHOWN_SQL_CHARS = 60

export const INJECTED_FAULT = 'injected fault (driver check)'

const state = {
  /** Fires after a write matching this; null when disarmed. */
  after: null,
  /** Whether the `after` write has run since arming. */
  afterSeen: false,
  /** Writes since the current BEGIN, or null outside a transaction. */
  transactionWrites: null,
  fired: null,
  /** 'throw' (armFault) or 'drop' (armDrop). */
  mode: 'throw',
  /** Set when an armed drop fires; taken by the client about to send the statement. */
  dropRequested: false,
}

function shorten(query) {
  return query.replace(/\s+/g, ' ').trim().slice(0, SHOWN_SQL_CHARS)
}

/** Fires once, on the first write after a write matching `after`. */
export function armFault(after) {
  state.after = after
  state.afterSeen = false
  state.fired = null
  state.mode = 'throw'
  state.dropRequested = false
}

/** Like armFault, but the trigger requests a dropped connection instead of throwing. */
export function armDrop(after) {
  armFault(after)
  state.mode = 'drop'
}

/** Whether a drop was requested for the statement now being sent, and clears it. */
export function takeDropRequest() {
  const requested = state.dropRequested
  state.dropRequested = false
  return requested
}

/** What the last armed fault did (null if it never fired), and disarms it. */
export function takeFault() {
  const { fired } = state
  state.after = null
  state.fired = null
  state.dropRequested = false
  return fired
}

export function observeStatement(query) {
  if (BEGIN_SQL.test(query)) {
    state.transactionWrites = []
    return
  }
  if (END_SQL.test(query)) {
    state.transactionWrites = null
    return
  }
  if (!WRITE_SQL.test(query)) return
  if (state.after && state.afterSeen) {
    state.fired = {
      statement: shorten(query),
      inTransaction: state.transactionWrites !== null,
      earlierWritesInTransaction: (state.transactionWrites ?? []).map(shorten),
    }
    state.after = null
    if (state.mode === 'drop') {
      state.dropRequested = true
      return
    }
    throw new Error(INJECTED_FAULT)
  }
  if (state.after?.test(query)) state.afterSeen = true
  state.transactionWrites?.push(query)
}

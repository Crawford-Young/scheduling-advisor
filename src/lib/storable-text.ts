// Text that Postgres and JSON can both carry. Pure module.

/** Postgres text cannot hold U+0000. */
const NUL = '\u0000'
/** What text that is not `storable` is told. */
export const TEXT_RULE = 'No U+0000 and no unpaired surrogate'

/**
 * Text Postgres and JSON can both carry: no U+0000, and every surrogate in a
 * pair. Every string `/api/v1` stores is held to it. The MCP tools hold theirs
 * to the same rule in src/server/mcp/tool.ts, which loads only the modules its
 * allow-list names; tests/unit/lib/storable-text.test.ts keeps the two alike.
 */
export function storable(text: string): boolean {
  return !text.includes(NUL) && text.isWellFormed()
}

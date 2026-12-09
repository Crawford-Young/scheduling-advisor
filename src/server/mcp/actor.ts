// Who an MCP request acts for (cybond-specs#37, docs/agents/mcp-core.md).
// Types and constants only: no db, no auth, no server imports.

/** The scopes an MCP grant can carry. Each tool needs exactly one. */
export const MCP_SCOPES = ['cybond.read', 'cybond.write', 'cybond.checkins'] as const
export type McpScope = (typeof MCP_SCOPES)[number]

/**
 * The verified identity behind one MCP request. The route builds it from an
 * access token it has already checked, and nothing else may: every tool reads
 * and writes as `userId`, so an actor built from caller-supplied values would
 * let a caller choose whose data it touches.
 */
export interface McpActor {
  readonly userId: string
  /** The grant (one client's connection) the token belongs to. */
  readonly grantId: string
  /** The client's self-reported name. Untrusted: never put it in a tool description. */
  readonly clientName: string
  readonly scopes: readonly McpScope[]
  /** The stored `users.timezone`. Read through `resolveViewerTimeZone`: it may name no zone. */
  readonly timeZone: string
  /** False when the user has no active plan: tools still list, every call is refused. */
  readonly planActive: boolean
}

import { z } from 'zod'

// Who an MCP request acts for (cybond-specs#37, docs/agents/mcp-core.md).
// Types, constants and the actor's own shape check: no db, no auth, no server
// imports.

/** The scopes an MCP grant can carry. Each tool needs exactly one. */
export const MCP_SCOPES = Object.freeze(['cybond.read', 'cybond.write', 'cybond.checkins'] as const)
export type McpScope = (typeof MCP_SCOPES)[number]

/** Brands an actor `checkedActor` made. Type only: no value of it exists. */
declare const ISSUED: unique symbol

/**
 * The verified identity behind one MCP request, as the route hands it to
 * `createMcpServer`. The route builds it from an access token it has already
 * checked, and nothing else may: every tool reads and writes as `userId`, so
 * an actor built from caller-supplied values would let a caller choose whose
 * data it touches.
 */
export interface McpActorClaims {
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

/**
 * The claims once `checkedActor` has checked them: the only thing a tool acts
 * as. The brand keeps a literal from type-checking as one; `identityOf` is what
 * holds at run time, since a spread copy keeps the brand's type.
 */
export interface McpActor extends McpActorClaims {
  readonly [ISSUED]: true
}

/**
 * An actor as plain code may safely read it. Without this a wrong type is
 * read loosely: `scopes.includes(scope)` on a string matches a substring, so
 * one string would grant every scope it spells, and any non-empty string is a
 * true `planActive`. `userId` is a uuid, as `users.id` is made
 * (`crypto.randomUUID()`) and as the one other check of a user id reads it
 * (`sendFriendRequestSchema`). Strict: a key this does not name is refused.
 */
const actorSchema = z.strictObject({
  userId: z.uuid(),
  grantId: z.string().min(1),
  clientName: z.string(),
  scopes: z.array(z.enum(MCP_SCOPES)),
  timeZone: z.string(),
  planActive: z.boolean(),
}) satisfies z.ZodType<McpActorClaims>

/** Why a server was not built: the actor is not one. Static: it holds none of the values given. */
export const ACTOR_ERROR =
  'actor must be { userId, grantId, clientName, scopes, timeZone, planActive }: a uuid userId, known scopes in an array and a boolean planActive. No server was built.'

/**
 * `given` checked at run time, as a frozen copy of its own: a list or an
 * object the caller changes afterwards changes nothing here, and no code a
 * tool runs can change the copy (`actor.scopes.push(...)` throws), so a
 * scope check reads the grant the route verified. Anything that is not an
 * actor throws `ACTOR_ERROR`, never the value or zod's own message.
 */
export function checkedActor(given: unknown): McpActor {
  const parsed = actorSchema.safeParse(given)
  if (!parsed.success) throw new TypeError(ACTOR_ERROR)
  const made = Object.freeze({ ...parsed.data, scopes: Object.freeze([...parsed.data.scopes]) })
  ISSUED_ACTORS.add(made)
  return issued(made)
}

/** Every actor `checkedActor` made, by identity: a copy, however exact, is not in it. */
const ISSUED_ACTORS = new WeakSet<object>()

function isIssued(value: unknown): value is McpActor {
  return typeof value === 'object' && value !== null && ISSUED_ACTORS.has(value)
}

/** `value` as an actor when `checkedActor` made it; `ForgedActorError` otherwise. */
function issued(value: unknown): McpActor {
  if (!isIssued(value)) throw new ForgedActorError()
  return value
}

/** Why a core call was stopped: its actor is not one `checkedActor` made. Static. */
export const FORGED_ACTOR_ERROR = 'not an actor checkedActor made: no core call was made'

/** Thrown by `identityOf`. Logged by its class name; a tool call answers its fixed failure. */
export class ForgedActorError extends Error {
  override readonly name = 'ForgedActorError'
  constructor() {
    super(FORGED_ACTOR_ERROR)
  }
}

/**
 * The id a core call acts as: `actor.userId`, only when `actor` is an object
 * `checkedActor` made. Anything else (a spread or frozen copy with another
 * `userId`, a literal, a clone) throws `ForgedActorError` before the core is
 * called, however it reached the call. Every MCP core call passes this.
 */
export function identityOf(actor: McpActor): string {
  return issued(actor).userId
}

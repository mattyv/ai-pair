import { z } from 'zod';

const MAX_DELTA_LENGTH = 65_536;
const MAX_ITEM_LENGTH = 1_048_576;
const MAX_SERVER_NAME_LENGTH = 256;
const MAX_STATUS_PAGE_SIZE = 100;
const MAX_CURSOR_LENGTH = 1024;

/** Validates the app-server handshake response. */
export const CodexInitializeSchema = z.object({ userAgent: z.string().regex(/^ai-pair\/0\.(?:(?:174|175)\.0|177\.4)(?:\s|$)/) });

/** Reads only the names of effective MCP servers from the configuration response. */
export const CodexConfigSchema = z
  .object({
    config: z.object({ mcp_servers: z.record(z.string().regex(/^[a-zA-Z0-9_-]+$/), z.unknown()).optional() }),
  })
  .transform((value) => Object.keys(value.config.mcp_servers ?? {}));

/** Validates the restrictions and identity returned when opening a thread. */
export const CodexThreadSchema = z.object({
  thread: z.object({ id: z.string().min(1) }),
  approvalPolicy: z.literal('never'),
  approvalsReviewer: z.literal('user'),
  sandbox: z.object({ type: z.literal('readOnly') }),
});

/** Validates the identity returned when starting a turn. */
export const CodexTurnSchema = z.object({ turn: z.object({ id: z.string().min(1) }) });

/** Validates a streamed text delta. */
export const CodexDeltaSchema = z.object({
  method: z.literal('item/agentMessage/delta'),
  params: z.object({ threadId: z.string(), turnId: z.string(), itemId: z.string(), delta: z.string().max(MAX_DELTA_LENGTH) }),
});

/** Validates a turn completion notification. */
export const CodexTurnCompletedSchema = z.object({
  method: z.literal('turn/completed'),
  params: z.object({ threadId: z.string(), turn: z.object({ id: z.string(), status: z.enum(['completed', 'interrupted', 'failed']) }) }),
});

/** Validates an incoming app-server JSON-RPC message before dispatch. */
export const CodexRpcMessageSchema = z.union([
  z.object({ id: z.union([z.number().int(), z.string()]), method: z.string(), params: z.unknown().optional() }),
  z.object({ id: z.number().int(), result: z.unknown() }).refine((value) => 'result' in value),
  z.object({ id: z.number().int(), error: z.object({ code: z.number(), message: z.string() }) }),
  z.object({ method: z.string(), params: z.unknown().optional() }),
]);

/** Validates the final text of a completed agent message item. */
export const CodexItemCompletedSchema = z.object({
  method: z.literal('item/completed'),
  params: z.object({
    threadId: z.string(),
    turnId: z.string(),
    item: z.object({ type: z.literal('agentMessage'), id: z.string(), text: z.string().max(MAX_ITEM_LENGTH) }),
  }),
});

/** Validates one bounded page of thread-specific disabled MCP servers. */
export const CodexDisabledServersSchema = z.object({
  data: z
    .array(z.object({ name: z.string().min(1).max(MAX_SERVER_NAME_LENGTH), runtimeStatus: z.literal('disabled') }))
    .max(MAX_STATUS_PAGE_SIZE),
  nextCursor: z.string().min(1).max(MAX_CURSOR_LENGTH).nullable().optional(),
});

/** Identifies an agent message completion before validating its full payload. */
export const CodexAgentItemEnvelopeSchema = z.object({
  method: z.literal('item/completed'),
  params: z.object({ item: z.object({ type: z.literal('agentMessage') }) }),
});

/** Identifies a notification by method. */
export const CodexMethodSchema = z.object({ method: z.string() });

/** Reads only whether the provider reports an account is present and required. */
export const CodexAccountSchema = z
  .object({
    account: z.object({}).nullable().optional(),
    requiresOpenaiAuth: z.boolean(),
  })
  .transform((value) => ({
    accountPresent: value.account !== null && value.account !== undefined,
    accountKnown: value.account !== undefined,
    requiresAuth: value.requiresOpenaiAuth,
  }));

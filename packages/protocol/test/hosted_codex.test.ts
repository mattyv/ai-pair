import { expect, it } from 'vitest';
import {
  CodexConfigSchema,
  CodexDeltaSchema,
  CodexInitializeSchema,
  CodexThreadSchema,
  CodexTurnCompletedSchema,
  CodexTurnSchema,
} from '../src/hosted_codex';

it('validates the supported version and unambiguous effective server names', () => {
  expect(CodexInitializeSchema.safeParse({ userAgent: 'ai-pair/0.174.0 (Linux)' }).success).toBe(true);
  expect(CodexInitializeSchema.safeParse({ userAgent: 'ai-pair/0.175.0 (Linux)' }).success).toBe(true);
  expect(CodexInitializeSchema.safeParse({ userAgent: 'ai-pair/0.177.4 (Linux)' }).success).toBe(true);
  expect(CodexInitializeSchema.safeParse({ userAgent: 'ai-pair/0.177.3' }).success).toBe(false);
  expect(CodexInitializeSchema.safeParse({ userAgent: 'ai-pair/0.177.5' }).success).toBe(false);
  expect(CodexInitializeSchema.safeParse({ userAgent: 'ai-pair/0.174.01' }).success).toBe(false);
  expect(CodexInitializeSchema.safeParse({ userAgent: 'ai-pair/0.175.1' }).success).toBe(false);
  expect(CodexInitializeSchema.safeParse({ userAgent: 'ai-pair/0.176.0' }).success).toBe(false);
  expect(CodexConfigSchema.safeParse({ config: {} }).success).toBe(true);
  expect(CodexConfigSchema.parse({ config: { mcp_servers: { safe: { secret: 'not-retained' } } } })).toEqual(['safe']);
  expect(CodexConfigSchema.safeParse({ config: { mcp_servers: { 'unsafe.name': {} } } }).success).toBe(false);
});

it('rejects unsafe policies and malformed or oversized events', () => {
  expect(
    CodexThreadSchema.safeParse({ thread: { id: 't' }, approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly' } })
      .success,
  ).toBe(true);
  expect(
    CodexThreadSchema.safeParse({
      thread: { id: 't' },
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: { type: 'workspaceWrite' },
    }).success,
  ).toBe(false);
  expect(CodexTurnSchema.safeParse({ turn: { id: '' } }).success).toBe(false);
  expect(
    CodexDeltaSchema.safeParse({
      method: 'item/agentMessage/delta',
      params: { threadId: 't', turnId: 'u', itemId: 'i', delta: 'x'.repeat(65_537) },
    }).success,
  ).toBe(false);
  expect(
    CodexTurnCompletedSchema.safeParse({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u', status: 'completed' } } })
      .success,
  ).toBe(true);
});

it('rejects malformed JSON-RPC frames at the process boundary', async () => {
  const { CodexRpcMessageSchema } = await import('../src/hosted_codex');
  expect(CodexRpcMessageSchema.safeParse({ id: 1, result: {} }).success).toBe(true);
  expect(CodexRpcMessageSchema.safeParse({ id: 'a', method: 'unsupported', params: {} }).success).toBe(true);
  expect(CodexRpcMessageSchema.safeParse({ id: 1 }).success).toBe(false);
});

it('classifies optional account information without retaining its contents', async () => {
  const { CodexAccountSchema } = await import('../src/hosted_codex');
  expect(CodexAccountSchema.parse({ requiresOpenaiAuth: false })).toEqual({
    accountPresent: false,
    accountKnown: false,
    requiresAuth: false,
  });
  expect(CodexAccountSchema.parse({ requiresOpenaiAuth: true, account: { email: 'private' } })).toEqual({
    accountPresent: true,
    accountKnown: true,
    requiresAuth: true,
  });
});

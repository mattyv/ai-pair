import { expect, it, vi } from 'vitest';
import { Conversation } from '../../core/src/conversation';
import { createCodexProvider } from '../src/hosted_codex';

it('passes the hosted guide through to Codex on start and resume', async () => {
  for (const ref of [undefined, 'saved']) {
    const request = vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: { mcp_servers: { old: {} } } })
      .mockResolvedValueOnce({
        thread: { id: ref ?? 'new' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      })
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ turn: { id: 'turn' } });
    const transport = { request, notify: vi.fn(), onMessage: vi.fn(), onClose: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
    const provider = createCodexProvider({ createTransport: () => transport, cwd: '/workspace' });
    const conversation = new Conversation(provider, () => {}, ref);
    await conversation.send('Hello');
    expect(request).toHaveBeenCalledWith(
      ref === undefined ? 'thread/start' : 'thread/resume',
      expect.objectContaining({
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- Vitest matcher is intentionally asymmetric.
        developerInstructions: expect.stringContaining('Speak naturally and directly'),
        cwd: '/workspace',
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: 'read-only',
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- Vitest matcher is intentionally asymmetric.
        config: expect.objectContaining({ 'mcp_servers.old.enabled': false, 'notify': [] }),
      }),
    );
    await conversation.close();
  }
});

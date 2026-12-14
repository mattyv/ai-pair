import { expect, it, vi } from 'vitest';
import type { HostedEvent } from '../../core/src/hosted_provider';
import { createCodexProvider } from '../src/hosted_codex';

vi.mock('../../core/src/hosted_provider', () => ({
  HostedProviderError: class extends Error {
    constructor(readonly category: string) {
      super('Hosted provider is unavailable.');
    }
  },
  HostedDeliveryUnknownError: class extends Error {
    constructor() {
      super('Delivery unknown');
      this.name = 'HostedDeliveryUnknownError';
    }
  },
}));

it('starts a restricted thread and associates streamed text with the active turn', async () => {
  const events = vi.fn<(event: HostedEvent) => void>();
  const listeners: Array<(message: unknown) => void> = [];
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: { mcp_servers: {}, features: {} } })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      })
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ turn: { id: 'turn-1' } }),
    notify: vi.fn(),
    onMessage: vi.fn((listener: (message: unknown) => void) => {
      listeners.push(listener);
    }),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const provider = createCodexProvider({ createTransport: () => transport, cwd: '/workspace' });
  const session = await provider.open({ onEvent: events, instructions: 'Conversation guide' });
  expect(session.ref).toBe('thread-1');
  expect(transport.request).toHaveBeenCalledWith(
    'thread/start',
    expect.objectContaining({
      cwd: '/workspace',
      developerInstructions: 'Conversation guide',
      approvalPolicy: 'never',
      sandbox: 'read-only',
    }),
  );
  expect(await session.send('Hello')).toBe('turn-1');
  expect(transport.request).toHaveBeenCalledWith(
    'turn/start',
    expect.objectContaining({
      threadId: 'thread-1',
      input: [{ type: 'text', text: 'Hello' }],
    }),
  );
  listeners[0]?.({
    method: 'item/agentMessage/delta',
    params: {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'item-1',
      delta: 'Hi',
    },
  });
  expect(events).toHaveBeenCalledWith({ type: 'text', turnKey: 'turn-1', itemKey: 'item-1', text: 'Hi' });
  listeners[0]?.({
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', delta: ' there' },
  });
  expect(events).toHaveBeenLastCalledWith({ type: 'text', turnKey: 'turn-1', itemKey: 'item-1', text: 'Hi there' });
  listeners[0]?.({
    method: 'item/completed',
    params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'item-1', type: 'agentMessage', text: 'Hi there!' } },
  });
  expect(events).toHaveBeenLastCalledWith({ type: 'text', turnKey: 'turn-1', itemKey: 'item-1', text: 'Hi there!' });
  const callsBeforeDuplicate = events.mock.calls.length;
  listeners[0]?.({
    method: 'item/completed',
    params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'item-1', type: 'agentMessage', text: 'Hi there!' } },
  });
  expect(events).toHaveBeenCalledTimes(callsBeforeDuplicate);
  listeners[0]?.({
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-2', delta: 'x'.repeat(20_000) },
  });
  expect(events).toHaveBeenCalledWith({ type: 'notice', message: 'A provider message was truncated for display.' });
  expect(events).toHaveBeenLastCalledWith({ type: 'text', turnKey: 'turn-1', itemKey: 'item-2', text: 'x'.repeat(16_384) });
  listeners[0]?.({ method: 'item/agentMessage/delta', params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'empty', delta: '' } });
  expect(events).toHaveBeenLastCalledWith({ type: 'text', turnKey: 'turn-1', itemKey: 'empty', text: '' });
  const prefix = 'x'.repeat(16_383);
  listeners[0]?.({
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'unicode', delta: prefix + String.fromCodePoint(0x1f600) },
  });
  expect(events).toHaveBeenLastCalledWith({ type: 'text', turnKey: 'turn-1', itemKey: 'unicode', text: prefix });
});

it('does not retry a message whose delivery is unknown', async () => {
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: { mcp_servers: {} } })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      })
      .mockResolvedValueOnce({ data: [] })
      .mockRejectedValueOnce(new Error('connection lost')),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: vi.fn<(event: HostedEvent) => void>(),
  });
  await expect(session.send('Hello')).rejects.toMatchObject({ name: 'HostedDeliveryUnknownError' });
  await expect(session.send('Hello')).rejects.toThrow('unavailable');
  expect(transport.request).toHaveBeenCalledTimes(6);
});

it('waits for physical retirement for every close caller', async () => {
  let retire: (() => void) | undefined;
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: { mcp_servers: {} } })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      }),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          retire = resolve;
        }),
    ),
  };
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: vi.fn<(event: HostedEvent) => void>(),
  });
  const secondClosed = vi.fn();
  const first = session.close();
  const second = session.close().then(secondClosed);
  await Promise.resolve();
  expect(secondClosed).not.toHaveBeenCalled();
  retire?.();
  await Promise.all([first, second]);
  expect(transport.close).toHaveBeenCalledOnce();
  expect(secondClosed).toHaveBeenCalledOnce();
});

it('retains its lease while a failed open is waiting for child retirement', async () => {
  let retire: (() => void) | undefined;
  const transport = {
    request: vi.fn<() => Promise<unknown>>().mockRejectedValue(new Error('startup failed')),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          retire = resolve;
        }),
    ),
  };
  const provider = createCodexProvider({ createTransport: () => transport, cwd: '/workspace' });
  const first = provider.open({ instructions: 'test guide', onEvent: vi.fn<(event: HostedEvent) => void>() });
  await Promise.resolve();
  await expect(provider.open({ instructions: 'test guide', onEvent: vi.fn<(event: HostedEvent) => void>() })).rejects.toThrow(
    'still owned',
  );
  retire?.();
  await expect(first).rejects.toMatchObject({ category: 'unavailable' });
});

it('rejects a server whose version merely contains the supported version', async () => {
  const transport = {
    request: vi.fn<() => Promise<unknown>>().mockResolvedValue({ userAgent: 'ai-pair/0.174.01' }),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  await expect(
    createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
      instructions: 'test guide',
      onEvent: vi.fn<(event: HostedEvent) => void>(),
    }),
  ).rejects.toMatchObject({ category: 'unsupported_version' });
  expect(transport.request).toHaveBeenCalledOnce();
  expect(transport.close).toHaveBeenCalledOnce();
});

it('retires the session when a text delta exceeds the boundary limit', async () => {
  const listeners: Array<(message: unknown) => void> = [];
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      })
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ turn: { id: 'turn-1' } }),
    notify: vi.fn(),
    onMessage: vi.fn((listener: (message: unknown) => void) => {
      listeners.push(listener);
    }),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: vi.fn<(event: HostedEvent) => void>(),
  });
  await session.send('Hello');
  listeners[0]?.({
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'i', delta: 'x'.repeat(65_537) },
  });
  expect(transport.close).toHaveBeenCalledOnce();
});

it('refuses inference and retires when a thread has an enabled external server', async () => {
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      })
      .mockResolvedValueOnce({ data: [{ name: 'external', runtimeStatus: 'connected' }] }),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: vi.fn<(event: HostedEvent) => void>(),
  });
  await expect(session.send('Hello')).rejects.toThrow();
  expect(transport.request).not.toHaveBeenCalledWith('turn/start', expect.anything());
  expect(transport.close).toHaveBeenCalledOnce();
});

it('reports eventual physical close once after retirement initially failed', async () => {
  let onClose: (() => void) | undefined;
  const events = vi.fn<(event: HostedEvent) => void>();
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      }),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn((listener: () => void) => {
      onClose = listener;
    }),
    close: vi.fn(() => Promise.reject(new Error('not reaped'))),
  };
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: events,
  });
  await expect(session.close()).rejects.toThrow();
  onClose?.();
  onClose?.();
  expect(events.mock.calls.filter(([event]) => event.type === 'closed')).toHaveLength(1);
});

it('retires on malformed turn completion rather than silently losing a turn', async () => {
  let receive: ((value: unknown) => void) | undefined;
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      })
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ turn: { id: 'turn-1' } }),
    notify: vi.fn(),
    onMessage: vi.fn((listener: (value: unknown) => void) => {
      receive = listener;
    }),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: vi.fn<(event: HostedEvent) => void>(),
  });
  await session.send('Hello');
  receive?.({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'invalid' } } });
  expect(transport.close).toHaveBeenCalledOnce();
});

it('retires when an MCP server reports startup', async () => {
  let receive: ((value: unknown) => void) | undefined;
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      }),
    notify: vi.fn(),
    onMessage: vi.fn((listener: (value: unknown) => void) => {
      receive = listener;
    }),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: vi.fn<(event: HostedEvent) => void>(),
  });
  receive?.({ method: 'mcpServer/startupStatus/updated', params: { name: 'external', status: 'starting', threadId: 'thread-1' } });
  expect(transport.close).toHaveBeenCalledOnce();
});

it('checks every MCP status page before resuming and interrupting the same thread', async () => {
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: { mcp_servers: { old: {} } } })
      .mockResolvedValueOnce({ thread: { id: 'saved' }, approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly' } })
      .mockResolvedValueOnce({ data: [{ name: 'old', runtimeStatus: 'disabled' }], nextCursor: 'page-2' })
      .mockResolvedValueOnce({ data: [{ name: 'other', runtimeStatus: 'disabled' }] })
      .mockResolvedValueOnce({ turn: { id: 'turn-1' } })
      .mockResolvedValueOnce({}),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    ref: 'saved',
    instructions: 'Conversation guide',
    onEvent: vi.fn<(event: HostedEvent) => void>(),
  });
  expect(transport.request).toHaveBeenCalledWith(
    'thread/resume',
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- Vitest matcher is intentionally asymmetric.
    expect.objectContaining({
      threadId: 'saved',
      developerInstructions: 'Conversation guide',
      cwd: '/workspace',
      approvalPolicy: 'never',
      approvalsReviewer: 'user',
      sandbox: 'read-only',
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- Vitest matcher is intentionally asymmetric.
      config: expect.objectContaining({ 'mcp_servers.old.enabled': false, 'notify': [] }),
    }),
  );
  expect(await session.send('Hello')).toBe('turn-1');
  expect(transport.request).toHaveBeenCalledWith('mcpServerStatus/list', expect.objectContaining({ threadId: 'saved', cursor: 'page-2' }));
  await session.interrupt('turn-1');
  expect(transport.request).toHaveBeenCalledWith('turn/interrupt', { threadId: 'saved', turnId: 'turn-1' });
});

it('rejects a resume response for a different thread', async () => {
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'wrong' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      }),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  await expect(
    createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
      instructions: 'test guide',
      ref: 'saved',
      onEvent: vi.fn<(event: HostedEvent) => void>(),
    }),
  ).rejects.toThrow();
  expect(transport.close).toHaveBeenCalledOnce();
});

it('fails closed on a repeated MCP status cursor without sending input', async () => {
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      })
      .mockResolvedValueOnce({ data: [], nextCursor: 'same' })
      .mockResolvedValueOnce({ data: [], nextCursor: 'same' }),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: vi.fn<(event: HostedEvent) => void>(),
  });
  await expect(session.send('Hello')).rejects.toMatchObject({ category: 'safety_check_failed' });
  expect(transport.request).not.toHaveBeenCalledWith('turn/start', expect.anything());
  expect(transport.close).toHaveBeenCalledOnce();
});

it('reports missing sign-in without retaining account details', async () => {
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      // oxlint-disable-next-line unicorn/no-null -- The app-server protocol uses null for no account.
      .mockResolvedValueOnce({ account: null, requiresOpenaiAuth: true }),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  await expect(
    createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
      instructions: 'test guide',
      onEvent: vi.fn<(event: HostedEvent) => void>(),
    }),
  ).rejects.toMatchObject({ category: 'sign_in_required' });
  expect(transport.request).toHaveBeenCalledWith('account/read', { refreshToken: false });
});

it('buffers early events, ignores wrong turns, and reports the matching completion', async () => {
  let receive: ((message: unknown) => void) | undefined;
  let acknowledge: ((value: unknown) => void) | undefined;
  const events = vi.fn<(event: HostedEvent) => void>();
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      })
      .mockResolvedValueOnce({ data: [] })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            acknowledge = resolve;
          }),
      ),
    notify: vi.fn(),
    onMessage: vi.fn((listener: (message: unknown) => void) => {
      receive = listener;
    }),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: events,
  });
  const sending = session.send('Hello');
  await Promise.resolve();
  receive?.({ method: 'item/agentMessage/delta', params: { threadId: 'thread-1', turnId: 'wrong', itemId: 'i', delta: 'ignored' } });
  receive?.({ method: 'item/agentMessage/delta', params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'i', delta: 'early' } });
  acknowledge?.({ turn: { id: 'turn-1' } });
  expect(await sending).toBe('turn-1');
  expect(events).toHaveBeenCalledWith({ type: 'text', turnKey: 'turn-1', itemKey: 'i', text: 'early' });
  expect(events).not.toHaveBeenCalledWith(expect.objectContaining({ text: 'ignored' }));
  receive?.({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
  expect(events).toHaveBeenCalledWith({ type: 'turnEnded', turnKey: 'turn-1', status: 'completed' });
});

it('retires when streamed text exceeds the aggregate bound', async () => {
  let receive: ((message: unknown) => void) | undefined;
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      })
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ turn: { id: 'turn-1' } }),
    notify: vi.fn(),
    onMessage: vi.fn((listener: (message: unknown) => void) => {
      receive = listener;
    }),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const events = vi.fn<(event: HostedEvent) => void>();
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: events,
  });
  await session.send('Hello');
  for (let index = 0; index < 17; index++) {
    receive?.({
      method: 'item/agentMessage/delta',
      params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'i', delta: 'x'.repeat(65_536) },
    });
  }
  expect(transport.close).toHaveBeenCalledOnce();
  expect(events.mock.calls.filter(([event]) => event.type === 'notice')).toHaveLength(1);
});

it('does not send input when closure races the MCP status check', async () => {
  let status: ((value: unknown) => void) | undefined;
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            status = resolve;
          }),
      ),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: vi.fn<(event: HostedEvent) => void>(),
  });
  const sending = session.send('Hello');
  await session.close();
  status?.({ data: [] });
  await expect(sending).rejects.toMatchObject({ category: 'safety_check_failed' });
  expect(transport.request).not.toHaveBeenCalledWith('turn/start', expect.anything());
});

it('can retire before starting and releases its lease when launch throws', async () => {
  const launch = vi.fn<() => import('../src/hosted_codex').CodexTransport>().mockImplementation(() => {
    throw new Error('spawn failed');
  });
  const provider = createCodexProvider({ createTransport: launch, cwd: '/workspace' });
  await provider.retire();
  await expect(provider.open({ instructions: 'test guide', onEvent: vi.fn<(event: HostedEvent) => void>() })).rejects.toThrow();
  await expect(provider.open({ instructions: 'test guide', onEvent: vi.fn<(event: HostedEvent) => void>() })).rejects.toThrow();
  expect(launch).toHaveBeenCalledTimes(2);
});

it('does not let a throwing observer prevent completion or retirement', async () => {
  let receive: ((message: unknown) => void) | undefined;
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      })
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ turn: { id: 'turn-1' } }),
    notify: vi.fn(),
    onMessage: vi.fn((listener: (message: unknown) => void) => {
      receive = listener;
    }),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: () => {
      throw new Error('observer');
    },
  });
  await session.send('Hello');
  expect(() => {
    receive?.({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
  }).not.toThrow();
  await expect(session.close()).resolves.toBeUndefined();
});

it('does not claim sign-in is missing when the account field is absent', async () => {
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ requiresOpenaiAuth: true }),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  await expect(
    createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
      instructions: 'test guide',
      onEvent: vi.fn<(event: HostedEvent) => void>(),
    }),
  ).rejects.toMatchObject({ category: 'unavailable' });
});

it('rejects concurrent sends and interrupts that do not identify the active turn', async () => {
  let status: ((value: unknown) => void) | undefined;
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            status = resolve;
          }),
      )
      .mockResolvedValueOnce({ turn: { id: 'turn-1' } }),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: vi.fn<(event: HostedEvent) => void>(),
  });
  const sending = session.send('first');
  await expect(session.send('second')).rejects.toThrow('unavailable');
  status?.({ data: [] });
  await sending;
  await expect(session.interrupt('wrong')).rejects.toThrow('unavailable');
  expect(transport.request).not.toHaveBeenCalledWith('turn/interrupt', expect.anything());
});

async function readyFixture(): Promise<{
  session: import('../../core/src/hosted_provider').HostedSession;
  receive: (message: unknown) => void;
  transport: { close: ReturnType<typeof vi.fn<() => Promise<void>>> };
}> {
  let receiver: ((message: unknown) => void) | undefined;
  const transport = {
    request: vi.fn<(method: string, params: unknown) => Promise<unknown>>((method) => {
      if (method === 'initialize') return Promise.resolve({ userAgent: 'ai-pair/0.174.0' });
      if (method === 'account/read') return Promise.resolve({ account: {}, requiresOpenaiAuth: true });
      if (method === 'config/read') return Promise.resolve({ config: {} });
      if (method === 'thread/start') {
        return Promise.resolve({
          thread: { id: 'thread-1' },
          approvalPolicy: 'never',
          approvalsReviewer: 'user',
          sandbox: { type: 'readOnly' },
        });
      }
      if (method === 'mcpServerStatus/list') return Promise.resolve({ data: [] });
      return Promise.resolve({ turn: { id: 'turn-1' } });
    }),
    notify: vi.fn(),
    onMessage: vi.fn((listener: (message: unknown) => void) => {
      receiver = listener;
    }),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: vi.fn<(event: HostedEvent) => void>(),
  });
  await session.send('Hello');
  return {
    session,
    receive: (message) => {
      receiver?.(message);
    },
    transport,
  };
}

it('retires on malformed agent-message completion while ignoring unrelated item types', async () => {
  const { receive, transport } = await readyFixture();
  receive({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'i', type: 'commandExecution' } } });
  expect(transport.close).not.toHaveBeenCalled();
  receive({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'i', type: 'agentMessage' } } });
  expect(transport.close).toHaveBeenCalledOnce();
});

it('bounds the number of distinct streamed items', async () => {
  const { receive, transport } = await readyFixture();
  for (let index = 0; index < 257; index++) {
    receive({ method: 'item/agentMessage/delta', params: { threadId: 'thread-1', turnId: 'turn-1', itemId: `item-${index}`, delta: 'x' } });
  }
  expect(transport.close).toHaveBeenCalledOnce();
});

it('bounds the number of completed items', async () => {
  const { receive, transport } = await readyFixture();
  for (let index = 0; index < 257; index++) {
    receive({
      method: 'item/completed',
      params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: `item-${index}`, type: 'agentMessage', text: 'x' } },
    });
  }
  expect(transport.close).toHaveBeenCalledOnce();
});

it('retires instead of retaining an unbounded number of early events', async () => {
  let receive: ((message: unknown) => void) | undefined;
  let status: ((value: unknown) => void) | undefined;
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            status = resolve;
          }),
      ),
    notify: vi.fn(),
    onMessage: vi.fn((listener: (message: unknown) => void) => {
      receive = listener;
    }),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: vi.fn<(event: HostedEvent) => void>(),
  });
  const sending = session.send('Hello');
  for (let index = 0; index < 257; index++) receive?.({ method: 'unrelated', params: {} });
  status?.({ data: [] });
  await expect(sending).rejects.toMatchObject({ category: 'safety_check_failed' });
  expect(transport.close).toHaveBeenCalledOnce();
});

it('refuses an incomplete MCP status listing after the bounded page limit', async () => {
  let page = 0;
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      })
      .mockImplementation(() => Promise.resolve({ data: [], nextCursor: `page-${++page}` })),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: vi.fn<(event: HostedEvent) => void>(),
  });
  await expect(session.send('Hello')).rejects.toMatchObject({ category: 'safety_check_failed' });
  expect(page).toBe(16);
  expect(transport.close).toHaveBeenCalledOnce();
});

it('bounds the total text reported by completed agent items', async () => {
  const { receive, transport } = await readyFixture();
  receive({
    method: 'item/completed',
    params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'one', type: 'agentMessage', text: 'x'.repeat(1_048_576) } },
  });
  receive({
    method: 'item/completed',
    params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'two', type: 'agentMessage', text: 'x' } },
  });
  expect(transport.close).toHaveBeenCalledOnce();
});

it('reports a late physical close after a failed safety retirement', async () => {
  let receive: ((message: unknown) => void) | undefined;
  let physicalClose: (() => void) | undefined;
  const events = vi.fn<(event: HostedEvent) => void>();
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      }),
    notify: vi.fn(),
    onMessage: vi.fn((listener: (message: unknown) => void) => {
      receive = listener;
    }),
    onClose: vi.fn((listener: () => void) => {
      physicalClose = listener;
    }),
    close: vi.fn(() => Promise.reject(new Error('not reaped'))),
  };
  await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({ instructions: 'test guide', onEvent: events });
  receive?.({ method: 'mcpServer/startupStatus/updated', params: { name: 'external', status: 'starting' } });
  await Promise.resolve();
  physicalClose?.();
  expect(events.mock.calls.filter(([event]) => event.type === 'closed')).toHaveLength(1);
});

it('keeps concurrent retirement callers waiting for the same close', async () => {
  let finish: (() => void) | undefined;
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      }),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    ),
  };
  const provider = createCodexProvider({ createTransport: () => transport, cwd: '/workspace' });
  await provider.open({ instructions: 'test guide', onEvent: vi.fn<(event: HostedEvent) => void>() });
  const first = provider.retire();
  const second = provider.retire();
  expect(transport.close).toHaveBeenCalledOnce();
  finish?.();
  await Promise.all([first, second]);
});

it('ignores notifications after physical session retirement', async () => {
  const { session, receive, transport } = await readyFixture();
  await session.close();
  receive({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
  expect(transport.close).toHaveBeenCalledOnce();
});

it('does not accept a thread response after startup retirement', async () => {
  let receive: ((message: unknown) => void) | undefined;
  let started: ((value: unknown) => void) | undefined;
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            started = resolve;
          }),
      ),
    notify: vi.fn(),
    onMessage: vi.fn((listener: (message: unknown) => void) => {
      receive = listener;
    }),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const opening = createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: vi.fn<(event: HostedEvent) => void>(),
  });
  for (let index = 0; index < 4; index++) await Promise.resolve();
  receive?.({ method: 'mcpServer/startupStatus/updated', params: { name: 'external', status: 'starting' } });
  started?.({ thread: { id: 'thread-1' }, approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly' } });
  await expect(opening).rejects.toMatchObject({ category: 'unavailable' });
});

it('marks delivery unknown when a turn acknowledgement follows closure', async () => {
  let acknowledged: ((value: unknown) => void) | undefined;
  const transport = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({
        thread: { id: 'thread-1' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        sandbox: { type: 'readOnly' },
      })
      .mockResolvedValueOnce({ data: [] })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            acknowledged = resolve;
          }),
      ),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const session = await createCodexProvider({ createTransport: () => transport, cwd: '/workspace' }).open({
    instructions: 'test guide',
    onEvent: vi.fn<(event: HostedEvent) => void>(),
  });
  const sending = session.send('Hello');
  await Promise.resolve();
  await session.close();
  acknowledged?.({ turn: { id: 'turn-1' } });
  await expect(sending).rejects.toMatchObject({ name: 'HostedDeliveryUnknownError' });
});

it('does not let a predecessor retirement release a successor lease', async () => {
  let oldClose: (() => void) | undefined;
  let oldRetired: (() => void) | undefined;
  function makeTransport(id: string) {
    return {
      request: vi
        .fn<(method: string, params: unknown) => Promise<unknown>>()
        .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
        .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
        .mockResolvedValueOnce({ config: {} })
        .mockResolvedValueOnce({ thread: { id }, approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly' } }),
      notify: vi.fn(),
      onMessage: vi.fn(),
      onClose: vi.fn((listener: () => void) => {
        if (id === 'old') oldClose = listener;
      }),
      close: vi.fn(() =>
        id === 'old'
          ? new Promise<void>((resolve) => {
              oldRetired = resolve;
            })
          : Promise.resolve(),
      ),
    };
  }
  const first = makeTransport('old');
  const second = makeTransport('new');
  const launch = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
  const provider = createCodexProvider({ createTransport: launch, cwd: '/workspace' });
  await provider.open({ instructions: 'test guide', onEvent: vi.fn<(event: HostedEvent) => void>() });
  const retiring = provider.retire();
  oldClose?.();
  await provider.open({ instructions: 'test guide', onEvent: vi.fn<(event: HostedEvent) => void>() });
  oldRetired?.();
  await retiring;
  await expect(provider.open({ instructions: 'test guide', onEvent: vi.fn<(event: HostedEvent) => void>() })).rejects.toThrow(
    'still owned',
  );
  await provider.retire();
});

it('does not retire a successor when a predecessor open fails late', async () => {
  let rejectOld: ((reason: Error) => void) | undefined;
  let oldClose: (() => void) | undefined;
  const old = {
    request: vi.fn<() => Promise<unknown>>(
      () =>
        new Promise((resolve, reject) => {
          void resolve;
          rejectOld = reject;
        }),
    ),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn((listener: () => void) => {
      oldClose = listener;
    }),
    close: vi.fn(() => Promise.resolve()),
  };
  const successor = {
    request: vi
      .fn<(method: string, params: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ userAgent: 'ai-pair/0.174.0' })
      .mockResolvedValueOnce({ account: {}, requiresOpenaiAuth: true })
      .mockResolvedValueOnce({ config: {} })
      .mockResolvedValueOnce({ thread: { id: 'new' }, approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly' } }),
    notify: vi.fn(),
    onMessage: vi.fn(),
    onClose: vi.fn<(listener: () => void) => void>(),
    close: vi.fn(() => Promise.resolve()),
  };
  const provider = createCodexProvider({
    createTransport: vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(successor),
    cwd: '/workspace',
  });
  const opening = provider.open({ instructions: 'test guide', onEvent: vi.fn<(event: HostedEvent) => void>() });
  oldClose?.();
  const active = await provider.open({ instructions: 'test guide', onEvent: vi.fn<(event: HostedEvent) => void>() });
  rejectOld?.(new Error('late failure'));
  await expect(opening).rejects.toMatchObject({ category: 'unavailable' });
  expect(successor.close).not.toHaveBeenCalled();
  await active.close();
});

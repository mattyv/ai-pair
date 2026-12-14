import { describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/conversation';
import { HostedDeliveryUnknownError, type HostedEvent, type HostedProvider, type HostedSession } from '../src/hosted_provider';

vi.mock('../src/hosted_provider', () => ({ HostedDeliveryUnknownError: class extends Error {} }));

/** Provides an inert callback until each test supplies its controlled effect. */
function noop(): void {}

describe('hosted conversation ownership', () => {
  it('waits for matching terminal evidence before sending the next queued reply', async () => {
    let publish: (event: HostedEvent) => void = noop;
    const session = {
      ref: 'thread-1',
      send: vi.fn().mockResolvedValueOnce('turn-1').mockResolvedValueOnce('turn-2'),
      interrupt: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const provider: HostedProvider = {
      retire: vi.fn().mockResolvedValue(undefined),
      capabilities: {
        resume: true,
        interrupt: true,
        streamedText: true,
        steering: 'none',
        nativeApprovals: 'unsupported',
        nativeWriteApprovals: 'unsupported',
        sandbox: 'read-only',
      },
      open: vi.fn<HostedProvider['open']>(({ onEvent }) => {
        publish = onEvent;
        return Promise.resolve(session);
      }),
    };
    const conversation = new Conversation(provider, vi.fn<(event: HostedEvent) => void>());
    await conversation.send('first');
    await conversation.send('second');
    expect(session.send).toHaveBeenCalledTimes(1);
    publish({ type: 'turnEnded', turnKey: 'other', status: 'completed' });
    expect(session.send).toHaveBeenCalledTimes(1);
    publish({ type: 'turnEnded', turnKey: 'turn-1', status: 'interrupted' });
    await vi.waitFor(() => {
      expect(session.send).toHaveBeenCalledTimes(2);
    });
  });
});

it('discards pending replies when Stop is requested', async () => {
  let publish: (event: HostedEvent) => void = noop;
  const session = {
    ref: 'thread',
    send: vi.fn().mockResolvedValue('turn'),
    interrupt: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
  };
  const provider: HostedProvider = {
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    retire: vi.fn().mockResolvedValue(undefined),
    open: vi.fn<HostedProvider['open']>(({ onEvent }) => {
      publish = onEvent;
      return Promise.resolve(session);
    }),
  };
  const observer = vi.fn<(event: HostedEvent) => void>();
  const conversation = new Conversation(provider, observer);
  await conversation.send('First');
  await conversation.send('Queued');
  await conversation.stop();
  expect(observer).toHaveBeenCalledWith({ type: 'notice', message: 'Stopped: waiting replies were discarded.' });
  publish({ type: 'turnEnded', turnKey: 'turn', status: 'interrupted' });
  await Promise.resolve();
  expect(session.send).toHaveBeenCalledTimes(1);
});

it('handles a complete turn delivered before its send acknowledgement', async () => {
  let publish: (event: HostedEvent) => void = noop;
  const observer = vi.fn<(event: HostedEvent) => void>();
  const session = {
    ref: 'thread',
    send: vi.fn(() => {
      publish({ type: 'text', turnKey: 'turn', itemKey: 'item', text: 'Hello' });
      publish({ type: 'turnEnded', turnKey: 'turn', status: 'completed' });
      return Promise.resolve('turn');
    }),
    interrupt: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const provider: HostedProvider = {
    retire: vi.fn().mockResolvedValue(undefined),
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    open: vi.fn<HostedProvider['open']>(({ onEvent }) => {
      publish = onEvent;
      return Promise.resolve(session);
    }),
  };
  const conversation = new Conversation(provider, observer);
  await conversation.send('Hello');
  expect(observer).toHaveBeenCalledTimes(3);
  await conversation.send('Again');
  expect(session.send).toHaveBeenCalledTimes(2);
});

it('does not submit a reply when stopped while opening', async () => {
  let finishOpen: (value: HostedSession) => void = noop;
  const session = { ref: 'thread', send: vi.fn(), interrupt: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
  const provider: HostedProvider = {
    retire: vi.fn().mockResolvedValue(undefined),
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    open: vi.fn(
      () =>
        new Promise<HostedSession>((resolve) => {
          finishOpen = resolve;
        }),
    ),
  };
  const conversation = new Conversation(provider, vi.fn<(event: HostedEvent) => void>());
  const sending = conversation.send('Hello');
  await conversation.stop();
  finishOpen(session);
  await sending;
  expect(session.send).not.toHaveBeenCalled();
});

it('continues after a terminal event even if its observer throws', async () => {
  let publish: (event: HostedEvent) => void = noop;
  const session = {
    ref: 'thread',
    send: vi.fn().mockResolvedValueOnce('first').mockResolvedValueOnce('second'),
    interrupt: vi.fn(),
    close: vi.fn(),
  };
  const provider: HostedProvider = {
    retire: vi.fn().mockResolvedValue(undefined),
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    open: vi.fn<HostedProvider['open']>(({ onEvent }) => {
      publish = onEvent;
      return Promise.resolve(session);
    }),
  };
  const conversation = new Conversation(provider, () => {
    throw new Error('observer failed');
  });
  await conversation.send('First');
  await conversation.send('Second');
  publish({ type: 'turnEnded', turnKey: 'first', status: 'completed' });
  await vi.waitFor(() => {
    expect(session.send).toHaveBeenCalledTimes(2);
  });
});

it('resumes its saved reference after a confirmed idle close', async () => {
  let publish: (event: HostedEvent) => void = noop;
  const session = { ref: 'thread', send: vi.fn().mockResolvedValue('turn'), interrupt: vi.fn(), close: vi.fn() };
  const provider: HostedProvider = {
    retire: vi.fn().mockResolvedValue(undefined),
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    open: vi.fn<HostedProvider['open']>(({ onEvent }) => {
      publish = onEvent;
      return Promise.resolve(session);
    }),
  };
  const conversation = new Conversation(provider, vi.fn<(event: HostedEvent) => void>());
  await conversation.send('First');
  publish({ type: 'turnEnded', turnKey: 'turn', status: 'completed' });
  publish({ type: 'closed' });
  await conversation.send('Next');
  // oxlint-disable-next-line typescript/unbound-method -- this is a standalone mock, not a method call.
  expect(provider.open).toHaveBeenLastCalledWith(expect.objectContaining({ ref: 'thread' }));
});

it('does not replay a reply whose delivery is unknown', async () => {
  const session = { ref: 'thread', send: vi.fn().mockRejectedValue(new HostedDeliveryUnknownError()), interrupt: vi.fn(), close: vi.fn() };
  const provider: HostedProvider = {
    retire: vi.fn().mockResolvedValue(undefined),
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    open: vi.fn().mockResolvedValue(session),
  };
  const conversation = new Conversation(provider, vi.fn<(event: HostedEvent) => void>());
  await expect(conversation.send('First')).rejects.toBeInstanceOf(HostedDeliveryUnknownError);
  await expect(conversation.send('Second')).rejects.toThrow();
  expect(session.send).toHaveBeenCalledTimes(1);
});

it('keeps ambiguous delivery blocked after a delayed close notification', async () => {
  let publish: (event: HostedEvent) => void = noop;
  const session = { ref: 'thread', send: vi.fn().mockRejectedValue(new HostedDeliveryUnknownError()), interrupt: vi.fn(), close: vi.fn() };
  const provider: HostedProvider = {
    retire: vi.fn().mockResolvedValue(undefined),
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    open: vi.fn<HostedProvider['open']>(({ onEvent }) => {
      publish = onEvent;
      return Promise.resolve(session);
    }),
  };
  const conversation = new Conversation(provider, vi.fn<(event: HostedEvent) => void>());
  await expect(conversation.send('First')).rejects.toBeInstanceOf(HostedDeliveryUnknownError);
  publish({ type: 'closed' });
  await expect(conversation.send('Again')).rejects.toThrow();
  // oxlint-disable-next-line typescript/unbound-method -- this is a standalone mock, not a method call.
  expect(provider.open).toHaveBeenCalledTimes(1);
});

it('rejects a different resumed conversation and retires it', async () => {
  const session = { ref: 'different', send: vi.fn(), interrupt: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
  const provider: HostedProvider = {
    retire: vi.fn().mockResolvedValue(undefined),
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    open: vi.fn().mockResolvedValue(session),
  };
  const conversation = new Conversation(provider, vi.fn<(event: HostedEvent) => void>(), 'saved');
  await expect(conversation.send('First')).rejects.toThrow('different conversation');
  expect(session.close).toHaveBeenCalledOnce();
  expect(session.send).not.toHaveBeenCalled();
  await expect(conversation.send('Again')).rejects.toThrow();
});

it('does not publish a queued failure after the conversation ends', async () => {
  let publish: (event: HostedEvent) => void = noop;
  let rejectSend: (reason: Error) => void = noop;
  const pending = new Promise<string>((resolve, reject) => {
    void resolve;
    rejectSend = reject;
  });
  const session = {
    ref: 'thread',
    send: vi.fn().mockResolvedValueOnce('first').mockReturnValueOnce(pending),
    interrupt: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  };
  const provider: HostedProvider = {
    retire: vi.fn().mockResolvedValue(undefined),
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    open: vi.fn<HostedProvider['open']>(({ onEvent }) => {
      publish = onEvent;
      return Promise.resolve(session);
    }),
  };
  const observer = vi.fn<(event: HostedEvent) => void>();
  const conversation = new Conversation(provider, observer);
  await conversation.send('First');
  await conversation.send('Second');
  publish({ type: 'turnEnded', turnKey: 'first', status: 'completed' });
  await conversation.close();
  observer.mockClear();
  rejectSend(new Error('late'));
  await vi.waitFor(() => {
    expect(session.send).toHaveBeenCalledTimes(2);
  });
  await Promise.resolve();
  expect(observer).not.toHaveBeenCalled();
});

it('bounds the early event buffer and reports that the outcome is unknown', async () => {
  let publish: (event: HostedEvent) => void = noop;
  const observer = vi.fn<(event: HostedEvent) => void>();
  const session = {
    ref: 'thread',
    send: vi.fn(() => {
      for (let index = 0; index < 257; index++) publish({ type: 'text', turnKey: 'turn', itemKey: 'item', text: 'x' });
      return Promise.resolve('turn');
    }),
    interrupt: vi.fn(),
    close: vi.fn(),
  };
  const provider: HostedProvider = {
    retire: vi.fn().mockResolvedValue(undefined),
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    open: vi.fn<HostedProvider['open']>(({ onEvent }) => {
      publish = onEvent;
      return Promise.resolve(session);
    }),
  };
  const conversation = new Conversation(provider, observer);
  await conversation.send('First');
  expect(observer.mock.calls.some(([event]) => event.type === 'notice' && event.message.includes('unknown'))).toBe(true);
  await expect(conversation.send('Again')).rejects.toThrow();
});

it('retires an open result that arrives after an early close', async () => {
  const session = { ref: 'thread', send: vi.fn(), interrupt: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
  const provider: HostedProvider = {
    retire: vi.fn().mockResolvedValue(undefined),
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    open: vi.fn<HostedProvider['open']>(({ onEvent }) => {
      onEvent({ type: 'closed' });
      return Promise.resolve(session);
    }),
  };
  const conversation = new Conversation(provider, vi.fn<(event: HostedEvent) => void>());
  await conversation.send('First');
  expect(session.close).toHaveBeenCalledOnce();
  expect(session.send).not.toHaveBeenCalled();
  expect(conversation.ref).toBeUndefined();
});

it('reports a failure from a queued reply while the session is live', async () => {
  let publish: (event: HostedEvent) => void = noop;
  const session = {
    ref: 'thread',
    send: vi.fn().mockResolvedValueOnce('first').mockRejectedValueOnce(new Error('failed')),
    interrupt: vi.fn(),
    close: vi.fn(),
  };
  const provider: HostedProvider = {
    retire: vi.fn().mockResolvedValue(undefined),
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    open: vi.fn<HostedProvider['open']>(({ onEvent }) => {
      publish = onEvent;
      return Promise.resolve(session);
    }),
  };
  const observer = vi.fn<(event: HostedEvent) => void>();
  const conversation = new Conversation(provider, observer);
  await conversation.send('First');
  await conversation.send('Second');
  publish({ type: 'turnEnded', turnKey: 'first', status: 'completed' });
  await vi.waitFor(() => {
    expect(observer).toHaveBeenCalledWith(expect.objectContaining({ type: 'notice' }));
  });
});

it('does not report successful close when startup fails before retirement is confirmed', async () => {
  let rejectOpen: (reason: Error) => void = noop;
  const provider: HostedProvider = {
    retire: vi.fn().mockResolvedValue(undefined),
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    open: vi.fn(
      () =>
        new Promise<HostedSession>((resolve, reject) => {
          void resolve;
          rejectOpen = reject;
        }),
    ),
  };
  // oxlint-disable-next-line typescript/unbound-method -- this is a standalone mock, not a method call.
  vi.mocked(provider.retire).mockRejectedValue(new Error('retirement unconfirmed'));
  const conversation = new Conversation(provider, vi.fn<(event: HostedEvent) => void>());
  const sending = conversation.send('First');
  const closing = conversation.close();
  rejectOpen(new Error('retirement unconfirmed'));
  await expect(sending).rejects.toThrow();
  await expect(closing).rejects.toThrow('retirement unconfirmed');
});

it('bounds queued replies while a turn is active', async () => {
  const session = { ref: 'thread', send: vi.fn().mockResolvedValue('turn'), interrupt: vi.fn(), close: vi.fn() };
  const provider: HostedProvider = {
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    retire: vi.fn().mockResolvedValue(undefined),
    open: vi.fn().mockResolvedValue(session),
  };
  const conversation = new Conversation(provider, vi.fn<(event: HostedEvent) => void>());
  await conversation.send('First');
  for (let index = 0; index < 16; index++) await conversation.send(`Queued ${index}`);
  await expect(conversation.send('Too many')).rejects.toThrow('queue is full');
  expect(session.send).toHaveBeenCalledTimes(1);
});

it('interrupts the acknowledged turn when stop arrives during send', async () => {
  let acknowledge: (turn: string) => void = noop;
  const session = {
    ref: 'thread',
    send: vi.fn(
      () =>
        new Promise<string>((resolve) => {
          acknowledge = resolve;
        }),
    ),
    interrupt: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
  };
  const provider: HostedProvider = {
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    retire: vi.fn().mockResolvedValue(undefined),
    open: vi.fn().mockResolvedValue(session),
  };
  const conversation = new Conversation(provider, vi.fn<(event: HostedEvent) => void>());
  const sending = conversation.send('First');
  await vi.waitFor(() => {
    expect(session.send).toHaveBeenCalledOnce();
  });
  await conversation.stop();
  acknowledge('turn');
  await sending;
  expect(session.interrupt).toHaveBeenCalledWith('turn');
});

it('reuses one in-flight opening and sends queued input after the first turn', async () => {
  let publish: (event: HostedEvent) => void = noop;
  let finishOpen: (value: HostedSession) => void = noop;
  const session = {
    ref: 'thread',
    send: vi.fn().mockResolvedValueOnce('first').mockResolvedValueOnce('second'),
    interrupt: vi.fn(),
    close: vi.fn(),
  };
  const provider: HostedProvider = {
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    retire: vi.fn().mockResolvedValue(undefined),
    open: vi.fn<HostedProvider['open']>(({ onEvent }) => {
      publish = onEvent;
      return new Promise<HostedSession>((resolve) => {
        finishOpen = resolve;
      });
    }),
  };
  const conversation = new Conversation(provider, vi.fn<(event: HostedEvent) => void>());
  const first = conversation.send('First');
  const second = conversation.send('Second');
  finishOpen(session);
  await Promise.all([first, second]);
  // oxlint-disable-next-line typescript/unbound-method -- this is a standalone mock, not a method call.
  expect(provider.open).toHaveBeenCalledOnce();
  expect(session.send).toHaveBeenCalledTimes(1);
  publish({ type: 'turnEnded', turnKey: 'first', status: 'completed' });
  await vi.waitFor(() => {
    expect(session.send).toHaveBeenCalledTimes(2);
  });
});

it('continues queued input after a turn ends before its acknowledgement', async () => {
  let publish: (event: HostedEvent) => void = noop;
  let acknowledge: (turn: string) => void = noop;
  const session = {
    ref: 'thread',
    send: vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            acknowledge = resolve;
          }),
      )
      .mockResolvedValueOnce('second'),
    interrupt: vi.fn(),
    close: vi.fn(),
  };
  const provider: HostedProvider = {
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    retire: vi.fn().mockResolvedValue(undefined),
    open: vi.fn<HostedProvider['open']>(({ onEvent }) => {
      publish = onEvent;
      return Promise.resolve(session);
    }),
  };
  const conversation = new Conversation(provider, vi.fn<(event: HostedEvent) => void>());
  const first = conversation.send('First');
  await vi.waitFor(() => {
    expect(session.send).toHaveBeenCalledOnce();
  });
  await conversation.send('Second');
  publish({ type: 'turnEnded', turnKey: 'first', status: 'completed' });
  acknowledge('first');
  await first;
  await vi.waitFor(() => {
    expect(session.send).toHaveBeenCalledTimes(2);
  });
});

it('waits for one shared retirement while an opening fails', async () => {
  let rejectOpen: (reason: Error) => void = noop;
  let finishRetirement: () => void = noop;
  const provider: HostedProvider = {
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    retire: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishRetirement = resolve;
        }),
    ),
    open: vi.fn(
      () =>
        new Promise<HostedSession>((resolve, reject) => {
          void resolve;
          rejectOpen = reject;
        }),
    ),
  };
  const conversation = new Conversation(provider, vi.fn<(event: HostedEvent) => void>());
  const send = conversation.send('First');
  const firstClose = conversation.close();
  const secondClose = conversation.close();
  rejectOpen(new Error('open failed'));
  await expect(send).rejects.toThrow();
  finishRetirement();
  await Promise.all([firstClose, secondClose]);
  // oxlint-disable-next-line typescript/unbound-method -- this is a standalone mock, not a method call.
  expect(provider.retire).toHaveBeenCalledOnce();
});

it('ignores late events and send acknowledgements after retirement', async () => {
  let publish: (event: HostedEvent) => void = noop;
  let acknowledge: (turn: string) => void = noop;
  const session = {
    ref: 'thread',
    send: vi.fn(
      () =>
        new Promise<string>((resolve) => {
          acknowledge = resolve;
        }),
    ),
    interrupt: vi.fn(),
    close: vi.fn(),
  };
  const provider: HostedProvider = {
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    retire: vi.fn().mockResolvedValue(undefined),
    open: vi.fn<HostedProvider['open']>(({ onEvent }) => {
      publish = onEvent;
      return Promise.resolve(session);
    }),
  };
  const observer = vi.fn<(event: HostedEvent) => void>();
  const conversation = new Conversation(provider, observer);
  const send = conversation.send('First');
  await vi.waitFor(() => {
    expect(session.send).toHaveBeenCalledOnce();
  });
  await conversation.close();
  observer.mockClear();
  publish({ type: 'turnEnded', turnKey: 'turn', status: 'completed' });
  acknowledge('turn');
  await send;
  expect(observer).not.toHaveBeenCalled();
});

it('does not publish an opened session after end during startup', async () => {
  let finishOpen: (session: HostedSession) => void = noop;
  let finishRetirement: () => void = noop;
  const session = { ref: 'thread', send: vi.fn(), interrupt: vi.fn(), close: vi.fn() };
  const provider: HostedProvider = {
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    retire: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishRetirement = resolve;
        }),
    ),
    open: vi.fn(
      () =>
        new Promise<HostedSession>((resolve) => {
          finishOpen = resolve;
        }),
    ),
  };
  const observer = vi.fn<(event: HostedEvent) => void>();
  const conversation = new Conversation(provider, observer);
  const sending = conversation.send('First');
  const closing = conversation.close();
  finishOpen(session);
  await sending;
  finishRetirement();
  await closing;
  expect(observer).not.toHaveBeenCalled();
  expect(session.send).not.toHaveBeenCalled();
});

it('can retire after an earlier deadline failure once the physical child closes', async () => {
  let publish: (event: HostedEvent) => void = noop;
  const session = { ref: 'thread', send: vi.fn().mockResolvedValue('turn'), interrupt: vi.fn(), close: vi.fn() };
  const retire = vi.fn().mockRejectedValueOnce(new Error('still running')).mockResolvedValueOnce(undefined);
  const provider: HostedProvider = {
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    retire,
    open: vi.fn<HostedProvider['open']>(({ onEvent }) => {
      publish = onEvent;
      return Promise.resolve(session);
    }),
  };
  const observer = vi.fn<(event: HostedEvent) => void>();
  const conversation = new Conversation(provider, observer);
  await conversation.send('First');
  await expect(conversation.close()).rejects.toThrow('still running');
  observer.mockClear();
  publish({ type: 'text', turnKey: 'turn', itemKey: 'item', text: 'late' });
  publish({ type: 'closed' });
  expect(observer).toHaveBeenCalledExactlyOnceWith({ type: 'retired' });
  await expect(conversation.close()).resolves.toBeUndefined();
  expect(retire).toHaveBeenCalledTimes(2);
});

it('ignores events from a closed predecessor after a successor opens', async () => {
  const callbacks: Array<(event: HostedEvent) => void> = [];
  const session = { ref: 'thread', send: vi.fn().mockResolvedValue('turn'), interrupt: vi.fn(), close: vi.fn() };
  const provider: HostedProvider = {
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    retire: vi.fn().mockResolvedValue(undefined),
    open: vi.fn<HostedProvider['open']>(({ onEvent }) => {
      callbacks.push(onEvent);
      return Promise.resolve(session);
    }),
  };
  const observer = vi.fn<(event: HostedEvent) => void>();
  const conversation = new Conversation(provider, observer);
  await conversation.send('First');
  callbacks[0]?.({ type: 'turnEnded', turnKey: 'turn', status: 'completed' });
  callbacks[0]?.({ type: 'closed' });
  await conversation.send('Second');
  observer.mockClear();
  callbacks[0]?.({ type: 'text', turnKey: 'turn', itemKey: 'item', text: 'stale' });
  expect(observer).not.toHaveBeenCalled();
});

it('supplies the conversational guide on fresh and resumed openings', async () => {
  for (const ref of [undefined, 'saved']) {
    const session = { ref: ref ?? 'new', send: vi.fn().mockResolvedValue('turn'), interrupt: vi.fn(), close: vi.fn() };
    const open = vi.fn<HostedProvider['open']>().mockResolvedValue(session);
    const provider: HostedProvider = {
      capabilities: {
        resume: true,
        interrupt: true,
        streamedText: true,
        steering: 'none',
        nativeApprovals: 'unsupported',
        nativeWriteApprovals: 'unsupported',
        sandbox: 'read-only',
      },
      open,
      retire: vi.fn().mockResolvedValue(undefined),
    };
    const conversation = new Conversation(provider, () => {}, ref);
    await conversation.send('Hello');
    const instructions = open.mock.calls[0]?.[0].instructions;
    expect(instructions).toMatch(/calm and direct/i);
    expect(instructions).toMatch(/correction[\s\S]*mistake/i);
    expect(instructions).toMatch(/casual profanity/i);
  }
});

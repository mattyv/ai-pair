/* oxlint-disable typescript/unbound-method, typescript/no-unnecessary-type-conversion -- Deep mocks are spies; event overloads need widening to inspect calls. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { mockDeep } from 'vitest-mock-extended';
import { createCodexProcessTransport, spawnCodexProcessTransport } from '../src/hosted_codex_process';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('../../core/src/hosted_provider', () => ({
  HostedProviderError: class extends Error {
    constructor(readonly category: string) {
      super('Hosted provider is unavailable.');
    }
  },
}));

it('correlates responses, refuses server requests, and waits for child close', async () => {
  const listeners = new Map<string, (...args: never[]) => void>();
  const output = new Map<string, (chunk: Buffer) => void>();
  const child = {
    stdin: { write: vi.fn(() => true), on: vi.fn() },
    stdout: {
      on: vi.fn((event: string, listener: (chunk: Buffer) => void) => {
        output.set(event, listener);
      }),
    },
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      listeners.set(event, listener);
    }),
    onSpawnError: vi.fn(),
    onSpawn: vi.fn((listener: () => void) => {
      listener();
    }),
    kill: vi.fn(() => true),
  };
  const transport = createCodexProcessTransport(() => child);
  const result = transport.request('initialize', {});
  output.get('data')?.(Buffer.from('{"id":1,"result":{"ok":true}}\n'));
  await expect(result).resolves.toEqual({ ok: true });
  output.get('data')?.(Buffer.from('{"id":7,"method":"item/fileChange/requestApproval","params":{}}\n'));
  expect(child.stdin.write).toHaveBeenCalledWith(expect.stringContaining('"code":-32601'));
  const closed = vi.fn();
  const retirement = transport.close().then(closed);
  await Promise.resolve();
  expect(closed).not.toHaveBeenCalled();
  listeners.get('close')?.();
  await retirement;
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
});

it('escalates termination but does not claim retirement without close', async () => {
  vi.useFakeTimers();
  try {
    const callbacks = new Map<string, (...args: never[]) => void>();
    const child = {
      stdin: { write: vi.fn(() => true), on: vi.fn() },
      stdout: { on: vi.fn() },
      on: vi.fn((event: string, listener: (...args: never[]) => void) => {
        callbacks.set(event, listener);
      }),
      onSpawnError: vi.fn(),
      onSpawn: vi.fn((listener: () => void) => {
        listener();
      }),
      kill: vi.fn(() => true),
    };
    const transport = createCodexProcessTransport(() => child);
    const done = vi.fn();
    const closing = transport.close().then(done, () => {});
    await vi.advanceTimersByTimeAsync(2000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(done).not.toHaveBeenCalled();
    callbacks.get('close')?.();
    await closing;
    expect(done).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('contains a failed server-request reply and retires the child', () => {
  const output = new Map<string, (chunk: Buffer) => void>();
  const child = {
    stdin: {
      write: vi.fn(() => {
        throw new Error('broken pipe');
      }),
      on: vi.fn(),
    },
    stdout: {
      on: vi.fn((event: string, listener: (chunk: Buffer) => void) => {
        output.set(event, listener);
      }),
    },
    on: vi.fn(),
    onSpawnError: vi.fn(),
    onSpawn: vi.fn((listener: () => void) => {
      listener();
    }),
    kill: vi.fn(() => true),
  };
  createCodexProcessTransport(() => child);
  expect(() => {
    output.get('data')?.(Buffer.from('{"id":3,"method":"approval","params":{}}\n'));
  }).not.toThrow();
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
});

it('clears retirement timers when kill synchronously closes the child', async () => {
  vi.useFakeTimers();
  try {
    const callbacks = new Map<string, (...args: never[]) => void>();
    const child = {
      stdin: { write: vi.fn(() => true), on: vi.fn() },
      stdout: { on: vi.fn() },
      on: vi.fn((event: string, listener: (...args: never[]) => void) => {
        callbacks.set(event, listener);
      }),
      onSpawnError: vi.fn(),
      onSpawn: vi.fn((listener: () => void) => {
        listener();
      }),
      kill: vi.fn(() => {
        callbacks.get('close')?.();
        return true;
      }),
    };
    const transport = createCodexProcessTransport(() => child);
    await transport.close();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('scopes malformed frames to the child and rejects pending work', async () => {
  const callbacks = new Map<string, (...args: never[]) => void>();
  let receive: ((chunk: Buffer) => void) | undefined;
  const child = {
    stdin: { write: vi.fn(() => true), on: vi.fn() },
    stdout: {
      on: vi.fn((event: string, listener: (chunk: Buffer) => void) => {
        void event;
        receive = listener;
      }),
    },
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      callbacks.set(event, listener);
    }),
    onSpawnError: vi.fn(),
    onSpawn: vi.fn((listener: () => void) => {
      listener();
    }),
    kill: vi.fn(() => true),
  };
  const transport = createCodexProcessTransport(() => child);
  const request = transport.request('initialize', {});
  const rejected = expect(request).rejects.toThrow('disconnected');
  receive?.(Buffer.from('not-json\n'));
  await rejected;
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  callbacks.get('close')?.();
});

it('isolates observers and propagates notifications and request errors', async () => {
  const callbacks = new Map<string, (...args: never[]) => void>();
  let receive: ((chunk: Buffer) => void) | undefined;
  const child = {
    stdin: { write: vi.fn(() => true), on: vi.fn() },
    stdout: {
      on: vi.fn((event: string, listener: (chunk: Buffer) => void) => {
        void event;
        receive = listener;
      }),
    },
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      callbacks.set(event, listener);
    }),
    onSpawnError: vi.fn(),
    onSpawn: vi.fn((listener: () => void) => {
      listener();
    }),
    kill: vi.fn(() => true),
  };
  const transport = createCodexProcessTransport(() => child);
  const observed = vi.fn<(message: unknown) => void>();
  transport.onMessage(() => {
    throw new Error('observer');
  });
  transport.onMessage(observed);
  receive?.(Buffer.from('{"method":"notice","params":{}}\n'));
  expect(observed).toHaveBeenCalledOnce();
  const request = transport.request('turn/start', {});
  receive?.(Buffer.from('{"id":1,"error":{"code":1,"message":"ignored"}}\n'));
  await expect(request).rejects.toThrow('request rejected');
  transport.onClose?.(() => {
    throw new Error('observer');
  });
  const closed = vi.fn<() => void>();
  transport.onClose?.(closed);
  callbacks.get('close')?.();
  expect(closed).toHaveBeenCalledOnce();
  await expect(transport.request('again', {})).rejects.toThrow('unavailable');
});

it('classifies a missing executable without forwarding system error text', async () => {
  let spawnError: ((code: string | undefined) => void) | undefined;
  const child = {
    stdin: { write: vi.fn(() => true), on: vi.fn() },
    stdout: { on: vi.fn() },
    on: vi.fn(),
    onSpawn: vi.fn((listener: () => void) => {
      listener();
    }),
    kill: vi.fn(() => true),
    onSpawnError: vi.fn((listener: (code: string | undefined) => void) => {
      spawnError = listener;
    }),
  };
  const transport = createCodexProcessTransport(() => child);
  const request = transport.request('initialize', {});
  const rejected = expect(request).rejects.toMatchObject({ category: 'cli_missing' });
  spawnError?.('ENOENT');
  await rejected;
});

it('bounds pending requests and rejects backpressured writes', async () => {
  const callbacks = new Map<string, (...args: never[]) => void>();
  const child = {
    stdin: { write: vi.fn(() => true), on: vi.fn() },
    stdout: { on: vi.fn() },
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      callbacks.set(event, listener);
    }),
    onSpawnError: vi.fn(),
    onSpawn: vi.fn((listener: () => void) => {
      listener();
    }),
    kill: vi.fn(() => true),
  };
  const transport = createCodexProcessTransport(() => child);
  const pending = Array.from({ length: 32 }, () => transport.request('pending', {}));
  for (const promise of pending) void promise.catch(() => {});
  await expect(transport.request('overflow', {})).rejects.toThrow('unavailable');
  const closing = transport.close();
  await Promise.all(pending.map((promise) => expect(promise).rejects.toThrow('disconnected')));
  callbacks.get('close')?.();
  await closing;
  const otherCallbacks = new Map<string, (...args: never[]) => void>();
  const otherChild = {
    onSpawnError: vi.fn(),
    stdin: { write: vi.fn(() => false), on: vi.fn() },
    stdout: { on: vi.fn() },
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      otherCallbacks.set(event, listener);
    }),
    onSpawn: vi.fn((listener: () => void) => {
      listener();
    }),
    kill: vi.fn(() => true),
  };
  const other = createCodexProcessTransport(() => otherChild);
  await expect(other.request('send', {})).rejects.toThrow('write failed');
  expect(otherChild.kill).toHaveBeenCalledWith('SIGTERM');
  otherCallbacks.get('close')?.();
  await other.close();
});

it('retires on a request timeout and fails closed for excessive stdout', async () => {
  vi.useFakeTimers();
  try {
    const output = new Map<string, (chunk: Buffer) => void>();
    const callbacks = new Map<string, (...args: never[]) => void>();
    const child = {
      stdin: { write: vi.fn(() => true), on: vi.fn() },
      stdout: {
        on: vi.fn((event: string, listener: (chunk: Buffer) => void) => {
          output.set(event, listener);
        }),
      },
      on: vi.fn((event: string, listener: (...args: never[]) => void) => {
        callbacks.set(event, listener);
      }),
      onSpawnError: vi.fn(),
      onSpawn: vi.fn((listener: () => void) => {
        listener();
      }),
      kill: vi.fn(() => true),
    };
    const transport = createCodexProcessTransport(() => child);
    const pending = transport.request('slow', {});
    const rejection = expect(pending).rejects.toThrow('timed out');
    await vi.advanceTimersByTimeAsync(30_000);
    await rejection;
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    callbacks.get('close')?.();
    const second = createCodexProcessTransport(() => child);
    output.get('data')?.(Buffer.alloc(4_194_305));
    expect(child.kill).toHaveBeenCalledTimes(2);
    callbacks.get('close')?.();
    await second.close();
  } finally {
    vi.useRealTimers();
  }
});

it('starts Codex with disabled feature overrides and adapts the child lifecycle', async () => {
  const child = mockDeep<ChildProcessWithoutNullStreams>();
  vi.mocked(spawn).mockReturnValue(child);
  const transport = spawnCodexProcessTransport('/workspace');
  expect(vi.mocked(spawn).mock.calls[0]).toEqual([
    'codex',
    expect.arrayContaining(['app-server', '--listen', 'stdio://', 'features.shell_tool=false', 'notify=[]']),
    { cwd: '/workspace', stdio: ['pipe', 'pipe', 'ignore'] },
  ]);
  expect(child.stdout.on).toHaveBeenCalledWith('data', expect.any(Function));
  expect(child.on).toHaveBeenCalledWith('close', expect.any(Function));
  expect(child.on).toHaveBeenCalledWith('error', expect.any(Function));
  const closeListener = child.on.mock.calls.find(([event]) => String(event) === 'close')?.[1];
  const closing = transport.close();
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  closeListener?.();
  await closing;
});

it('handles split and combined records and ignores unknown response IDs', async () => {
  const output = new Map<string, (chunk: Buffer) => void>();
  const callbacks = new Map<string, (...args: never[]) => void>();
  const child = {
    stdin: { write: vi.fn(() => true), on: vi.fn() },
    stdout: {
      on: vi.fn((event: string, listener: (chunk: Buffer) => void) => {
        output.set(event, listener);
      }),
    },
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      callbacks.set(event, listener);
    }),
    onSpawnError: vi.fn(),
    onSpawn: vi.fn((listener: () => void) => {
      listener();
    }),
    kill: vi.fn(() => true),
  };
  const transport = createCodexProcessTransport(() => child);
  const observed = vi.fn<(message: unknown) => void>();
  transport.onMessage(observed);
  const result = transport.request('read', {});
  output.get('data')?.(Buffer.from('{"id":999,"result":{}}\n{"id":1,"res'));
  output.get('data')?.(Buffer.from('ult":{"ok":true}}\n{"method":"updated","params":{}}\n'));
  await expect(result).resolves.toEqual({ ok: true });
  expect(observed).toHaveBeenCalledWith({ method: 'updated', params: {} });
  transport.notify('done', {});
  expect(child.stdin.write).toHaveBeenCalledWith('{"method":"done","params":{}}\n');
  const closing = transport.close();
  callbacks.get('close')?.();
  await closing;
  transport.notify('late');
  expect(child.stdin.write).toHaveBeenCalledTimes(2);
});

it('rejects a request that exceeds the outgoing frame bound', async () => {
  const callbacks = new Map<string, (...args: never[]) => void>();
  const child = {
    stdin: { write: vi.fn(() => true), on: vi.fn() },
    stdout: { on: vi.fn() },
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      callbacks.set(event, listener);
    }),
    onSpawnError: vi.fn(),
    onSpawn: vi.fn((listener: () => void) => {
      listener();
    }),
    kill: vi.fn(() => true),
  };
  const transport = createCodexProcessTransport(() => child);
  await expect(transport.request('send', { text: 'x'.repeat(4_194_304) })).rejects.toThrow('write failed');
  expect(child.stdin.write).not.toHaveBeenCalled();
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  callbacks.get('close')?.();
  await transport.close();
});

it('retains failed retirement until actual child close after the deadline', async () => {
  vi.useFakeTimers();
  try {
    const callbacks = new Map<string, (...args: never[]) => void>();
    const child = {
      stdin: { write: vi.fn(() => true), on: vi.fn() },
      stdout: { on: vi.fn() },
      on: vi.fn((event: string, listener: (...args: never[]) => void) => {
        callbacks.set(event, listener);
      }),
      onSpawnError: vi.fn(),
      onSpawn: vi.fn((listener: () => void) => {
        listener();
      }),
      kill: vi.fn(() => true),
    };
    const transport = createCodexProcessTransport(() => child);
    const closed = vi.fn<() => void>();
    transport.onClose?.(closed);
    const result = expect(transport.close()).rejects.toThrow('did not exit');
    await vi.advanceTimersByTimeAsync(5000);
    await result;
    expect(closed).not.toHaveBeenCalled();
    callbacks.get('close')?.();
    expect(closed).toHaveBeenCalledOnce();
    await expect(transport.close()).resolves.toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['stdin', 'child', 'schema'])('retires on %s error without delivering malformed data', async (kind) => {
  const callbacks = new Map<string, (...args: never[]) => void>();
  let inputError: (() => void) | undefined;
  let receive: ((chunk: Buffer) => void) | undefined;
  const child = {
    stdin: {
      write: vi.fn(() => true),
      on: vi.fn((event: 'error', listener: () => void) => {
        void event;
        inputError = listener;
      }),
    },
    stdout: {
      on: vi.fn((event: string, listener: (chunk: Buffer) => void) => {
        void event;
        receive = listener;
      }),
    },
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      callbacks.set(event, listener);
    }),
    onSpawnError: vi.fn(),
    onSpawn: vi.fn((listener: () => void) => {
      listener();
    }),
    kill: vi.fn(() => true),
  };
  const transport = createCodexProcessTransport(() => child);
  const observed = vi.fn<(message: unknown) => void>();
  transport.onMessage(observed);
  if (kind === 'stdin') inputError?.();
  else if (kind === 'child') callbacks.get('error')?.();
  else receive?.(Buffer.from('{"unexpected":true}\n'));
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  expect(observed).not.toHaveBeenCalled();
  callbacks.get('close')?.();
  await transport.close();
});

it('classifies spawn errors through the real child adapter before generic cleanup', async () => {
  const child = mockDeep<ChildProcessWithoutNullStreams>();
  child.stdin.write.mockReturnValue(true);
  vi.mocked(spawn).mockReturnValue(child);
  const transport = spawnCodexProcessTransport('/workspace');
  const response = transport.request('initialize', {});
  const failed = expect(response).rejects.toMatchObject({ category: 'cli_missing' });
  const listeners = child.on.mock.calls.filter(([event]) => String(event) === 'error').map(([, listener]) => listener);
  for (const listener of listeners) Reflect.apply(listener, undefined, [Object.assign(new Error('private path'), { code: 'ENOENT' })]);
  await failed;
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  const closed = child.on.mock.calls.find(([event]) => String(event) === 'close')?.[1];
  closed?.();
  await transport.close();
});

it('forwards child stdout and closes cleanly when the spawned process exits', async () => {
  const child = mockDeep<ChildProcessWithoutNullStreams>();
  child.stdin.write.mockReturnValue(true);
  vi.mocked(spawn).mockReturnValue(child);
  const transport = spawnCodexProcessTransport('/workspace');
  const response = transport.request('initialize', {});
  const data = child.stdout.on.mock.calls.find(([event]) => String(event) === 'data')?.[1];
  if (data === undefined) throw new Error('No stdout listener');
  Reflect.apply(data, undefined, [Buffer.from('{"id":1,"result":{"ready":true}}\n')]);
  await expect(response).resolves.toEqual({ ready: true });
  const closed = vi.fn<() => void>();
  transport.onClose?.(closed);
  const onClose = child.on.mock.calls.find(([event]) => String(event) === 'close')?.[1];
  onClose?.();
  expect(closed).toHaveBeenCalledOnce();
  await expect(transport.request('late', {})).rejects.toThrow('unavailable');
});

it('reports a non-ENOENT spawn error without forwarding system details', async () => {
  const child = mockDeep<ChildProcessWithoutNullStreams>();
  child.stdin.write.mockReturnValue(true);
  vi.mocked(spawn).mockReturnValue(child);
  const transport = spawnCodexProcessTransport('/workspace');
  const failed = expect(transport.request('initialize', {})).rejects.toMatchObject({ category: 'unavailable' });
  const listeners = child.on.mock.calls.filter(([event]) => String(event) === 'error').map(([, listener]) => listener);
  for (const listener of listeners) Reflect.apply(listener, undefined, [new Error('private system detail')]);
  await failed;
  const onClose = child.on.mock.calls.find(([event]) => String(event) === 'close')?.[1];
  onClose?.();
  await transport.close();
});

it.each(['stdin', 'child', 'spawn', 'oversize', 'invalid-json', 'invalid-schema', 'server-reply', 'write', 'request-timeout'])(
  'contains a failed retirement after %s without an unhandled rejection',
  async (trigger) => {
    vi.useFakeTimers();
    try {
      const callbacks = new Map<string, (...args: never[]) => void>();
      let inputError: (() => void) | undefined;
      let spawnError: ((code: string | undefined) => void) | undefined;
      let receive: ((chunk: Buffer) => void) | undefined;
      const child = {
        stdin: {
          write: vi.fn(() => trigger !== 'server-reply' && trigger !== 'write'),
          on: vi.fn((event: 'error', listener: () => void) => {
            void event;
            inputError = listener;
          }),
        },
        stdout: {
          on: vi.fn((event: string, listener: (chunk: Buffer) => void) => {
            void event;
            receive = listener;
          }),
        },
        on: vi.fn((event: string, listener: (...args: never[]) => void) => {
          callbacks.set(event, listener);
        }),
        onSpawnError: vi.fn((listener: (code: string | undefined) => void) => {
          spawnError = listener;
        }),
        onSpawn: vi.fn((listener: () => void) => {
          listener();
        }),
        kill: vi.fn(() => true),
      };
      const transport = createCodexProcessTransport(() => child);
      if (trigger === 'stdin') inputError?.();
      else if (trigger === 'child') callbacks.get('error')?.();
      else if (trigger === 'spawn') spawnError?.('ENOENT');
      else if (trigger === 'oversize') receive?.(Buffer.alloc(4_194_305));
      else if (trigger === 'invalid-json') receive?.(Buffer.from('bad\n'));
      else if (trigger === 'invalid-schema') receive?.(Buffer.from('{}\n'));
      else if (trigger === 'server-reply') receive?.(Buffer.from('{"id":1,"method":"approve"}\n'));
      else {
        const pending = transport.request('request', {});
        void pending.catch(() => {});
        if (trigger === 'request-timeout') await vi.advanceTimersByTimeAsync(30_000);
      }
      await vi.advanceTimersByTimeAsync(5000);
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      callbacks.get('close')?.();
    } finally {
      vi.useRealTimers();
    }
  },
);

it('ignores stdout while closing and after physical exit', async () => {
  const callbacks = new Map<string, (...args: never[]) => void>();
  let receive: ((chunk: Buffer) => void) | undefined;
  const child = {
    stdin: { write: vi.fn(() => true), on: vi.fn() },
    stdout: {
      on: vi.fn((event: string, listener: (chunk: Buffer) => void) => {
        void event;
        receive = listener;
      }),
    },
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      callbacks.set(event, listener);
    }),
    onSpawnError: vi.fn(),
    onSpawn: vi.fn((listener: () => void) => {
      listener();
    }),
    kill: vi.fn(() => true),
  };
  const transport = createCodexProcessTransport(() => child);
  const observed = vi.fn<(message: unknown) => void>();
  transport.onMessage(observed);
  const closing = transport.close();
  receive?.(Buffer.from('{"method":"notice"}\n'));
  callbacks.get('close')?.();
  await closing;
  receive?.(Buffer.from('{"method":"notice"}\n'));
  expect(observed).not.toHaveBeenCalled();
});

it('waits for spawn before writing and reports ENOENT without touching stdin', async () => {
  let spawnError: ((code: string | undefined) => void) | undefined;
  const callbacks = new Map<string, (...args: never[]) => void>();
  const child = {
    stdin: { write: vi.fn(() => true), on: vi.fn() },
    stdout: { on: vi.fn() },
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      callbacks.set(event, listener);
    }),
    onSpawn: vi.fn(),
    onSpawnError: vi.fn((listener: (code: string | undefined) => void) => {
      spawnError = listener;
    }),
    kill: vi.fn(() => true),
  };
  const transport = createCodexProcessTransport(() => child);
  const pending = transport.request('initialize', {});
  expect(child.stdin.write).not.toHaveBeenCalled();
  const rejected = expect(pending).rejects.toMatchObject({ category: 'cli_missing' });
  spawnError?.('ENOENT');
  await rejected;
  callbacks.get('close')?.();
});

it('flushes the initial request only after the child reports spawn', async () => {
  let ready: (() => void) | undefined;
  let receive: ((chunk: Buffer) => void) | undefined;
  const callbacks = new Map<string, (...args: never[]) => void>();
  const child = {
    stdin: { write: vi.fn(() => true), on: vi.fn() },
    stdout: {
      on: vi.fn((event: string, listener: (chunk: Buffer) => void) => {
        void event;
        receive = listener;
      }),
    },
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      callbacks.set(event, listener);
    }),
    onSpawnError: vi.fn(),
    onSpawn: vi.fn((listener: () => void) => {
      ready = listener;
    }),
    kill: vi.fn(() => true),
  };
  const transport = createCodexProcessTransport(() => child);
  const pending = transport.request('initialize', {});
  expect(child.stdin.write).not.toHaveBeenCalled();
  ready?.();
  expect(child.stdin.write).toHaveBeenCalledOnce();
  receive?.(Buffer.from('{"id":1,"result":{}}\n'));
  await expect(pending).resolves.toEqual({});
  const retirement = transport.close();
  callbacks.get('close')?.();
  await retirement;
});

it.each(['backpressure', 'throw'])('retires when queued startup writes fail with %s', async (failure) => {
  let ready: (() => void) | undefined;
  const callbacks = new Map<string, (...args: never[]) => void>();
  const child = {
    stdin: {
      write: vi.fn(() => {
        if (failure === 'throw') throw new Error('private pipe error');
        return false;
      }),
      on: vi.fn(),
    },
    stdout: { on: vi.fn() },
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      callbacks.set(event, listener);
    }),
    onSpawnError: vi.fn(),
    onSpawn: vi.fn((listener: () => void) => {
      ready = listener;
    }),
    kill: vi.fn(() => true),
  };
  const transport = createCodexProcessTransport(() => child);
  const pending = transport.request('initialize', {});
  const rejected = expect(pending).rejects.toThrow('disconnected');
  ready?.();
  await rejected;
  expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  callbacks.get('close')?.();
  await transport.close();
});

it('does not flush queued startup work after close begins', async () => {
  let ready: (() => void) | undefined;
  const callbacks = new Map<string, (...args: never[]) => void>();
  const child = {
    stdin: { write: vi.fn(() => true), on: vi.fn() },
    stdout: { on: vi.fn() },
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      callbacks.set(event, listener);
    }),
    onSpawnError: vi.fn(),
    onSpawn: vi.fn((listener: () => void) => {
      ready = listener;
    }),
    kill: vi.fn(() => true),
  };
  const transport = createCodexProcessTransport(() => child);
  const pending = transport.request('initialize', {});
  const rejected = expect(pending).rejects.toThrow('disconnected');
  const closing = transport.close();
  ready?.();
  expect(child.stdin.write).not.toHaveBeenCalled();
  callbacks.get('close')?.();
  await rejected;
  await closing;
});

it('bounds notifications queued before child spawn by count and bytes', async () => {
  const callbacks = new Map<string, (...args: never[]) => void>();
  const child = {
    stdin: { write: vi.fn(() => true), on: vi.fn() },
    stdout: { on: vi.fn() },
    on: vi.fn((event: string, listener: (...args: never[]) => void) => {
      callbacks.set(event, listener);
    }),
    onSpawnError: vi.fn(),
    onSpawn: vi.fn(),
    kill: vi.fn(() => true),
  };
  const transport = createCodexProcessTransport(() => child);
  for (let index = 0; index < 32; index++) transport.notify('queued');
  expect(() => {
    transport.notify('overflow');
  }).toThrow('queue full');
  const closing = transport.close();
  callbacks.get('close')?.();
  await closing;
  const other = createCodexProcessTransport(() => child);
  other.notify('large', { text: 'x'.repeat(2_097_152) });
  expect(() => {
    other.notify('too-large', { text: 'x'.repeat(2_097_152) });
  }).toThrow('queue full');
  const otherClosing = other.close();
  callbacks.get('close')?.();
  await otherClosing;
});

it('contains retirement timeout after startup flush fails', async () => {
  vi.useFakeTimers();
  try {
    let ready: (() => void) | undefined;
    const callbacks = new Map<string, (...args: never[]) => void>();
    const child = {
      stdin: { write: vi.fn(() => false), on: vi.fn() },
      stdout: { on: vi.fn() },
      on: vi.fn((event: string, listener: (...args: never[]) => void) => {
        callbacks.set(event, listener);
      }),
      onSpawnError: vi.fn(),
      onSpawn: vi.fn((listener: () => void) => {
        ready = listener;
      }),
      kill: vi.fn(() => true),
    };
    const transport = createCodexProcessTransport(() => child);
    const pending = transport.request('initialize', {});
    const rejected = expect(pending).rejects.toThrow('disconnected');
    ready?.();
    await rejected;
    await vi.advanceTimersByTimeAsync(5000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    callbacks.get('close')?.();
  } finally {
    vi.useRealTimers();
  }
});

import { spawn } from 'node:child_process';
import { CodexRpcMessageSchema } from '../../protocol/src/hosted_codex';
import { HostedProviderError } from '../../core/src/hosted_provider';
import type { CodexTransport } from './hosted_codex';

/** The process surface needed by the app-server transport. */
export interface CodexChild {
  stdin: { write(data: string): boolean; on(event: 'error', listener: () => void): unknown };
  stdout: { on(event: string, listener: (chunk: Buffer) => void): unknown };
  on(event: 'close' | 'error', listener: (...args: never[]) => void): unknown;
  onSpawn(listener: () => void): void;
  onSpawnError(listener: (code: string | undefined) => void): void;
  kill(signal: 'SIGTERM' | 'SIGKILL'): boolean;
}

const MAX_FRAME_BYTES = 4_194_304;
const NEWLINE_BYTE = 10;
const MAX_PENDING_REQUESTS = 32;
const REQUEST_TIMEOUT_MS = 30_000;
const KILL_TIMEOUT_MS = 2000;
const RETIRE_TIMEOUT_MS = 5000;

/** Creates a bounded JSON-line transport over one owned child process. */
export function createCodexProcessTransport(launch: () => CodexChild): CodexTransport {
  const child = launch();
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  const listeners: Array<(message: unknown) => void> = [];
  const closeListeners: Array<() => void> = [];
  let sequence = 0;
  let bytes = Buffer.alloc(0);
  let exited = false;
  let spawned = false;
  let queuedBytes = 0;
  const queuedFrames: string[] = [];
  let processError: Error | undefined;
  let closing: Promise<void> | undefined;
  let resolveClose: (() => void) | undefined;
  let rejectClose: ((error: Error) => void) | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let retireTimer: ReturnType<typeof setTimeout> | undefined;
  function stop(): void {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(processError ?? new Error('App server disconnected'));
    }
    pending.clear();
    queuedFrames.length = 0;
    queuedBytes = 0;
  }
  function close(): Promise<void> {
    if (exited) return Promise.resolve();
    if (closing !== undefined) return closing;
    closing = new Promise<void>((resolve, reject) => {
      resolveClose = resolve;
      rejectClose = reject;
    });
    stop();
    killTimer = setTimeout(() => {
      child.kill('SIGKILL');
    }, KILL_TIMEOUT_MS);
    retireTimer = setTimeout(() => {
      rejectClose?.(new Error('App server did not exit'));
    }, RETIRE_TIMEOUT_MS);
    child.kill('SIGTERM');
    return closing;
  }
  function write(value: unknown): void {
    const frame = `${JSON.stringify(value)}\n`;
    const size = Buffer.byteLength(frame);
    if (size > MAX_FRAME_BYTES) throw new Error('App server frame too large');
    if (!spawned) {
      if (queuedBytes + size > MAX_FRAME_BYTES || queuedFrames.length >= MAX_PENDING_REQUESTS) {
        throw new Error('App server input queue full');
      }
      queuedFrames.push(frame);
      queuedBytes += size;
      return;
    }
    if (!child.stdin.write(frame)) throw new Error('App server input backpressure');
  }
  // Conversation!Start keeps requests queued until the child exists.
  child.onSpawn(() => {
    if (closing !== undefined || exited) return;
    spawned = true;
    try {
      for (const frame of queuedFrames) {
        if (!child.stdin.write(frame)) throw new Error('App server input backpressure');
      }
      queuedFrames.length = 0;
      queuedBytes = 0;
    } catch {
      void close().catch(() => {});
    }
  });
  child.on('close', () => {
    exited = true;
    if (killTimer !== undefined) clearTimeout(killTimer);
    if (retireTimer !== undefined) clearTimeout(retireTimer);
    stop();
    resolveClose?.();
    for (const listener of closeListeners) {
      try {
        listener();
      } catch {
        /* Cleanup is independent of observers. */
      }
    }
  });
  child.stdin.on('error', () => {
    void close().catch(() => {});
  });
  child.onSpawnError((code) => {
    processError = new HostedProviderError(code === 'ENOENT' ? 'cli_missing' : 'unavailable');
    void close().catch(() => {});
  });
  child.on('error', () => {
    void close().catch(() => {});
  });
  child.stdout.on('data', (chunk) => {
    if (exited || closing !== undefined) return;
    bytes = Buffer.concat([bytes, chunk]);
    if (bytes.length > MAX_FRAME_BYTES) {
      void close().catch(() => {});
      return;
    }
    let newline = bytes.indexOf(NEWLINE_BYTE);
    while (newline !== -1) {
      const line = bytes.subarray(0, newline);
      bytes = bytes.subarray(newline + 1);
      let value: unknown;
      try {
        value = JSON.parse(line.toString('utf8'));
      } catch {
        void close().catch(() => {});
        return;
      }
      const parsed = CodexRpcMessageSchema.safeParse(value);
      if (!parsed.success) {
        void close().catch(() => {});
        return;
      }
      const message = parsed.data;
      if ('id' in message && 'method' in message) {
        try {
          write({ id: message.id, error: { code: -32_601, message: 'Unsupported request' } });
        } catch {
          void close().catch(() => {});
          return;
        }
      } else if ('id' in message) {
        const request = pending.get(message.id);
        if (request !== undefined) {
          pending.delete(message.id);
          clearTimeout(request.timer);
          if ('error' in message) request.reject(new Error('App server request rejected'));
          else request.resolve(message.result);
        }
      } else {
        for (const listener of listeners) {
          try {
            listener(message);
          } catch {
            /* One observer cannot stop dispatch. */
          }
        }
      }
      newline = bytes.indexOf(NEWLINE_BYTE);
    }
  });
  return {
    request(method, params): Promise<unknown> {
      if (exited || closing !== undefined || pending.size >= MAX_PENDING_REQUESTS) {
        return Promise.reject(new Error('App server unavailable'));
      }
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error('App server request timed out'));
          void close().catch(() => {});
        }, REQUEST_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer });
        try {
          write({ id, method, params });
        } catch {
          clearTimeout(timer);
          pending.delete(id);
          reject(new Error('App server write failed'));
          void close().catch(() => {});
        }
      });
    },
    notify(method, params): void {
      if (!exited && closing === undefined) write({ method, params });
    },
    onMessage(listener): void {
      listeners.push(listener);
    },
    onClose(listener): void {
      closeListeners.push(listener);
    },
    close,
  };
}

/** Starts the official app-server with dangerous feature families disabled. */
export function spawnCodexProcessTransport(cwd: string): CodexTransport {
  const disabled = [
    'apps',
    'plugins',
    'hooks',
    'codex_hooks',
    'plugin_hooks',
    'shell_tool',
    'multi_agent',
    'multi_agent_v2',
    'multi_agent_v2_dynamic_tools',
    'browser_use',
    'computer_use',
    'js_repl',
    'code_mode',
    'code_mode_host',
  ];
  const args = ['app-server', '--listen', 'stdio://', '-c', 'notify=[]'];
  for (const feature of disabled) args.push('-c', `features.${feature}=false`);
  return createCodexProcessTransport(() => {
    const child = spawn('codex', args, { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
    return {
      stdin: child.stdin,
      stdout: {
        on(event, listener): void {
          void event;
          child.stdout.on('data', listener);
        },
      },
      on(event, listener): void {
        if (event === 'close') {
          child.on('close', () => {
            listener();
          });
        } else {
          child.on('error', () => {
            listener();
          });
        }
      },
      onSpawn(listener): void {
        child.on('spawn', listener);
      },
      onSpawnError(listener): void {
        child.on('error', (error) => {
          listener('code' in error && typeof error.code === 'string' ? error.code : undefined);
        });
      },
      kill(signal): boolean {
        return child.kill(signal);
      },
    };
  });
}

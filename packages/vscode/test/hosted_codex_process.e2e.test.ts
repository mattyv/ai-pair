/* oxlint-disable unicorn/no-null -- Node child process status uses null while running. */
import { spawn, type ChildProcess } from 'node:child_process';
import { expect, it } from 'vitest';
import { createCodexProcessTransport } from '../src/hosted_codex_process';

async function reap(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    function onClose(): void {
      clearTimeout(timer);
      resolve();
    }
    timer = setTimeout(() => {
      child.off('close', onClose);
      reject(new Error('Test child did not exit'));
    }, 5000);
    child.once('close', onClose);
    child.kill('SIGKILL');
  });
}

it('confirms real child retirement before releasing the transport', async () => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
    let data = '';
    process.stdin.on('data', chunk => {
      data += chunk;
      if (data.includes('\\n')) {
        const message = JSON.parse(data.split('\\n')[0]);
        process.stdout.write(JSON.stringify({ id: message.id, result: { ready: true } }) + '\\n');
      }
    });
  `,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let physicallyClosed = false;
  let exit = '';
  child.on('close', (code, signal) => {
    physicallyClosed = true;
    exit = `${code}/${signal}`;
  });
  let diagnostic = '';
  child.stderr.on('data', (chunk: Buffer) => {
    diagnostic += chunk.toString();
  });
  const transport = createCodexProcessTransport(() => ({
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
      }
      if (event === 'error') {
        child.on('error', () => {
          listener();
        });
      }
    },
    onSpawnError(listener): void {
      child.on('error', (error) => {
        listener('code' in error && typeof error.code === 'string' ? error.code : undefined);
      });
    },
    onSpawn(listener): void {
      child.on('spawn', listener);
    },
    kill(signal): boolean {
      return child.kill(signal);
    },
  }));
  try {
    const reply = await transport.request('initialize', {}).catch(() => {
      throw new Error(`Child failed: ${exit} ${diagnostic}`);
    });
    expect(reply).toEqual({ ready: true });
    await transport.close();
    expect(physicallyClosed).toBe(true);
  } finally {
    await reap(child);
  }
});

it('reaps a real child that ignores polite termination', async () => {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
    process.on('SIGTERM', () => {});
    process.stdin.on('data', chunk => {
      const message = JSON.parse(chunk.toString());
      process.stdout.write(JSON.stringify({ id: message.id, result: {} }) + '\\n');
    });
  `,
    ],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  );
  let signal: NodeJS.Signals | null = null;
  child.on('close', (code, value) => {
    void code;
    signal = value;
  });
  const transport = createCodexProcessTransport(() => ({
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
      }
      if (event === 'error') {
        child.on('error', () => {
          listener();
        });
      }
    },
    onSpawnError(listener): void {
      child.on('error', (error) => {
        listener('code' in error && typeof error.code === 'string' ? error.code : undefined);
      });
    },
    onSpawn(listener): void {
      child.on('spawn', listener);
    },
    kill(value): boolean {
      return child.kill(value);
    },
  }));
  try {
    await transport.request('initialize', {});
    await transport.close();
    expect(signal).toBe('SIGKILL');
  } finally {
    await reap(child);
  }
}, 10_000);

it('retires a real child that floods stdout with an oversized record', async () => {
  const child = spawn(process.execPath, ['-e', "process.stdin.once('data', () => { process.stdout.write('x'.repeat(4_194_305)); });"], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let physicallyClosed = false;
  child.on('close', () => {
    physicallyClosed = true;
  });
  const transport = createCodexProcessTransport(() => ({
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
      } else if (event === 'error') {
        child.on('error', () => {
          listener();
        });
      }
    },
    onSpawnError(listener): void {
      child.on('error', (error) => {
        listener('code' in error && typeof error.code === 'string' ? error.code : undefined);
      });
    },
    onSpawn(listener): void {
      child.on('spawn', listener);
    },
    kill(signal): boolean {
      return child.kill(signal);
    },
  }));
  try {
    await expect(transport.request('start', {})).rejects.toThrow('disconnected');
    await transport.close();
    expect(physicallyClosed).toBe(true);
  } finally {
    await reap(child);
  }
}, 10_000);

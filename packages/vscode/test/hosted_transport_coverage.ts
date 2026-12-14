// Exercises the real transport against disposable child processes, outside VS Code.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import type { CodexTransport } from '../src/hosted_codex';
import { createCodexProcessTransport, type CodexChild } from '../src/hosted_codex_process';

/** Adapts a real Node child to the transport's process boundary. */
function launch(script: string): CodexChild {
  const child = spawn(process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'ignore'] });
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
}

const IDLE = `process.stdin.resume();`;
const transports = new Set<CodexTransport>();

/** Records each real child so failure paths still retire it. */
function open(script: string): CodexTransport {
  const transport = createCodexProcessTransport(() => launch(script));
  transports.add(transport);
  return transport;
}

/** Waits for a child notification without leaving an unbounded test wait. */
async function bounded(promise: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((resolve, reject) => {
        void resolve;
        timer = setTimeout(() => {
          reject(new Error('Child notification timed out'));
        }, 5000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Checks bounds and asynchronous observer failure through real child processes. */
export async function hostedTransportCoverage(): Promise<void> {
  try {
    {
      const transport = open(IDLE);
      const requests = Array.from({ length: 32 }, () => transport.request('pending', {}));
      const failures = Promise.all(requests.map(async (request) => assert.rejects(request)));
      await assert.rejects(transport.request('overflow', {}), /unavailable/);
      const first = transport.close();
      const second = transport.close();
      await Promise.all([first, second, failures]);
    }
    {
      const transport = open(IDLE);
      await assert.rejects(transport.request('too-large', { text: 'x'.repeat(4_194_305) }), /write failed/);
      await transport.close();
    }
    {
      const transport = open(IDLE);
      for (let index = 0; index < 32; index++) transport.notify('queued', {});
      assert.throws(() => {
        transport.notify('overflow', {});
      }, /queue full/);
      await transport.close();
    }
    {
      const transport = open(IDLE);
      const queued = transport.request('startup', {});
      const failed = assert.rejects(queued);
      await transport.close();
      await failed;
      await assert.rejects(transport.request('after-close', {}), /unavailable/);
    }
    {
      const transport = open(IDLE);
      // A large write exceeds the real stream's high-water mark.
      await assert.rejects(transport.request('backpressure', { text: 'x'.repeat(3_145_728) }));
      await transport.close();
    }
    {
      const transport = open(`
      process.stdout.write('not-json\\n'); process.stdin.resume();
    `);
      await assert.rejects(transport.request('pending', {}));
      await transport.close();
    }
    {
      const transport = open(`
      process.stdout.write('x'.repeat(4194305)); process.stdin.resume();
    `);
      await assert.rejects(transport.request('pending', {}));
      await transport.close();
    }
    {
      const transport = open(`
      process.stdout.write(JSON.stringify({method:'notice',params:{}})+'\\n');
      process.stdin.on('data', chunk => {
        const request = JSON.parse(chunk.toString().split('\\n')[0]);
        process.stdout.write(JSON.stringify({id:request.id,result:{ok:true}})+'\\n');
      });
    `);
      const observed = Promise.withResolvers<void>();
      transport.onMessage(() => {
        throw new Error('observer');
      });
      transport.onMessage(() => {
        observed.resolve();
      });
      transport.onClose(() => {
        throw new Error('observer');
      });
      const closed = Promise.withResolvers<void>();
      transport.onClose(() => {
        closed.resolve();
      });
      await transport.request('hello', {});
      await bounded(observed.promise);
      await transport.close();
      await bounded(closed.promise);
    }
    {
      const transport = open(`
      let buffer = '';
      process.stdout.write(JSON.stringify({id:99,method:'approval',params:{}})+'\\n');
      process.stdin.on('data', chunk => {
        buffer += chunk;
        while (buffer.includes('\\n')) {
          const end = buffer.indexOf('\\n');
          const message = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          if (message.id === 99 && message.error?.code === -32601)
            process.stdout.write(JSON.stringify({method:'refused'})+'\\n');
          if (message.method === 'ping')
            process.stdout.write(JSON.stringify({id:message.id,result:{}})+'\\n');
        }
      });
    `);
      const refusal = Promise.withResolvers<void>();
      transport.onMessage((message) => {
        if (message !== null && typeof message === 'object' && 'method' in message && message.method === 'refused') refusal.resolve();
      });
      await transport.request('ping', {});
      await bounded(refusal.promise);
      await transport.close();
    }
    {
      const transport = open(IDLE);
      transport.notify('large', { text: 'x'.repeat(3_145_728) });
      assert.throws(() => {
        transport.notify('overflow', { text: 'x'.repeat(3_145_728) });
      }, /queue full/);
      await transport.close();
    }
    {
      const transport = open(`process.stdout.write('{}\\n'); process.stdin.resume();`);
      await assert.rejects(transport.request('pending', {}));
      await transport.close();
    }
    {
      const transport = open(`
        process.stdin.on('data', chunk => {
          const request = JSON.parse(chunk.toString().split('\\n')[0]);
          process.stdout.write(JSON.stringify({id:request.id,error:{code:1,message:'redacted'}})+'\\n');
        });
      `);
      await assert.rejects(transport.request('fail', {}), /request rejected/);
      await transport.close();
    }
    {
      const transport = open(`
        process.on('SIGTERM', () => {});
        process.stdout.write(JSON.stringify({method:'ready'})+'\\n');
        process.stdin.resume();
      `);
      const ready = Promise.withResolvers<void>();
      transport.onMessage(() => {
        ready.resolve();
      });
      await bounded(ready.promise);
      await transport.close();
    }
    {
      const child = spawn('/definitely-missing-ai-pair-codex', [], { stdio: ['pipe', 'pipe', 'ignore'] });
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
      }));
      transports.add(transport);
      await assert.rejects(transport.request('initialize', {}), { category: 'cli_missing' });
      await transport.close();
    }
    {
      const ready = Promise.withResolvers<void>();
      const transport = open(`process.stdout.write(JSON.stringify({method:'ready'})+'\\n'); process.stdin.resume();`);
      transport.onMessage(() => {
        ready.resolve();
      });
      await bounded(ready.promise);
      await assert.rejects(transport.request('large-after-spawn', { text: 'x'.repeat(3_145_728) }));
      await transport.close();
    }
    {
      const transport = open(IDLE);
      await assert.rejects(transport.request('never-replied', {}), /timed out/);
      await transport.close();
    }
    {
      const child = spawn(process.execPath, ['-e', IDLE], { stdio: ['pipe', 'pipe', 'ignore'] });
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
        // Withhold termination in this test to simulate an unreapable child.
        kill(): boolean {
          return false;
        },
      }));
      transports.add(transport);
      const exited = Promise.withResolvers<void>();
      transport.onClose(() => {
        exited.resolve();
      });
      try {
        await assert.rejects(transport.close(), /did not exit/);
      } finally {
        child.kill('SIGKILL');
        await bounded(exited.promise);
      }
    }
    {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-pair-no-exec-'));
      const executable = path.join(directory, 'codex');
      fs.writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o600 });
      const child = spawn(executable, [], { stdio: ['pipe', 'pipe', 'ignore'] });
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
      }));
      transports.add(transport);
      try {
        await assert.rejects(transport.request('initialize', {}), { category: 'unavailable' });
        await transport.close();
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }
    {
      const child = spawn(
        process.execPath,
        [
          '-e',
          `
        process.stdout.write(JSON.stringify({id:99,method:'approval'})+'\\n');
        process.stdin.resume();
      `,
        ],
        { stdio: ['pipe', 'pipe', 'ignore'] },
      );
      const transport = createCodexProcessTransport(() => ({
        // Inject a write fault while retaining the real child and stream.
        stdin: {
          on(event, listener): void {
            child.stdin.on(event, listener);
          },
          write(data): boolean {
            if (data.includes('"error"')) throw new Error('Injected write failure');
            return child.stdin.write(data);
          },
        },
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
      }));
      transports.add(transport);
      const exited = Promise.withResolvers<void>();
      transport.onClose(() => {
        exited.resolve();
      });
      await bounded(exited.promise);
      await transport.close();
    }
    {
      const transport = open(`
        process.on('SIGTERM', () => {
          process.stdout.write(JSON.stringify({method:'late'})+'\\n');
        });
        process.stdout.write(JSON.stringify({method:'ready'})+'\\n');
        process.stdin.resume();
      `);
      const ready = Promise.withResolvers<void>();
      const late = [];
      transport.onMessage((message) => {
        if (message !== null && typeof message === 'object' && 'method' in message) {
          if (message.method === 'ready') ready.resolve();
          if (message.method === 'late') late.push(message);
        }
      });
      await bounded(ready.promise);
      await transport.close();
      assert.equal(late.length, 0, 'output after retirement begins must be ignored');
    }
    console.log('real-child transport boundary cases passed');
  } finally {
    const results = await Promise.allSettled([...transports].map((transport) => transport.close()));
    assert.ok(
      results.every((result) => result.status === 'fulfilled'),
      'all test children must retire',
    );
  }
}

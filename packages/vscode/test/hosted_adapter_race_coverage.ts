// Real app-server child cases for synchronous notification and reply ordering.
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { HostedProviderError, type HostedEvent } from '../../core/src/hosted_provider';
import { createCodexProvider, type CodexTransport } from '../src/hosted_codex';
import { createCodexProcessTransport, type CodexChild } from '../src/hosted_codex_process';

const CHILD = String.raw`
const readline = require('node:readline');
const mode = process.argv[1];
const out = message => process.stdout.write(JSON.stringify(message) + '\n');
const thread = {thread:{id:'thread'},approvalPolicy:'never',approvalsReviewer:'user',sandbox:{type:'readOnly'}};
readline.createInterface({input:process.stdin}).on('line', line => {
  const message = JSON.parse(line);
  const reply = result => out({id:message.id,result});
  if (message.method === 'initialize') return reply({userAgent:'ai-pair/0.174.0'});
  if (message.method === 'account/read') return reply({account:{},requiresOpenaiAuth:true});
  if (message.method === 'config/read') return reply({config:{}});
  if (message.method === 'thread/start') {
    if (mode === 'startup-race') return process.stdout.write(JSON.stringify({id:message.id,result:thread})+'\n'+JSON.stringify({method:'mcpServer/startupStatus/updated',params:{}})+'\n');
    return reply(thread);
  }
  if (message.method === 'mcpServerStatus/list') {
    if (mode === 'status-race') return process.stdout.write(JSON.stringify({id:message.id,result:{data:[]}})+'\n'+JSON.stringify({method:'mcpServer/startupStatus/updated',params:{}})+'\n');
    return reply({data:[]});
  }
  if (message.method === 'turn/interrupt') {
    reply({});
    return out({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'interrupted'}}});
  }
  if (message.method !== 'turn/start') return;
  if (mode === 'turn-race' || mode === 'early-text') {
    const next = mode === 'turn-race' ? {method:'mcpServer/startupStatus/updated',params:{}} : {method:'item/agentMessage/delta',params:{threadId:'thread',turnId:'turn',itemId:'item',delta:'early'}};
    return process.stdout.write(JSON.stringify({id:message.id,result:{turn:{id:'turn'}}})+'\n'+JSON.stringify(next)+'\n');
  }
  reply({turn:{id:'turn'}});
  if (mode === 'ack-only') return;
  setImmediate(() => {
    const params = {threadId:'thread',turnId:'turn',itemId:'item'};
    const delta = mode === 'empty' ? '' : 'x'.repeat(16383)+String.fromCodePoint(0x1f600);
    out({method:'item/agentMessage/delta',params:{...params,delta}});
    out({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}});
  });
});
`;

/** Launches the controlled child through the actual process transport. */
function launch(mode: string): CodexChild {
  const child = spawn(process.execPath, ['-e', CHILD, mode], { stdio: ['pipe', 'pipe', 'ignore'] });
  let coalesce = false;
  let buffered = Buffer.alloc(0);
  return {
    stdin: {
      on(event, listener): void {
        child.stdin.on(event, listener);
      },
      write(data): boolean {
        if (
          (mode === 'startup-race' && data.includes('"method":"thread/start"')) ||
          (mode === 'status-race' && data.includes('"method":"mcpServerStatus/list"')) ||
          ((mode === 'turn-race' || mode === 'early-text') && data.includes('"method":"turn/start"'))
        ) {
          coalesce = true;
        }
        return child.stdin.write(data);
      },
    },
    stdout: {
      on(event, listener): void {
        void event;
        child.stdout.on('data', (chunk: Buffer) => {
          if (!coalesce) {
            listener(chunk);
            return;
          }
          buffered = Buffer.concat([buffered, chunk]);
          if (
            buffered.includes(
              mode === 'early-text' ? '"method":"item/agentMessage/delta"' : '"method":"mcpServer/startupStatus/updated"',
            ) &&
            buffered.at(-1) === 10
          ) {
            coalesce = false;
            const batch = buffered;
            buffered = Buffer.alloc(0);
            listener(batch);
          }
        });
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

/** Waits for a terminal event without allowing a fixture to hang. */
async function bounded(promise: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((resolve, reject) => {
        void resolve;
        timer = setTimeout(() => {
          reject(new Error('Adapter event timed out'));
        }, 5000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Exercises reply-plus-notification races and bounded Unicode snapshots. */
export async function hostedAdapterRaceCoverage(): Promise<void> {
  for (const mode of ['startup-race', 'status-race', 'empty', 'surrogate', 'ack-only', 'turn-race', 'early-text']) {
    const events: HostedEvent[] = [];
    const ended = Promise.withResolvers<void>();
    const provider = createCodexProvider({ cwd: process.cwd(), createTransport: () => createCodexProcessTransport(() => launch(mode)) });
    try {
      if (mode === 'startup-race') {
        await assert.rejects(
          provider.open({ instructions: 'test guide', onEvent: () => {} }),
          (error: unknown) => error instanceof HostedProviderError && error.category === 'unavailable',
        );
        continue;
      }
      const session = await provider.open({
        instructions: 'test guide',
        onEvent: (event) => {
          events.push(event);
          if (event.type === 'turnEnded') ended.resolve();
        },
      });
      if (mode === 'status-race') {
        await assert.rejects(
          session.send('hello'),
          (error: unknown) => error instanceof HostedProviderError && error.category === 'safety_check_failed',
        );
        continue;
      }
      if (mode === 'turn-race') {
        await assert.rejects(
          session.send('hello'),
          (error: unknown) => error instanceof Error && error.name === 'HostedDeliveryUnknownError',
        );
        continue;
      }
      await session.send('hello');
      if (mode === 'early-text') {
        assert.ok(events.some((event) => event.type === 'text' && event.text === 'early'));
        await session.interrupt('turn');
        await bounded(ended.promise);
        continue;
      }
      if (mode === 'ack-only') {
        await session.interrupt('turn');
        await bounded(ended.promise);
        assert.ok(events.some((event) => event.type === 'turnEnded' && event.status === 'interrupted'));
        assert.equal(
          events.some((event) => event.type === 'text'),
          false,
        );
        continue;
      }
      await bounded(ended.promise);
      const text = events.find((event) => event.type === 'text');
      assert.ok(text?.type === 'text');
      assert.equal(text.text, mode === 'empty' ? '' : 'x'.repeat(16_383));
      if (mode === 'surrogate') assert.ok(events.some((event) => event.type === 'notice'));
    } finally {
      await provider.retire();
    }
  }
  {
    const actual = createCodexProcessTransport(() => launch('ack-only'));
    const closed = Promise.withResolvers<void>();
    let listener: (() => void) | undefined;
    actual.onClose(() => {
      closed.resolve();
    });
    const delayed: CodexTransport = {
      request: (method, params) => actual.request(method, params),
      notify: (method, params) => {
        actual.notify(method, params);
      },
      onMessage: (callback) => {
        actual.onMessage(callback);
      },
      onClose: (callback) => {
        listener = callback;
      },
      close: () => actual.close(),
    };
    let calls = 0;
    const provider = createCodexProvider({
      cwd: process.cwd(),
      createTransport: () => (calls++ === 0 ? delayed : createCodexProcessTransport(() => launch('ack-only'))),
    });
    try {
      await provider.open({ instructions: 'test guide', onEvent: () => {} });
      await provider.retire();
      await bounded(closed.promise);
      const successor = await provider.open({ instructions: 'test guide', onEvent: () => {} });
      listener?.();
      await successor.send('successor remains usable');
      await successor.interrupt('turn');
    } finally {
      listener?.();
      await provider.retire();
    }
  }
  {
    const provider = createCodexProvider({
      cwd: process.cwd(),
      createTransport: () => createCodexProcessTransport(() => launch('ack-only')),
    });
    try {
      const predecessor = await provider.open({ instructions: 'test guide', onEvent: () => {} });
      await provider.retire();
      const successor = await provider.open({ instructions: 'test guide', onEvent: () => {} });
      await predecessor.close();
      await successor.send('successor after stale close');
      await successor.interrupt('turn');
    } finally {
      await provider.retire();
    }
  }
  {
    const old = createCodexProcessTransport(() => launch('ack-only'));
    const ready = Promise.withResolvers<void>();
    let rejectOld: ((error: Error) => void) | undefined;
    const gated: CodexTransport = {
      request(method, params) {
        const response = old.request(method, params);
        if (method !== 'initialize') return response;
        return response.then(
          () =>
            new Promise<unknown>((resolve, reject) => {
              void resolve;
              rejectOld = reject;
              ready.resolve();
            }),
        );
      },
      notify: (method, params) => {
        old.notify(method, params);
      },
      onMessage: (callback) => {
        old.onMessage(callback);
      },
      onClose: (callback) => {
        old.onClose(callback);
      },
      close: () => old.close(),
    };
    let calls = 0;
    const provider = createCodexProvider({
      cwd: process.cwd(),
      createTransport: () => (calls++ === 0 ? gated : createCodexProcessTransport(() => launch('ack-only'))),
    });
    const opening = provider.open({ instructions: 'test guide', onEvent: () => {} });
    const failed = assert.rejects(opening, (error: unknown) => error instanceof HostedProviderError && error.category === 'unavailable');
    try {
      await bounded(ready.promise);
      await provider.retire();
      const successor = await provider.open({ instructions: 'test guide', onEvent: () => {} });
      rejectOld?.(new Error('delayed predecessor failure'));
      await failed;
      assert.equal(successor.ref, 'thread');
      await successor.send('still usable');
      await successor.interrupt('turn');
    } finally {
      rejectOld?.(new Error('cleanup'));
      await provider.retire();
    }
  }
}

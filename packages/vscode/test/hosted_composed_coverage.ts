// Composes the real conversation, Codex adapter, and process transport with
// a controlled child; the VS Code extension-host tests cover the UI separately.
import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Conversation } from '../../core/src/conversation';
import { Controller } from '../../core/src/controller';
import type { EditorPort, PanelEvent } from '../../core/src/ports';
import { HostedProviderError, type HostedEvent, type HostedProvider, type HostedSession } from '../../core/src/hosted_provider';
import { createCodexProvider } from '../src/hosted_codex';
import { createCodexProcessTransport } from '../src/hosted_codex_process';
import { hostedTransportCoverage } from './hosted_transport_coverage';
import { hostedAdapterRaceCoverage } from './hosted_adapter_race_coverage';

const CHILD = String.raw`
const readline = require('node:readline');
const mode = process.argv[1];
const out = value => process.stdout.write(JSON.stringify(value) + '\n');
let statusCount = 0;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (!m.method) return;
  const reply = result => out({ id: m.id, result });
  if (mode === 'rpc-error' && m.method === 'account/read') return out({id:m.id,error:{code:-32000,message:'failure'}});
  if (m.method === 'initialize') return reply({ userAgent: mode === 'version' ? 'bad' : 'ai-pair/0.174.0' });
  if (m.method === 'account/read') return reply(mode === 'signin' ? {account:null, requiresOpenaiAuth:true} : mode === 'account' ? {requiresOpenaiAuth:true} : {account:{}, requiresOpenaiAuth:true});
  if (m.method === 'config/read') return reply(mode === 'empty-servers' ? {config:{}} : mode === 'config' ? {} : {config:{mcp_servers: mode === 'name' ? {'invalid.name':{}} : mode === 'configured' ? {tool:{command:'configured'}} : {}}});
  if (m.method === 'thread/start' || m.method === 'thread/resume') return reply({ thread:{ id:mode === 'wrong-ref' ? 'wrong' : 'thread' }, approvalPolicy:mode === 'policy' ? 'always' : 'never', approvalsReviewer:'user', sandbox:{type:'readOnly'} });
  if (m.method === 'mcpServerStatus/list') {
    if (mode === 'unsafe') return reply({data:[{name:'tool',runtimeStatus:'connected'}]});
    if (mode === 'endless') return reply({data:[],nextCursor:String(++statusCount)});
    if (mode === 'pagination') { statusCount++; return reply({data:[],nextCursor:'same'}); }
    return reply({data:[]});
  }
  if (m.method === 'turn/interrupt') { reply({}); out({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'interrupted'}}}); return; }
  if (m.method !== 'turn/start') return;
  if (mode === 'lost') return process.exit(0);
  if (mode === 'bad-turn') return reply({});
  if (mode === 'early-flood') { for (let i=0; i<260; i++) out({method:'item/agentMessage/delta',params:{threadId:'thread',turnId:'turn',itemId:'item',delta:'x'}}); }
  reply({turn:{id:'turn'}});
  setImmediate(() => {
    const params = {threadId:'thread',turnId:'turn',itemId:'item'};
    if (mode === 'malformed-delta') return out({method:'item/agentMessage/delta',params:{...params,delta:5}});
    if (mode === 'malformed-end') return out({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'bad'}}});
    if (mode === 'malformed-item') return out({method:'item/completed',params:{item:{type:'agentMessage'}}});
    if (mode === 'startup-change') return out({method:'mcpServer/startupStatus/updated',params:{}});
    if (mode === 'malformed-json') return process.stdout.write('not-json\n');
    if (mode === 'schema') return out({unexpected:true});
    if (mode === 'large-frame') return process.stdout.write('x'.repeat(4194305));
    if (mode === 'hold') return;
    if (mode === 'item-flood') { for (let i=0; i<260; i++) out({method:'item/agentMessage/delta',params:{...params,itemId:String(i),delta:'x'}}); return; }
    if (mode === 'completed-items') { for (let i=0; i<260; i++) out({method:'item/completed',params:{threadId:'thread',turnId:'turn',item:{type:'agentMessage',id:String(i),text:'x'}}}); return; }
    if (mode === 'completed-text') { for (let i=0; i<70; i++) out({method:'item/completed',params:{threadId:'thread',turnId:'turn',item:{type:'agentMessage',id:String(i),text:'x'.repeat(16384)}}}); return; }
    if (mode === 'text-flood') { for (let i=0; i<70; i++) out({method:'item/agentMessage/delta',params:{...params,delta:'x'.repeat(16384)}}); return; }
    out({method:'item/agentMessage/delta',params:{...params,delta:mode === 'truncate' ? 'x'.repeat(20000) : 'hello'}});
    out({method:'item/completed',params:{threadId:'thread',turnId:'turn',item:{type:'agentMessage',id:'item',text:mode === 'truncate' ? 'x'.repeat(20000) : 'hello final'}}});
    out({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}});
  });
});
`;

/** Launches one controlled process through the actual transport. */
function transport(mode: string): ReturnType<typeof createCodexProcessTransport> {
  return createCodexProcessTransport(() => {
    const child = spawn(process.execPath, ['-e', CHILD, mode], { stdio: ['pipe', 'pipe', 'ignore'] });
    return {
      stdin: child.stdin,
      stdout: { on: (event, listener) => child.stdout.on(event, listener) },
      on: (event, listener) =>
        child.on(event, () => {
          listener();
        }),
      onSpawn: (listener) => {
        child.on('spawn', listener);
      },
      onSpawnError: (listener) => {
        child.on('error', (error) => {
          listener('code' in error && typeof error.code === 'string' ? error.code : undefined);
        });
      },
      kill: (signal) => child.kill(signal),
    };
  });
}

/** Waits for a visible event while retaining a bounded test deadline. */
async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
  }
  throw new Error('Timed out waiting for provider event');
}

/** Runs one real-child scenario and confirms the child retires. */
async function scenario(mode: string, expected?: string, ref?: string): Promise<void> {
  const events: HostedEvent[] = [];
  const provider = createCodexProvider({ cwd: process.cwd(), createTransport: () => transport(mode) });
  const conversation = new Conversation(
    provider,
    (event) => {
      events.push(event);
    },
    ref,
  );
  try {
    if (expected !== undefined) {
      await assert.rejects(
        conversation.send('hello'),
        (error: unknown) => {
          if (expected === 'unknown') return error instanceof Error && error.name === 'HostedDeliveryUnknownError';
          return error instanceof HostedProviderError && error.category === expected;
        },
        mode,
      );
      return;
    }
    const invalid = new Set([
      'malformed-delta',
      'malformed-end',
      'malformed-item',
      'startup-change',
      'malformed-json',
      'schema',
      'large-frame',
      'early-flood',
      'item-flood',
      'text-flood',
      'completed-items',
      'completed-text',
    ]);
    try {
      await conversation.send('hello');
    } catch (error: unknown) {
      if (!invalid.has(mode) || !(error instanceof Error) || error.name !== 'HostedDeliveryUnknownError') throw error;
      await until(() => events.some((event) => event.type === 'closed'));
      return;
    }
    if (mode === 'hold') {
      await conversation.send('queued');
      await conversation.stop();
      await until(() => events.some((event) => event.type === 'turnEnded'));
      assert.ok(events.some((event) => event.type === 'notice'));
    } else if (invalid.has(mode)) {
      await until(() => events.some((event) => event.type === 'closed'));
    } else {
      await until(() => events.some((event) => event.type === 'turnEnded'));
      assert.ok(events.some((event) => event.type === 'text'));
    }
  } finally {
    await conversation.close();
  }
}

/** Drives controller and conversation through a controlled provider boundary. */
async function portScenarios(): Promise<void> {
  const capabilities: HostedProvider['capabilities'] = {
    resume: true,
    interrupt: true,
    streamedText: true,
    steering: 'none',
    nativeApprovals: 'unsupported',
    nativeWriteApprovals: 'unsupported',
    sandbox: 'read-only',
  };
  const panel: PanelEvent[] = [];
  // Only cursor rendering and path resolution are used by this hosted scenario.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const editor = {
    resolvePath(file: string) {
      return file;
    },
    programmerCursor() {
      return undefined;
    },
    renderCursor() {},
    renderPoint() {},
    cleanupIdleTerminals() {},
  } as unknown as EditorPort;
  const controller = new Controller(editor, {
    post(event) {
      panel.push(event);
    },
  });
  let emit!: (event: HostedEvent) => void;
  let resolveOpen!: (session: HostedSession) => void;
  let closeCount = 0;
  let sessionSends = 0;
  const session: HostedSession = {
    ref: 'thread',
    send() {
      sessionSends++;
      return Promise.resolve('turn');
    },
    interrupt() {
      return Promise.resolve();
    },
    close() {
      closeCount++;
      return Promise.resolve();
    },
  };
  const provider: HostedProvider = {
    capabilities,
    open(options) {
      emit = options.onEvent;
      return new Promise((resolve) => {
        resolveOpen = resolve;
      });
    },
    retire() {
      return Promise.resolve();
    },
  };
  const events: HostedEvent[] = [];
  const conversation = new Conversation(provider, (event) => {
    events.push(event);
  });
  controller.startHosted(conversation, '/project', 'test');
  controller.userMessage('hello');
  assert.ok(panel.some((event) => event.type === 'programmer' && event.text === 'hello'));
  emit({ type: 'closed' });
  resolveOpen(session);
  await until(() => closeCount === 1);
  emit({ type: 'notice', message: 'stale' });
  assert.equal(
    events.some((event) => event.type === 'notice'),
    false,
  );
  await controller.endHosted();
  assert.ok(panel.some((event) => event.type === 'session' && !event.active));

  const openingPanel: PanelEvent[] = [];
  const openingController = new Controller(editor, {
    post(event) {
      openingPanel.push(event);
    },
  });
  const opening = new Conversation(provider, (event) => {
    if (event.type === 'notice') openingPanel.push({ type: 'say', text: event.message });
  });
  openingController.startHosted(opening, '/project', 'test');
  openingController.userMessage('before open');
  await openingController.stopHosted();
  assert.ok(openingPanel.some((event) => event.type === 'say' && event.text.includes('discarded')));
  resolveOpen(session);
  await until(() => opening.ref === 'thread');
  assert.equal(sessionSends, 0);
  const ending = openingController.endHosted();
  const endingAgain = openingController.endHosted();
  await Promise.all([ending, endingAgain]);
  assert.ok(openingPanel.some((event) => event.type === 'session' && !event.active));

  const closingPanel: PanelEvent[] = [];
  const closingController = new Controller(editor, {
    post(event) {
      closingPanel.push(event);
    },
  });
  const closingConversation = new Conversation(provider, () => {});
  closingController.startHosted(closingConversation, '/project', 'test');
  closingController.userMessage('close while opening');
  const closing = closingController.endHosted();
  resolveOpen(session);
  await closing;
  assert.equal(sessionSends, 0);
  assert.ok(closingPanel.some((event) => event.type === 'session' && !event.active));

  const openedPanel: PanelEvent[] = [];
  const openedController = new Controller(editor, {
    post(event) {
      openedPanel.push(event);
    },
  });
  let openedSends = 0;
  const openedProvider: HostedProvider = {
    capabilities,
    open() {
      return Promise.resolve({
        ...session,
        send() {
          openedSends++;
          return Promise.resolve('turn');
        },
      });
    },
    retire() {
      return Promise.resolve();
    },
  };
  const openedConversation = new Conversation(openedProvider, (event) => {
    if (event.type === 'opened') void openedController.stopHosted();
  });
  openedController.startHosted(openedConversation, '/project', 'test');
  openedController.userMessage('stop when ready');
  await until(() => openedPanel.some((event) => event.type === 'interrupt'));
  await openedController.endHosted();
  assert.equal(openedSends, 0);

  const rejectedPanel: PanelEvent[] = [];
  const rejectedController = new Controller(editor, {
    post(event) {
      rejectedPanel.push(event);
    },
  });
  let rejectOpen!: (error: Error) => void;
  const rejectedProvider: HostedProvider = {
    capabilities,
    open() {
      return new Promise((resolve, reject) => {
        void resolve;
        rejectOpen = reject;
      });
    },
    retire() {
      return Promise.resolve();
    },
  };
  rejectedController.startHosted(new Conversation(rejectedProvider, () => {}), '/project', 'test');
  rejectedController.userMessage('opening');
  const rejectedEnd = rejectedController.endHosted();
  rejectOpen(new Error('startup failed'));
  await rejectedEnd;
  assert.ok(rejectedPanel.some((event) => event.type === 'session' && !event.active));

  const mismatchPanel: PanelEvent[] = [];
  const mismatchController = new Controller(editor, {
    post(event) {
      mismatchPanel.push(event);
    },
  });
  const mismatchProvider: HostedProvider = {
    capabilities,
    open() {
      return Promise.resolve(session);
    },
    retire() {
      return Promise.resolve();
    },
  };
  const mismatch = new Conversation(mismatchProvider, () => {}, 'saved');
  mismatchController.startHosted(mismatch, '/project', 'test');
  mismatchController.userMessage('resume');
  await until(() => mismatchPanel.some((event) => event.type === 'say'));
  assert.equal(closeCount, 2);
  assert.ok(mismatchPanel.some((event) => event.type === 'say' && event.text.includes('could not')));
  await mismatchController.endHosted();

  const floodPanel: PanelEvent[] = [];
  const floodController = new Controller(editor, {
    post(event) {
      floodPanel.push(event);
    },
  });
  let finishSend!: (turn: string) => void;
  const floodProvider: HostedProvider = {
    capabilities,
    open(options) {
      emit = options.onEvent;
      return Promise.resolve({
        ...session,
        send() {
          return new Promise((resolve) => {
            finishSend = resolve;
          });
        },
      });
    },
    retire() {
      return Promise.resolve();
    },
  };
  const floodConversation = new Conversation(floodProvider, (event) => {
    if (event.type === 'notice') floodPanel.push({ type: 'say', text: event.message });
  });
  floodController.startHosted(floodConversation, '/project', 'test');
  floodController.userMessage('flood');
  await until(() => finishSend !== undefined);
  for (let index = 0; index < 257; index++) emit({ type: 'text', turnKey: 'turn', itemKey: 'item', text: 'x' });
  assert.ok(floodPanel.some((event) => event.type === 'say' && event.text.includes('outcome is unknown')));
  finishSend('turn');
  floodController.userMessage('after flood');
  await until(() => floodPanel.some((event) => event.type === 'say' && event.text.includes('could not')));
  await floodController.endHosted();

  const queuePanel: PanelEvent[] = [];
  const queueController = new Controller(editor, {
    post(event) {
      queuePanel.push(event);
    },
  });
  let sends = 0;
  let finishQueued!: (turn: string) => void;
  const queueProvider: HostedProvider = {
    capabilities,
    open(options) {
      emit = options.onEvent;
      return Promise.resolve({
        ...session,
        send() {
          sends++;
          return sends === 1
            ? new Promise((resolve) => {
                finishQueued = resolve;
              })
            : Promise.reject(new Error('send failed'));
        },
      });
    },
    retire() {
      return Promise.resolve();
    },
  };
  const queueConversation = new Conversation(queueProvider, (event) => {
    if (event.type === 'notice') queuePanel.push({ type: 'say', text: event.message });
  });
  queueController.startHosted(queueConversation, '/project', 'test');
  queueController.userMessage('first');
  await until(() => finishQueued !== undefined);
  queueController.userMessage('second');
  emit({ type: 'turnEnded', turnKey: 'turn', status: 'completed' });
  finishQueued('turn');
  await until(() => queuePanel.some((event) => event.type === 'say' && event.text.includes('queued reply')));
  assert.equal(sends, 2);
  await queueController.endHosted();

  const stopPanel: PanelEvent[] = [];
  const stopController = new Controller(editor, {
    post(event) {
      stopPanel.push(event);
    },
  });
  let resolveStop!: (turn: string) => void;
  let interrupts = 0;
  let retirements = 0;
  const stopProvider: HostedProvider = {
    capabilities,
    open(options) {
      emit = options.onEvent;
      return Promise.resolve({
        ...session,
        send() {
          return new Promise((resolve) => {
            resolveStop = resolve;
          });
        },
        interrupt() {
          interrupts++;
          return Promise.resolve();
        },
      });
    },
    retire() {
      retirements++;
      return retirements === 1 ? Promise.reject(new Error('retire')) : Promise.resolve();
    },
  };
  const stopConversation = new Conversation(stopProvider, (event) => {
    if (event.type === 'opened') throw new Error('observer failure');
    if (event.type === 'notice') stopPanel.push({ type: 'say', text: event.message });
  });
  stopController.startHosted(stopConversation, '/project', 'test');
  stopController.userMessage('active');
  await until(() => resolveStop !== undefined);
  for (let index = 0; index < 17; index++) stopController.userMessage(`queued ${index}`);
  await until(() => stopPanel.some((event) => event.type === 'say' && event.text.includes('could not')));
  await stopController.stopHosted();
  assert.ok(stopPanel.some((event) => event.type === 'say' && event.text.includes('discarded')));
  resolveStop('turn');
  await until(() => interrupts === 1);
  emit({ type: 'turnEnded', turnKey: 'wrong', status: 'completed' });
  await stopController.stopHosted();
  assert.equal(interrupts, 2);
  await assert.rejects(stopController.endHosted(), /retire/);
  assert.equal(stopController.saved?.host?.ref, 'thread');
  await stopController.endHosted();
  assert.ok(stopPanel.some((event) => event.type === 'session' && !event.active));
}

/** Checks public adapter guards using a real process and a held turn. */
async function adapterGuardScenarios(): Promise<void> {
  const failing = createCodexProvider({
    cwd: process.cwd(),
    createTransport() {
      throw new Error('spawn');
    },
  });
  await assert.rejects(failing.open({ instructions: 'test guide', onEvent() {} }), /start hosted process/);
  const provider = createCodexProvider({ cwd: process.cwd(), createTransport: () => transport('hold') });
  const opening = provider.open({
    instructions: 'test guide',
    onEvent() {
      throw new Error('observer');
    },
  });
  await assert.rejects(provider.open({ instructions: 'test guide', onEvent() {} }));
  const session = await opening;
  await assert.rejects(session.interrupt('turn'), /unavailable/);
  const sending = session.send('hello');
  await assert.rejects(session.send('concurrent'), /unavailable/);
  const turn = await sending;
  await assert.rejects(session.interrupt('wrong'), /unavailable/);
  await assert.rejects(session.send('busy'), /unavailable/);
  await session.interrupt(turn);
  await session.close();
  await assert.rejects(session.send('closed'), /unavailable/);
  await session.close();
  const successor = await provider.open({ instructions: 'test guide', onEvent() {} });
  await session.close();
  assert.equal(await successor.send('successor'), 'turn');
  await successor.close();
}

/** Runs distinct valid, failure, and protocol cases against real child processes. */
async function main(): Promise<void> {
  for (const [mode, category, ref] of [
    ['version', 'unsupported_version'],
    ['signin', 'sign_in_required'],
    ['account', 'unavailable'],
    ['config', 'unavailable'],
    ['name', 'unavailable'],
    ['policy', 'unavailable'],
    ['wrong-ref', 'resume_unavailable', 'thread'],
    ['unsafe', 'safety_check_failed'],
    ['pagination', 'safety_check_failed'],
    ['endless', 'safety_check_failed'],
    ['rpc-error', 'unavailable'],
    ['configured'],
    ['empty-servers'],
    ['lost', 'unknown'],
    ['bad-turn', 'unknown'],
    ['normal'],
    ['truncate'],
    ['hold'],
    ['malformed-delta'],
    ['malformed-end'],
    ['malformed-item'],
    ['startup-change'],
    ['malformed-json'],
    ['schema'],
    ['large-frame'],
    ['early-flood'],
    ['item-flood'],
    ['text-flood'],
    ['completed-items'],
    ['completed-text'],
  ] as const) {
    await scenario(mode, category, ref);
  }
  await portScenarios();
  await adapterGuardScenarios();
  await hostedTransportCoverage();
  await hostedAdapterRaceCoverage();
  console.log('Hosted composed child and provider boundary cases passed');
}

await main();

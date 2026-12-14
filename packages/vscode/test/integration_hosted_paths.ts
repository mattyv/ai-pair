// Exercises the installed extension and a deterministic app-server process.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Api } from '../src/extension';

interface Entry {
  activate(context: vscode.ExtensionContext): Api;
  deactivate(): Promise<void>;
}

/** Checks the packaged extension entry. */
function isEntry(value: unknown): value is Entry {
  return (
    typeof value === 'object' &&
    value !== null &&
    'activate' in value &&
    typeof value.activate === 'function' &&
    'deactivate' in value &&
    typeof value.deactivate === 'function'
  );
}

/** Recognizes the delegated host context. */
function isContext(value: unknown): value is vscode.ExtensionContext {
  return typeof value === 'object' && value !== null && 'subscriptions' in value && 'workspaceState' in value;
}

/** Delegates the real VS Code context with a separate activation's disposables. */
function scoped(context: vscode.ExtensionContext, subscriptions: vscode.Disposable[]): vscode.ExtensionContext {
  const value: unknown = new Proxy(
    {},
    {
      get(target, property): unknown {
        void target;
        return property === 'subscriptions' ? subscriptions : Reflect.get(context, property, context);
      },
      has(target, property): boolean {
        void target;
        return property === 'subscriptions' || Reflect.has(context, property);
      },
    },
  );
  assert.ok(isContext(value));
  return value;
}

/** Waits for an observed host state, bounded for failures. */
async function until(condition: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  assert.fail(`Timed out waiting for ${description}`);
}

/** Disposes an activation's VS Code registrations. */
function dispose(subscriptions: vscode.Disposable[]): void {
  for (const subscription of subscriptions.splice(0).toReversed()) subscription.dispose();
}

/** Checks a lazy hosted thread across suspend and same-workspace revival. */
export async function run(): Promise<void> {
  const extension = vscode.extensions.getExtension<Api>('mattyv.ai-pair');
  assert.ok(extension && !extension.isActive);
  const entryPath = path.join(extension.extensionPath, 'dist', 'extension.js');
  const requireEntry = createRequire(entryPath);
  const loaded: unknown = requireEntry(entryPath);
  assert.ok(isEntry(loaded));
  await loaded.deactivate();
  const cached = requireEntry.cache[requireEntry.resolve(entryPath)];
  assert.ok(cached);
  const originalExports: unknown = cached.exports;
  let context: vscode.ExtensionContext | undefined;
  const firstSubscriptions: vscode.Disposable[] = [];
  const secondSubscriptions: vscode.Disposable[] = [];
  const mismatchSubscriptions: vscode.Disposable[] = [];
  cached.exports = {
    ...loaded,
    activate(value: vscode.ExtensionContext): Api {
      context = value;
      return loaded.activate(scoped(value, firstSubscriptions));
    },
  };
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-pair-hosted-'));
  const log = path.join(temp, 'requests');
  const originalPath = process.env.PATH;
  const originalLog = process.env.AI_PAIR_HOSTED_FIXTURE_LOG;
  const originalMode = process.env.AI_PAIR_HOSTED_FIXTURE_MODE;
  const settings = vscode.workspace.getConfiguration('aiPair');
  const target = vscode.ConfigurationTarget.Global;
  const oldEnabled = settings.inspect<unknown>('conversation.enabled')?.globalValue;
  const fake = `#!/bin/sh
printf '%s\\n' spawn >> "$AI_PAIR_HOSTED_FIXTURE_LOG"
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9][0-9]*\\).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*) if [ "\${AI_PAIR_HOSTED_FIXTURE_MODE:-}" = version ]; then printf '{"id":%s,"result":{"userAgent":"ai-pair/1.0"}}\\n' "$id"; continue; fi; printf '{"id":%s,"result":{"userAgent":"ai-pair/0.174.0"}}\\n' "$id" ;;
    *'"method":"account/read"'*) if [ "\${AI_PAIR_HOSTED_FIXTURE_MODE:-}" = signin ]; then printf '{"id":%s,"result":{"account":null,"requiresOpenaiAuth":true}}\\n' "$id"; continue; fi; printf '{"id":%s,"result":{"account":{},"requiresOpenaiAuth":true}}\\n' "$id" ;;
    *'"method":"config/read"'*) if [ "\${AI_PAIR_HOSTED_FIXTURE_MODE:-}" = unavailable ]; then printf '{"id":%s,"result":{}}\\n' "$id"; continue; fi; printf '{"id":%s,"result":{"config":{}}}\\n' "$id" ;;
    *'"method":"thread/start"'*) printf '%s\\n' thread/start >> "$AI_PAIR_HOSTED_FIXTURE_LOG"; printf '{"id":%s,"result":{"thread":{"id":"fixture-thread"},"approvalPolicy":"never","approvalsReviewer":"user","sandbox":{"type":"readOnly"}}}\\n' "$id" ;;
    *'"method":"thread/resume"'*'"threadId":"fixture-thread"'*) if [ "\${AI_PAIR_HOSTED_FIXTURE_MODE:-}" = resume ]; then printf '{"id":%s,"error":{"code":-1,"message":"unavailable"}}\\n' "$id"; continue; fi; printf '%s\\n' thread/resume >> "$AI_PAIR_HOSTED_FIXTURE_LOG"; printf '{"id":%s,"result":{"thread":{"id":"fixture-thread"},"approvalPolicy":"never","approvalsReviewer":"user","sandbox":{"type":"readOnly"}}}\\n' "$id" ;;
    *'"method":"mcpServerStatus/list"'*) if [ "\${AI_PAIR_HOSTED_FIXTURE_MODE:-}" = unsafe ]; then printf '{"id":%s,"result":{"data":[{"name":"unsafe","runtimeStatus":"connected"}]}}\\n' "$id"; continue; fi; printf '{"id":%s,"result":{"data":[]}}\\n' "$id" ;;
    *'"method":"turn/start"'*) printf '%s\\n' turn/start >> "$AI_PAIR_HOSTED_FIXTURE_LOG"; if [ "\${AI_PAIR_HOSTED_FIXTURE_MODE:-}" = unknown ]; then exit 0; fi; printf '{"id":%s,"result":{"turn":{"id":"fixture-turn"}}}\\n' "$id"; printf '%s\\n' '{"method":"item/agentMessage/delta","params":{"threadId":"fixture-thread","turnId":"fixture-turn","itemId":"fixture-item","delta":"Hello from fixture"}}' ;;
    *'"method":"turn/interrupt"'*) printf '%s\\n' turn/interrupt >> "$AI_PAIR_HOSTED_FIXTURE_LOG"; printf '{"id":%s,"result":{}}\\n' "$id"; printf '%s\\n' '{"method":"turn/completed","params":{"threadId":"fixture-thread","turn":{"id":"fixture-turn","status":"interrupted"}}}' ;;
  esac
done
`;
  fs.writeFileSync(path.join(temp, 'codex'), fake, { mode: 0o755 });
  process.env.PATH = `${temp}${path.delimiter}${originalPath ?? ''}`;
  process.env.AI_PAIR_HOSTED_FIXTURE_LOG = log;
  let second: Api | undefined;
  try {
    assert.equal(settings.get('conversation.enabled'), false, 'hosted conversation must default off');
    const first = await extension.activate();
    cached.exports = originalExports;
    assert.ok(context);
    await first.ready;
    first.panelMessage({ type: 'hostedStart' });
    assert.equal(first.saved(), undefined);
    assert.equal(fs.existsSync(log), false, 'default-off must not spawn a CLI');
    const externalReport = await first.controller.start('Existing external session');
    const external = first.controller.saved;
    assert.ok(external && external.host === undefined);
    await settings.update('conversation.enabled', true, target);
    first.panelMessage({ type: 'hostedStart' });
    assert.deepEqual(first.controller.saved, external, 'hosted start must preserve an active external session');
    assert.equal(fs.existsSync(log), false, 'an external session must not spawn hosted Codex');
    first.controller.endSession();
    await first.controller.step([]);
    first.panelMessage({ type: 'hostedStart' });
    const hostedBefore = first.controller.saved;
    await assert.rejects(first.controller.start(), /hosted conversation already owns/);
    assert.throws(() => first.controller.resolveFile('file.ts'), /hosted conversation already owns/);
    assert.throws(() => {
      first.controller.startHosted({ ref: undefined, send: async () => {}, stop: async () => {}, close: async () => {} }, '/', 'codex');
    }, /already active/);
    assert.throws(() => {
      first.controller.resumeHosted({ ref: undefined, send: async () => {}, stop: async () => {}, close: async () => {} }, '/', 'codex');
    }, /No suspended/);
    first.controller.restore(externalReport);
    first.controller.takeTurn();
    first.controller.requestAttention();
    assert.deepEqual(first.controller.saved, hostedBefore, 'external operations cannot alter hosted state');
    first.panelMessage({ type: 'reply', text: 'First message' });
    await until(
      () => first.history().some((event) => event.type === 'hostedText' && event.text === 'Hello from fixture'),
      'streamed hosted text',
    );
    await until(() => first.saved()?.host?.ref === 'fixture-thread', 'persisted hosted reference');
    const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    assert.ok(workspace !== undefined && workspace !== '');
    const edited = path.join(workspace, 'hosted-local-edit.txt');
    const changes = [{ offset: 0, deleteLength: 1, text: 'b' }];
    for (let index = 0; index < 3; index++) {
      first.controller.userEdit(edited, 'a', 'b', changes);
      first.controller.otherEdit(edited, 'a', 'b', changes);
    }
    first.panelMessage({ type: 'hostedStop' });
    await until(() => fs.readFileSync(log, 'utf8').includes('turn/interrupt'), 'turn interruption');
    await until(() => first.history().some((event) => event.type === 'say' && event.text.includes('interrupted')), 'turn ended');
    first.panelMessage({ type: 'hostedStop' });
    first.panelMessage({ type: 'hostedStop' });
    assert.deepEqual(first.controller.saved?.events, [], 'hosted edits and stops do not retain relay events');
    assert.equal(fs.readFileSync(log, 'utf8').split('turn/start').length - 1, 1, 'edits and stops do not send input');
    await loaded.deactivate();
    dispose(firstSubscriptions);
    assert.equal(context.workspaceState.get<{ host?: { ref?: string } }>('aiPair.session')?.host?.ref, 'fixture-thread');
    const saved = first.saved();
    assert.ok(saved !== undefined);
    const history = context.workspaceState.get('aiPair.history');
    await context.workspaceState.update('aiPair.session', { ...saved, scene: { ...saved.scene, root: path.join(workspace, 'other') } });
    await context.workspaceState.update('aiPair.history', [{ type: 'say', text: 'Invalid history sentinel' }, 'invalid']);
    const mismatch = loaded.activate(scoped(context, mismatchSubscriptions));
    await mismatch.ready;
    assert.ok(mismatch.controller.isSuspended);
    assert.ok(mismatch.history().some((event) => event.type === 'say' && event.text.includes('cannot be resumed in this workspace')));
    assert.ok(
      !mismatch.history().some((event) => event.type === 'say' && event.text === 'Invalid history sentinel'),
      'invalid saved history is discarded',
    );
    await loaded.deactivate();
    dispose(mismatchSubscriptions);
    await context.workspaceState.update('aiPair.session', saved);
    await context.workspaceState.update('aiPair.history', history);
    second = loaded.activate(scoped(context, secondSubscriptions));
    await second.ready;
    await until(() => second?.saved()?.host?.ref === 'fixture-thread', 'revived thread');
    process.env.AI_PAIR_HOSTED_FIXTURE_MODE = 'resume';
    second.panelMessage({ type: 'reply', text: 'Resume failure' });
    await until(
      () =>
        second?.history().some((event) => event.type === 'say' && event.text.includes('saved conversation could not be resumed')) === true,
      'resume failure notice',
    );
    process.env.AI_PAIR_HOSTED_FIXTURE_MODE = '';
    second.panelMessage({ type: 'reply', text: 'Second message' });
    await until(() => fs.readFileSync(log, 'utf8').includes('thread/resume'), 'same-thread resume');
    await until(() => fs.readFileSync(log, 'utf8').split('turn/start').length >= 3, 'second turn');
    second.panelMessage({ type: 'end' });
    await until(() => second?.controller.saved === undefined, 'explicit end');
    for (const [mode, notice] of [
      ['unavailable', 'The agent could not be started.'],
      ['version', 'This agent CLI version is unsupported.'],
      ['signin', 'Agent sign-in is required'],
      ['unsafe', 'Agent tool safety checks failed.'],
      ['unknown', 'Its delivery is unknown'],
    ] as const) {
      process.env.AI_PAIR_HOSTED_FIXTURE_MODE = mode;
      const historyStart = second.history().length;
      const sendsBefore = fs.readFileSync(log, 'utf8').split('turn/start').length - 1;
      second.panelMessage({ type: 'hostedStart' });
      second.panelMessage({ type: 'reply', text: `Test ${mode}` });
      await until(
        () =>
          second
            ?.history()
            .slice(historyStart)
            .some((event) => event.type === 'say' && event.text.includes(notice)) === true,
        `${mode} notice`,
      );
      if (mode === 'unknown') {
        second.panelMessage({ type: 'reply', text: 'Do not resend' });
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 100);
        });
      }
      const sendsAfter = fs.readFileSync(log, 'utf8').split('turn/start').length - 1;
      assert.equal(sendsAfter, sendsBefore + (mode === 'unknown' ? 1 : 0), 'failed setup must not send or replay');
      second.panelMessage({ type: 'end' });
      await until(() => second?.controller.saved === undefined, `${mode} end`);
    }
    fs.renameSync(path.join(temp, 'codex'), path.join(temp, 'codex.fixture'));
    process.env.PATH = temp;
    const missingStart = second.history().length;
    second.panelMessage({ type: 'hostedStart' });
    second.panelMessage({ type: 'reply', text: 'Missing CLI' });
    await until(
      () =>
        second
          ?.history()
          .slice(missingStart)
          .some((event) => event.type === 'say' && event.text.includes('The agent CLI was not found')) === true,
      'missing CLI notice',
    );
    second.panelMessage({ type: 'end' });
    await until(() => second?.controller.saved === undefined, 'missing CLI end');
    fs.renameSync(path.join(temp, 'codex.fixture'), path.join(temp, 'codex'));
    process.env.PATH = `${temp}${path.delimiter}${originalPath ?? ''}`;
    const retirement = Promise.withResolvers<void>();
    const inertConversation = { ref: 'saved', send: async () => {}, stop: async () => {}, close: () => retirement.promise };
    second.controller.startHosted(inertConversation, workspace, 'codex');
    const suspended = second.controller.suspendHosted();
    second.controller.userMessage('Do not send while suspended');
    assert.ok(second.history().some((event) => event.type === 'say' && event.text === 'The hosted conversation is suspended.'));
    retirement.resolve();
    await suspended;
    const activeController = second.controller;
    assert.throws(() => {
      activeController.resumeHosted({ ...inertConversation, ref: 'wrong' }, workspace, 'codex');
    }, /reference is unavailable or does not match/);
    await second.controller.endHosted();
    const requestsBeforeIdle = fs.readFileSync(log, 'utf8');
    await second.controller.stopHosted();
    await second.controller.suspendHosted();
    assert.equal(fs.readFileSync(log, 'utf8'), requestsBeforeIdle, 'idle stop and suspend do not send CLI requests');
    console.log('hosted thread: default off, stream, interrupt, retire, resume, end');
  } finally {
    cached.exports = originalExports;
    try {
      await loaded.deactivate();
    } finally {
      try {
        dispose(mismatchSubscriptions);
        dispose(second === undefined ? firstSubscriptions : secondSubscriptions);
        await settings.update('conversation.enabled', oldEnabled, target);
      } finally {
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
        if (originalMode === undefined) delete process.env.AI_PAIR_HOSTED_FIXTURE_MODE;
        else process.env.AI_PAIR_HOSTED_FIXTURE_MODE = originalMode;
        if (originalLog === undefined) delete process.env.AI_PAIR_HOSTED_FIXTURE_LOG;
        else process.env.AI_PAIR_HOSTED_FIXTURE_LOG = originalLog;
        fs.rmSync(temp, { recursive: true, force: true });
      }
    }
  }
}

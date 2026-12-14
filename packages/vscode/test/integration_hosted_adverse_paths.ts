// Exercises adverse provider behavior through the real extension host and a fake CLI.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Api } from '../src/extension';

/** Waits for a bounded observable outcome. */
async function until(condition: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  assert.fail(`Timed out waiting for ${description}`);
}

/** Checks server-request refusal and queued-message cancellation at a process boundary. */
export async function run(): Promise<void> {
  const extension = vscode.extensions.getExtension<Api>('mattyv.ai-pair');
  assert.ok(extension && !extension.isActive);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-pair-hosted-adverse-'));
  const log = path.join(temp, 'requests');
  const originalPath = process.env.PATH;
  const originalLog = process.env.AI_PAIR_ADVERSE_LOG;
  const settings = vscode.workspace.getConfiguration('aiPair');
  const target = vscode.ConfigurationTarget.Global;
  const oldEnabled = settings.inspect<unknown>('conversation.enabled')?.globalValue;
  const fake = `#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9][0-9]*\\).*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{"id":%s,"result":{"userAgent":"ai-pair/0.174.0"}}\\n' "$id" ;;
    *'"method":"account/read"'*) printf '{"id":%s,"result":{"account":{},"requiresOpenaiAuth":true}}\\n' "$id" ;;
    *'"method":"config/read"'*) printf '{"id":%s,"result":{"config":{}}}\\n' "$id" ;;
    *'"method":"thread/start"'*) printf '{"id":%s,"result":{"thread":{"id":"thread"},"approvalPolicy":"never","approvalsReviewer":"user","sandbox":{"type":"readOnly"}}}\\n' "$id" ;;
    *'"method":"mcpServerStatus/list"'*) printf '{"id":%s,"result":{"data":[]}}\\n' "$id" ;;
    *'"method":"turn/start"'*) printf '%s\\n' turn/start >> "$AI_PAIR_ADVERSE_LOG"; printf '{"id":%s,"result":{"turn":{"id":"turn"}}}\\n' "$id"; printf '%s\\n' '{"id":999,"method":"item/commandExecution/requestApproval","params":{}}' ;;
    *'"id":999'*)
      printf '%s\\n' refused >> "$AI_PAIR_ADVERSE_LOG"
      printf '%s\\n' '{"method":"item/agentMessage/delta","params":{"threadId":"thread","turnId":"turn","itemId":"repeat","delta":"repeat"}}'
      printf '%s\\n' '{"method":"item/agentMessage/delta","params":{"threadId":"thread","turnId":"turn","itemId":"repeat","delta":" again"}}'
      printf '%s\\n' '{"method":"item/agentMessage/delta","params":{"threadId":"thread","turnId":"turn","itemId":"last","delta":"last"}}' ;;
    *'"method":"turn/interrupt"'*) printf '{"id":%s,"result":{}}\\n' "$id"; printf '%s\\n' '{"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"interrupted"}}}' ;;
  esac
done
`;
  fs.writeFileSync(path.join(temp, 'codex'), fake, { mode: 0o755 });
  process.env.PATH = `${temp}${path.delimiter}${originalPath ?? ''}`;
  process.env.AI_PAIR_ADVERSE_LOG = log;
  let api: Api | undefined;
  try {
    await settings.update('conversation.enabled', false, target);
    api = await extension.activate();
    await api.ready;
    api.panelMessage({ type: 'hostedStart' });
    assert.equal(api.controller.isActive, false, 'disabled hosted start is ignored');
    await settings.update('conversation.enabled', true, target);
    api.panelMessage({ type: 'hostedStart' });
    const started = api.controller.saved;
    assert.ok(started?.host, 'hosted start creates a session');
    api.panelMessage({ type: 'hostedStart' });
    assert.deepEqual(api.controller.saved, started, 'repeated start retains the active session');
    api.panelMessage({ type: 'reply', text: 'First' });
    await until(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('refused'), 'server request refusal');
    await until(
      () => api?.history().some((event) => event.type === 'hostedText' && event.text === 'last') === true,
      'streamed item identities',
    );
    const streamed = api.history().filter((event) => event.type === 'hostedText');
    assert.deepEqual(
      streamed.map((event) => event.text),
      ['repeat again', 'last'],
    );
    for (let index = 0; index < 5; index++) {
      api.controller.userEdit('sample.ts', 'before', 'after', [{ offset: 0, deleteLength: 6, text: 'after' }]);
      api.controller.otherEdit('sample.ts', 'before', 'after', [{ offset: 0, deleteLength: 6, text: 'after' }]);
    }
    assert.deepEqual(api.controller.saved?.events, [], 'hosted edits must not queue external reports');
    api.panelMessage({ type: 'reply', text: 'Queued' });
    api.panelMessage({ type: 'hostedStop' });
    await until(
      () => api?.history().some((event) => event.type === 'say' && event.text.includes('waiting replies were discarded')) === true,
      'discard notice',
    );
    assert.equal(fs.readFileSync(log, 'utf8').split('turn/start').length - 1, 1, 'Stop must not send queued input');
    assert.deepEqual(api.controller.saved?.events, [], 'Stop must not queue an external interrupt report');
    api.panelMessage({ type: 'end' });
    await until(() => api?.controller.saved === undefined, 'explicit end');
  } finally {
    try {
      if (api !== undefined) await api.controller.endHosted();
    } finally {
      await settings.update('conversation.enabled', oldEnabled, target);
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalLog === undefined) delete process.env.AI_PAIR_ADVERSE_LOG;
      else process.env.AI_PAIR_ADVERSE_LOG = originalLog;
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
}

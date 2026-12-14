// Checks hosted admission in a real VS Code window with no open folder.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Api } from '../src/extension';

/** Verifies hosted startup stays unavailable without a captured workspace. */
export async function run(): Promise<void> {
  assert.equal(vscode.workspace.workspaceFolders, undefined);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-pair-no-workspace-'));
  const marker = path.join(temp, 'spawned');
  const oldPath = process.env.PATH;
  const oldMarker = process.env.AI_PAIR_NO_WORKSPACE_MARKER;
  const settings = vscode.workspace.getConfiguration('aiPair');
  const target = vscode.ConfigurationTarget.Global;
  const oldEnabled = settings.inspect<unknown>('conversation.enabled')?.globalValue;
  fs.writeFileSync(path.join(temp, 'codex'), '#!/bin/sh\ntouch "$AI_PAIR_NO_WORKSPACE_MARKER"\n', { mode: 0o755 });
  process.env.PATH = `${temp}${path.delimiter}${oldPath ?? ''}`;
  process.env.AI_PAIR_NO_WORKSPACE_MARKER = marker;
  try {
    await settings.update('conversation.enabled', true, target);
    const extension = vscode.extensions.getExtension<Api>('mattyv.ai-pair');
    assert.ok(extension);
    const api = await extension.activate();
    await api.ready;
    api.panelMessage({ type: 'hostedStart' });
    api.panelMessage({ type: 'reply', text: 'No workspace' });
    assert.equal(api.controller.isActive, false, 'hosted start must not create a session without a workspace');
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 100);
    });
    assert.equal(fs.existsSync(marker), false, 'an empty window must not launch Codex');
    await api.controller.start('External session');
    assert.ok(api.controller.saved && api.controller.saved.host === undefined);
    api.controller.endSession();
    await api.controller.step([]);
    console.log('hosted startup stays unavailable without a workspace; external sessions still work');
  } finally {
    try {
      await settings.update('conversation.enabled', oldEnabled, target);
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldMarker === undefined) delete process.env.AI_PAIR_NO_WORKSPACE_MARKER;
      else process.env.AI_PAIR_NO_WORKSPACE_MARKER = oldMarker;
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
}

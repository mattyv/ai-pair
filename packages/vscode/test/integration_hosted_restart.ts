// Checks hosted persistence across two separate VS Code extension-host processes.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Api } from '../src/extension';

/** Waits for a bounded observed state. */
async function until(condition: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  assert.fail(`Timed out waiting for ${description}`);
}

/** Seeds or resumes the same hosted conversation in a real extension host. */
export async function run(): Promise<void> {
  const stage = process.env.AI_PAIR_HOSTED_RESTART_STAGE;
  const log = process.env.AI_PAIR_HOSTED_FIXTURE_LOG;
  const binaryDir = process.env.AI_PAIR_HOSTED_FIXTURE_BIN;
  assert.ok((stage === 'prepare' || stage === 'verify') && log !== undefined && binaryDir !== undefined);
  process.env.PATH = `${binaryDir}${path.delimiter}${process.env.PATH ?? ''}`;
  const folders = vscode.workspace.workspaceFolders;
  assert.equal(folders?.length, 1, 'the probe must run in the intended workspace');
  assert.equal(folders?.[0]?.uri.fsPath, path.resolve(binaryDir, '..', 'workspace'));
  assert.equal(process.env.AI_PAIR_HOME, path.resolve(binaryDir, '..', 'home'));
  assert.equal(vscode.workspace.getConfiguration('aiPair').get('conversation.enabled'), stage === 'verify');
  const extension = vscode.extensions.getExtension<Api>('mattyv.ai-pair');
  assert.ok(extension);
  const api = await extension.activate();
  await api.ready;
  if (stage === 'prepare') {
    await vscode.workspace.getConfiguration('aiPair').update('conversation.enabled', true, vscode.ConfigurationTarget.Global);
    api.panelMessage({ type: 'hostedStart' });
    api.panelMessage({ type: 'reply', text: 'Before restart' });
    await until(() => api.saved()?.host?.ref === 'restart-thread', 'persisted thread before restart');
    await until(
      () => api.history().some((event) => event.type === 'hostedText' && event.text === 'Restart fixture reply'),
      'reply before restart',
    );
    assert.equal(fs.readFileSync(log, 'utf8').split('thread/start').length - 1, 1);
    return;
  }
  try {
    await until(() => api.controller.saved?.host?.ref === 'restart-thread', 'revived thread in new host');
  } catch {
    const stored = api.saved();
    const live = api.controller.saved;
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const expected = path.resolve(binaryDir, '..', 'workspace');
    const details = {
      stage,
      pid: process.pid,
      folderCount: vscode.workspace.workspaceFolders?.length ?? 0,
      intendedWorkspace: folder === expected,
      intendedProfile: process.env.AI_PAIR_HOME === path.resolve(binaryDir, '..', 'home'),
      storedProvider: stored?.host?.provider,
      storedRefMatches: stored?.host?.ref === 'restart-thread',
      storedRootMatches: stored?.scene.root === folder,
      liveProvider: live?.host?.provider,
      liveRefMatches: live?.host?.ref === 'restart-thread',
      liveRootMatches: live?.scene.root === folder,
      enabled: vscode.workspace.getConfiguration('aiPair').get('conversation.enabled'),
      suspended: api.controller.isSuspended,
    };
    throw new Error(`Restart state: ${JSON.stringify(details)}`);
  }
  const settings = vscode.workspace.getConfiguration('aiPair');
  await settings.update('conversation.enabled', false, vscode.ConfigurationTarget.Global);
  await until(() => api.controller.isSuspended, 'saved conversation suspended on disable');
  await settings.update('conversation.enabled', true, vscode.ConfigurationTarget.Global);
  await until(() => !api.controller.isSuspended, 'saved conversation resumed on enable');
  assert.equal(api.controller.saved?.host?.ref, 'restart-thread');
  api.panelMessage({ type: 'reply', text: 'After restart' });
  await until(() => fs.readFileSync(log, 'utf8').includes('thread/resume'), 'same-thread resume in new host');
  const requests = fs.readFileSync(log, 'utf8');
  assert.equal(requests.split('thread/start').length - 1, 1, 'the second host must not start a replacement thread');
  assert.equal(requests.split('thread/resume').length - 1, 1);
  api.panelMessage({ type: 'end' });
  await until(() => api.controller.saved === undefined, 'explicit end after restart');
  console.log('hosted thread resumed across two VS Code processes');
}

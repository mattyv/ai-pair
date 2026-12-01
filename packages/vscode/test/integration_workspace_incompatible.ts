// The workspace handles a simulated incompatible installed companion in isolation.
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import type { Api } from '../src/extension';
import { clickNotificationButton, expectNotification } from './integration_notification';

/** Refuses a synthetic companion without committing it or starting its preview. */
export async function run(): Promise<void> {
  const companion = vscode.extensions.getExtension('mattyv.ai-pair-local-audio');
  const main = vscode.extensions.getExtension<Api>('mattyv.ai-pair');
  assert.ok(companion && main, 'the workspace and synthetic companion must be installed');
  const api = await main.activate();
  try {
    await api.ready;
    const stats: unknown = await vscode.commands.executeCommand('aiPair.localAudio.syntheticStats');
    assert.deepEqual(stats, { prepare: 1, commit: 0, preview: 0 });
    await expectNotification(
      'AI Pair and AI Pair Local Audio could not connect. The Local Audio extension sent an invalid response. See the AI Pair output for details.',
    );
    assert.ok((await vscode.commands.getCommands()).includes('aiPair.copyDiagnostics'));
    // The warning's "Copy diagnostics" copies the report that says what failed.
    await vscode.env.clipboard.writeText('');
    await clickNotificationButton('Copy diagnostics');
    let copied = '';
    for (let i = 0; i < 100 && copied === ''; i++) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 50);
      });
      copied = await vscode.env.clipboard.readText();
    }
    const report: unknown = JSON.parse(copied);
    assert.ok(report !== null && typeof report === 'object' && 'events' in report, 'Copy diagnostics did not copy the report');
    assert.equal(api.speechPageReady(), false);
    assert.equal(api.speechStatus(), undefined);
    await api.previewSpeech();
    assert.deepEqual(await vscode.commands.executeCommand('aiPair.localAudio.syntheticStats'), stats);
    console.log('the workspace warned and did not commit or preview a synthetic incompatible companion');
  } finally {
    api.controller.endSession();
  }
}

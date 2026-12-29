// Exercises the save action through the real controller and VS Code editor.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Api } from '../src/extension';

/** Verifies the active document is saved and a refused save stops playback. */
export async function saveActivePaths(api: Api, root: string): Promise<void> {
  const activeFile = path.join(root, 'save-active.txt');
  const otherFile = path.join(root, 'save-other.txt');
  const marker = path.join(root, 'save-run-marker');
  fs.writeFileSync(activeFile, 'active');
  fs.writeFileSync(otherFile, 'other');
  const active = await vscode.workspace.openTextDocument(activeFile);
  const other = await vscode.workspace.openTextDocument(otherFile);
  const participant = vscode.workspace.onWillSaveTextDocument((event) => {
    if (event.document !== active) return;
    event.waitUntil(Promise.resolve([vscode.TextEdit.insert(new vscode.Position(0, 0), 'formatted ')]));
  });
  try {
    let view = await vscode.window.showTextDocument(other);
    await view.edit((edit) => {
      edit.insert(new vscode.Position(0, 0), 'unsaved ');
    });
    view = await vscode.window.showTextDocument(active);
    await view.edit((edit) => {
      edit.insert(new vscode.Position(0, 0), 'programmer ');
    });
    await api.controller.start('save active integration');
    await api.controller.step([{ save: true }]);
    const saved = await api.controller.step([]);
    assert.equal(saved.batches[0]?.status, 'completed');
    assert.equal(fs.readFileSync(activeFile, 'utf8'), 'formatted programmer active');
    assert.equal(fs.readFileSync(otherFile, 'utf8'), 'other');
    assert.equal(other.isDirty, true);

    await api.controller.step([{ save: true }]);
    assert.equal((await api.controller.step([])).batches[0]?.status, 'completed');
    assert.equal(fs.readFileSync(activeFile, 'utf8'), 'formatted programmer active');

    await view.edit((edit) => {
      edit.insert(new vscode.Position(0, 0), 'pending ');
    });
    api.controller.endSession();
    await api.controller.start('save missing active integration');
    fs.unlinkSync(activeFile);
    await api.controller.step([{ save: true }, { run: `touch '${marker}'`, wait: 5 }]);
    const missing = await api.controller.step([]);
    assert.equal(missing.batches[0]?.status, 'failed');
    assert.equal(missing.batches[0]?.error?.kind, 'save_failed');
    assert.equal(fs.existsSync(marker), false);
    fs.writeFileSync(activeFile, 'restored');
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');

    const untitled = await vscode.workspace.openTextDocument({ content: 'untitled' });
    await vscode.window.showTextDocument(untitled);
    await api.controller.step([{ save: true }, { run: `touch '${marker}'`, wait: 5 }]);
    const failed = await api.controller.step([]);
    assert.equal(failed.batches[0]?.status, 'failed');
    assert.equal(failed.batches[0]?.error?.kind, 'save_failed');
    assert.equal(fs.existsSync(marker), false);
  } finally {
    participant.dispose();
    api.controller.endSession();
    if (!fs.existsSync(activeFile)) fs.writeFileSync(activeFile, 'restored');
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    await vscode.window.showTextDocument(other);
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    fs.rmSync(activeFile, { force: true });
    fs.rmSync(otherFile, { force: true });
    fs.rmSync(marker, { force: true });
  }
}

/** Runs this scenario in an isolated extension host. */
export async function run(): Promise<void> {
  const extension = vscode.extensions.getExtension<Api>('mattyv.ai-pair');
  assert.ok(extension, 'extension not found');
  const api = await extension.activate();
  await api.ready;
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder, 'workspace not found');
  await saveActivePaths(api, folder.uri.fsPath);
}

// Exercises tracked terminal reuse through real VS Code shell integration.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Api } from '../src/extension';

const TIMEOUT_MS = 15_000;

/** Runs a command and confirms shell integration observed its completion. */
async function runCommand(api: Api, cwd: string, id: number): Promise<void> {
  const marker = path.join(cwd, `command-${id}`);
  const outcome = await api.editor.runCommand(`printf ai-pair-reuse > '${marker}'`, {
    id,
    cwd,
    waitMs: TIMEOUT_MS,
    signal: new AbortController().signal,
  });
  assert.equal(outcome.exitCode, 0, 'the command did not complete');
  assert.equal(fs.readFileSync(marker, 'utf8'), 'ai-pair-reuse', 'the command did not write its marker');
}

/** Runs a foreign command and waits for its real shell execution to end. */
async function runForeignCommand(terminal: vscode.Terminal): Promise<void> {
  const integration = terminal.shellIntegration;
  assert.ok(integration, 'the terminal has no shell integration');
  let listener: vscode.Disposable | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ended = new Promise<void>((resolve, reject) => {
      listener = vscode.window.onDidEndTerminalShellExecution((event) => {
        if (event.terminal === terminal) resolve();
      });
      timer = setTimeout(() => {
        reject(new Error('The foreign command did not finish'));
      }, TIMEOUT_MS);
    });
    integration.executeCommand('printf foreign-command');
    await ended;
  } finally {
    listener?.dispose();
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Verifies visible idle terminals are reused until another actor runs a command. */
export async function terminalReusePaths(api: Api, root: string): Promise<void> {
  const settings = vscode.workspace.getConfiguration('aiPair');
  const global = vscode.ConfigurationTarget.Global;
  const previous = settings.inspect<boolean>('showTerminalsAutomatically')?.globalValue;
  const directory = fs.mkdtempSync(path.join(root, '.terminal-reuse-'));
  const before = new Set(vscode.window.terminals);
  try {
    for (const [index, automatic] of [true, false].entries()) {
      const caseBefore = new Set(vscode.window.terminals);
      const id = 910_001 + index * 3;
      const cwd = fs.mkdtempSync(path.join(directory, 'case-'));
      await settings.update('showTerminalsAutomatically', automatic, global);
      await runCommand(api, cwd, id);
      const terminal = vscode.window.terminals.find((item) => !caseBefore.has(item));
      assert.ok(terminal, 'the Pair terminal was not found');
      if (!automatic) assert.equal(api.editor.showTerminal(id), true, 'manual reveal failed');
      await runCommand(api, cwd, id + 1);
      assert.equal(api.editor.showTerminal(id), false, 'the first run ID was not retired');
      assert.equal(api.editor.showTerminal(id + 1), true, 'the second command was not tracked');
      assert.ok(vscode.window.terminals.includes(terminal), 'the original terminal was closed');
      assert.equal(vscode.window.terminals.filter((item) => !caseBefore.has(item)).length, 1, 'the displayed idle terminal was not reused');
      await runForeignCommand(terminal);
      await runCommand(api, cwd, id + 2);
      assert.equal(
        vscode.window.terminals.filter((item) => !caseBefore.has(item)).length,
        2,
        'a terminal used by another actor was reused',
      );
    }
  } finally {
    for (const terminal of vscode.window.terminals) {
      if (!before.has(terminal)) terminal.dispose();
    }
    await settings.update('showTerminalsAutomatically', previous, global);
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

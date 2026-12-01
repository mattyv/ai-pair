// Exercises the follow view at a document's end, where VS Code's visible ranges stop short of the viewport.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Api } from '../src/extension';

/** Resolves after `ms` milliseconds. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Checks a short file that fits its view whole, in an editor group no other case uses: first before the group's
 * height is known, then after a long file there has shown it, so each way `viewport` sizes a view at a document's end
 * is taken on every run, not only when earlier cases happen to leave a height behind.
 */
export async function viewportEndPaths(api: Api, root: string): Promise<void> {
  const shortName = 'viewport-short.txt';
  const longName = 'viewport-long.txt';
  const short = path.join(root, shortName);
  const long = path.join(root, longName);
  const { controller } = api;
  fs.writeFileSync(short, 'one\ntwo\nthree\n');
  fs.writeFileSync(long, Array.from({ length: 500 }, (_, index) => `line ${index + 1}\n`).join(''));
  const column = vscode.ViewColumn.Three;
  /** Starts a session, moves within the short file shown in the group, and ends it: one follow of a whole-file view. */
  async function followShort(line: number, what: string): Promise<vscode.TextEditor> {
    const editor = await vscode.window.showTextDocument(vscode.Uri.file(short), { viewColumn: column, preview: false });
    await controller.start(`viewport at a document end: ${what}`);
    await controller.read(shortName);
    await controller.step([{ move: { file: shortName, line, to: 'line_end' } }]);
    assert.deepEqual(
      (await controller.step([])).batches.map((batch) => batch.status),
      ['completed'],
      `a move in a short file ${what} did not complete`,
    );
    await controller.end();
    return editor;
  }
  try {
    // No height known for this group yet: the whole file shows, and its height stays unknown.
    await followShort(2, 'before any height was known');
    // Outside a session, so the programmer looking at it pauses nothing: a long file in the same group shows a full
    // viewport, which is remembered as its height.
    const longEditor = await vscode.window.showTextDocument(vscode.Uri.file(long), { viewColumn: column, preview: false });
    longEditor.revealRange(new vscode.Range(100, 0, 100, 0), vscode.TextEditorRevealType.AtTop);
    await sleep(300);
    assert.ok((longEditor.visibleRanges[0]?.start.line ?? 0) > 0, 'the long file did not scroll');
    // Back at the short file, its end is in view again, now with that height known.
    const shortEditor = await followShort(1, 'after a height was known');
    assert.equal(shortEditor.visibleRanges[0]?.start.line, 0, 'a short file that fits its view scrolled');
    console.log('ViewportEnd: a whole-file view is sized before and after its group height is known');
  } finally {
    controller.endSession();
    await vscode.commands.executeCommand('workbench.action.closeEditorsInGroup');
    fs.rmSync(short, { force: true });
    fs.rmSync(long, { force: true });
  }
}

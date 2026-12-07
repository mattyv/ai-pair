// The player's paths in a real VS Code, for test/integration.ts: each way a batch is refused, each way a run
// ends, and an interrupt in each of the player's pauses (#176). Every path here is one a real agent or
// programmer can take; the integration run reaches it so the code that handles it stays.

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { CURSOR_MARKER, discoveryDir, type Action, type BatchStatus, type ErrorKind, type Report } from '@ai-pair/protocol';
import { defaultConfig, isSavedSession } from '@ai-pair/core';
import { EditorLink } from '../../relay/src/link';
import type { Api } from '../src/extension';

/** The text of the file most cases act in. */
const PATHS = 'alpha beta alpha\ngamma\ndelta beta\n';

/** Long enough for an interrupt sent part way through a pause to land inside it. */
const LONG_PAUSE_MS = 3000;

/** When the interrupt is sent, into a pause of LONG_PAUSE_MS. */
const INTO_PAUSE_MS = 800;

/** Past the extension's saving of the session, which waits 200 ms after a change. */
const SAVE_SETTLE_MS = 400;

/** The demo's speed, played from its command. */
const SPEED_DEMO = 20;

/** How often, and how many times, to look whether the demo has started or ended. */
const POLL_MS = 100;
const DEMO_POLLS = 600;

/** Lines enough to be far from line 1, and more than a report shows. */
const FAR_LINES = 60;

/** How long each key of a slow type takes. */
const MS_PER_KEY = 1000;

/** What a slow type types after its marker: ten keys. */
const AFTER_MARKER = 'bcdefghijk';

/** When the interrupt is sent into a slow type: past the move before it and a few keys after the marker. */
const INTO_TYPING_MS = 4800;

/** A step's timer, short enough to fire while a batch's last save is held open. */
const SHORT_BLOCK_MS = 200;

/** How long a save participant holds a batch's last save open: under VS Code's 1500 ms for participants. */
const SAVE_HOLD_MS = 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Waits for VS Code's document for `file` to read `text`, as it does once it reloads a file written on disk. */
async function reads(file: string, text: string): Promise<void> {
  const doc = await vscode.workspace.openTextDocument(file);
  for (let i = 0; i < 100 && doc.getText() !== text; i++) {
    await sleep(50);
  }
  assert.equal(doc.getText(), text);
}

/**
 * Reverts `file`'s document to the file on disk. VS Code's revert command takes no file: it reverts the active
 * editor, so the file is shown first.
 */
async function revert(file: string): Promise<void> {
  const editor = await vscode.window.showTextDocument(vscode.Uri.file(file));
  await vscode.commands.executeCommand('workbench.action.files.revert');
  assert.equal(editor.document.isDirty, false, `${file} is still dirty after its revert`);
}

function statuses(report: Report): BatchStatus[] {
  return report.batches.map((b) => b.status);
}

/** Plays each path; `root` is the workspace folder. */
export async function playerPaths(api: Api, root: string): Promise<void> {
  const { controller } = api;
  function file(name: string): string {
    return path.join(root, name);
  }
  /** Sends a batch that must be refused with `kind`, and returns the report. */
  async function refused(actions: object[], kind: ErrorKind, message?: RegExp): Promise<Report> {
    // Some of these are actions the relay's schema would refuse; the editor refuses them all the same.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const report = await controller.step(actions as Action[]);
    assert.equal(report.rejected?.error.kind, kind, `${JSON.stringify(actions)}: ${JSON.stringify(report)}`);
    if (message !== undefined) assert.match(report.rejected.error.message, message);
    return report;
  }
  /** Plays a batch, and returns each of its statuses once it is done. */
  async function played(actions: Action[]): Promise<Report> {
    await controller.step(actions);
    return controller.step([]);
  }
  /** Waits for the panel to show a run of `command` in `phase`, and returns its id. */
  async function runShown(command: string, phase: string): Promise<number> {
    for (let i = 0; i < 100; i++) {
      const run = api.history().findLast((e) => e.type === 'run' && e.command === command && e.phase === phase);
      if (run?.type === 'run') return run.id;
      await sleep(50);
    }
    return assert.fail(`the panel never showed ${command} ${phase}`);
  }

  fs.writeFileSync(file('paths.txt'), PATHS);
  await reads(file('paths.txt'), PATHS);
  fs.writeFileSync(file('one.txt'), 'a\n');
  fs.writeFileSync(file('unread.txt'), 'x\ny b\nz\n');
  fs.writeFileSync(file('empty.txt'), '');
  fs.mkdirSync(file('folder'), { recursive: true });
  controller.setSpeed(20);
  controller.setConfirmCommands(false);
  await controller.start('paths');

  // Before the cursor is in a file, an action that acts at it names one (specs/BatchFile.tla).
  await refused([{ type: `x${CURSOR_MARKER}` }], 'file_required');
  await refused([{ move: { line: 1, to: 'line_end' } }], 'no_cursor');
  await refused([{ select: { line: 1, text: 'a' } }], 'no_cursor');
  await refused([{ point: { line: 1, text: 'a' } }], 'no_cursor');
  await refused([{ delete: true }], 'file_required');
  await controller.read('one.txt');
  await refused([{ point: { file: 'one.txt', line: 1, text: 'a' } }, { delete: true }], 'no_selection');
  await refused([{ point: { file: 'one.txt', line: 1, text: 'a' } }, { say: 'a', type: 'b' }], 'invalid_action', /^One action per object/);
  await refused([{ run: '   ' }], 'invalid_action', /needs a command/);
  // A folder can't be shown as a file: the error that comes back refuses the action, by its message.
  await refused([{ move: { file: 'folder', line: 1, to: 'line_end' } }], 'invalid_action');

  // A place not on its line says where it is instead, and what the line reads (specs/Places.tla).
  await controller.read('paths.txt');
  await refused([{ select: { file: 'paths.txt', line: 1, text: 'alpha' } }], 'ambiguous', /occurs 2 times on line 1/);
  const elsewhere = await refused([{ select: { file: 'paths.txt', line: 2, text: 'beta' } }], 'not_found');
  assert.deepEqual(
    elsewhere.rejected?.error.candidates?.map((c) => c.line),
    [1, 3],
  );
  await refused([{ select: { file: 'paths.txt', line: 2, text: 'zeta' } }], 'not_found', /^Text not found: "zeta"/);
  await refused([{ select: { file: 'paths.txt', line: 1, from: 'beta', through: 'zeta' } }], 'not_found', /after `from`: "zeta"/);
  await refused([{ select: { file: 'paths.txt', line: 1, from: 'beta', through: CURSOR_MARKER } }], 'not_found', /after `from`: ""/);
  await refused([{ move: { file: 'paths.txt', line: 2, at: `x${CURSOR_MARKER}` } }], 'not_found');
  await refused([{ move: { file: 'paths.txt', line: 1, at: `alpha${CURSOR_MARKER}` } }], 'ambiguous');
  await refused([{ point: { file: 'paths.txt', line: 2, text: 'zeta' } }], 'not_found');
  // A span that is only the marker looks for no text.
  await refused([{ select: { file: 'paths.txt', line: 1, text: CURSOR_MARKER } }], 'not_found', /^Text not found: ""/);
  await refused([{ select: { file: 'one.txt', line: 2, text: 'a' } }], 'no_line', /has 1 line\./);
  await refused([{ select: { file: 'paths.txt', line: 9, text: 'a' } }], 'no_line', /has 3 lines\./);
  // A line the agent hasn't been shown is refused, with where what it looks for is (specs/Rehearsal.tla, `Accept`);
  // the refusal shows it, so each case asks about another line.
  await refused([{ move: { file: 'unread.txt', line: 2, to: 'line_end' } }], 'line_not_seen', /reads "y b"\.$/);
  const unseen = await refused([{ select: { file: 'unread.txt', line: 1, text: 'b' } }], 'line_not_seen', /is on these lines:$/);
  assert.deepEqual(
    unseen.rejected?.error.candidates?.map((c) => c.line),
    [2],
  );
  await refused([{ select: { file: 'unread.txt', line: 3, text: 'q' } }], 'line_not_seen', /isn't anywhere in the file\.$/);
  fs.writeFileSync(file('unread-spot.txt'), 'x\ny b\n');
  const spot = await refused([{ move: { file: 'unread-spot.txt', line: 1, at: `b${CURSOR_MARKER}` } }], 'line_not_seen');
  assert.deepEqual(
    spot.rejected?.error.candidates?.map((c) => c.line),
    [2],
  );
  // An empty file's one line needs no showing.
  assert.deepEqual(statuses(await played([{ move: { file: 'empty.txt', line: 1, to: 'line_end' } }])), ['completed']);
  await refused([{ select: { file: 'paths.txt', text: 'gamma' } }], 'invalid_action', /^Give `line`/);
  // A batch works in one file, named before its first edit (specs/BatchFile.tla, `Act`).
  await refused(
    [{ move: { file: 'paths.txt', line: 1, to: 'line_end' } }, { point: { file: 'one.txt', line: 1, text: 'a' } }],
    'invalid_action',
    /^A batch works in one file, but this one names paths\.txt and one\.txt/,
  );
  await refused([{ type: `x${CURSOR_MARKER}` }, { move: { file: 'paths.txt', line: 1, to: 'line_end' } }], 'file_required');
  // A range, pointed at in the same file; the next action at the cursor brings the view back from it
  // (specs/PointFocus.tla, `ActAtCursor`).
  assert.deepEqual(statuses(await played([{ point: { file: 'paths.txt', line: 1, from: 'beta', through: 'alpha' } }])), ['completed']);
  fs.writeFileSync(file('focus.txt'), 'one\ntwo\n');
  await controller.read('focus.txt');
  assert.deepEqual(
    statuses(
      await played([
        { move: { file: 'focus.txt', line: 1, to: 'line_end' } },
        { point: { file: 'focus.txt', line: 2, text: 'two' } },
        { type: `y${CURSOR_MARKER}` },
      ]),
    ),
    ['completed'],
  );
  assert.equal((await vscode.workspace.openTextDocument(file('focus.txt'))).getText(), 'oney\ntwo\n');

  // A selection is replaced by what is typed, and by nothing (specs/Player.tla).
  await controller.read('paths.txt');
  assert.deepEqual(statuses(await played([{ select: { file: 'paths.txt', line: 2, text: 'gamma' } }, { type: `GAMMA${CURSOR_MARKER}` }])), [
    'completed',
  ]);
  assert.deepEqual(statuses(await played([{ select: { file: 'paths.txt', line: 2, text: 'GAMMA' } }, { type: CURSOR_MARKER }])), [
    'completed',
  ]);
  assert.equal((await vscode.workspace.openTextDocument(file('paths.txt'))).getText(), 'alpha beta alpha\n\ndelta beta\n');

  // In the programmer's turn only `say` and `point` play; handing it back shares what they selected (specs/Turns.tla).
  controller.takeTurn();
  // The turn change interrupts; once a report has said so, batches are rehearsed again.
  await controller.listen();
  await refused([{ move: { file: 'paths.txt', line: 1, to: 'line_end' } }, { type: `x${CURSOR_MARKER}` }], 'not_your_turn');
  controller.handBack('over to you', { file: file('paths.txt'), from: { line: 1, column: 1 }, to: { line: 1, column: 6 }, text: 'alpha' });
  const handed = await controller.listen();
  const handback = handed.events.at(-1);
  // A handback that says something carries a receipt, like a message (#117).
  const receipt = handback?.kind === 'turn' ? handback.receipt : undefined;
  assert.ok(receipt !== undefined && receipt > 0, 'the handback has no receipt');
  assert.deepEqual(handback, {
    kind: 'turn',
    to: 'agent',
    message: 'over to you',
    selection: { file: 'paths.txt', from: { line: 1, column: 1 }, to: { line: 1, column: 6 }, text: 'alpha' },
    receipt,
  });

  // In a file with CRLF line ends, typed newlines are CRLF, and the step back into the pair counts them.
  fs.writeFileSync(file('crlf.txt'), 'one\r\ntwo\r\n');
  await controller.read('crlf.txt');
  await played([
    { move: { file: 'crlf.txt', line: 1, to: 'line_end' } },
    { type: ` {\n  ${CURSOR_MARKER}\n}` },
    { type: `x${CURSOR_MARKER}` },
  ]);
  assert.equal((await vscode.workspace.openTextDocument(file('crlf.txt'))).getText(), 'one {\r\n  x\r\n}\r\ntwo\r\n');

  // A change someone else made over the agent's cursor, and over its pointed code, keeps them on their text
  // (specs/Player.tla, `TypeBefore`).
  fs.writeFileSync(file('moved.txt'), 'one\ntwo\nthree\n');
  await controller.read('moved.txt');
  await played([{ move: { file: 'moved.txt', line: 2, at: `t${CURSOR_MARKER}wo` } }, { point: { line: 3, text: 'three' } }]);
  fs.writeFileSync(file('moved.txt'), 'one\nTWO\nTHREE\n');
  await reads(file('moved.txt'), 'one\nTWO\nTHREE\n');
  const rewritten = await controller.step([]);
  assert.ok(
    rewritten.events.some((e) => e.kind === 'edit' && e.by === 'other'),
    JSON.stringify(rewritten),
  );

  // Commands: one that fails fails its batch, after it ran (specs/Actions.tla); the actions after it come back.
  const failing = await played([{ run: 'false' }, { say: 'after' }]);
  assert.deepEqual(failing.batches[0]?.error?.kind, 'command_failed');
  assert.deepEqual(failing.batches[0]?.unplayed, [{ say: 'after' }]);
  // One that outlives its wait runs on in the background, and the panel shows when it ends (specs/RunBox.tla).
  const background = await played([{ run: 'sleep 2', wait: 0.5 }]);
  assert.equal(background.batches[0]?.runs?.[0]?.running, true, JSON.stringify(background));
  await runShown('sleep 2', 'exited');
  // A long output is cut to its tail.
  const long = await played([{ run: 'yes abcdefghij | head -n 3000' }]);
  assert.equal(long.batches[0]?.runs?.[0]?.truncated, true, JSON.stringify(long.batches[0]?.runs));
  // An interrupt while it waits on one leaves it running, and counts it as played (specs/Actions.tla, `StopWhileRunning`).
  await controller.step([{ run: 'sleep 3', wait: 2 }, { say: 'after' }]);
  await sleep(INTO_PAUSE_MS);
  controller.userInterrupt();
  const stopped = await controller.listen();
  assert.deepEqual(statuses(stopped), ['interrupted']);
  assert.deepEqual(stopped.batches[0]?.unplayed, [{ say: 'after' }]);
  // A file deleted by the command can't be shown in the report, which comes back without it.
  fs.writeFileSync(file('gone.txt'), 'a\n');
  await controller.read('gone.txt');
  const gone = await played([
    { move: { file: 'gone.txt', line: 1, to: 'line_end' } },
    { type: `b${CURSOR_MARKER}` },
    { run: 'rm gone.txt' },
  ]);
  assert.deepEqual(statuses(gone), ['completed']);
  assert.equal(gone.batches[0]?.code, undefined);

  // With confirmation on, the programmer decides: declined, run and remembered, and an interrupt while it asks.
  controller.setConfirmCommands(true);
  await controller.step([{ run: 'echo declined' }]);
  controller.decideRun(await runShown('echo declined', 'confirm'), /* run= */ false);
  assert.equal((await controller.step([])).batches[0]?.error?.kind, 'command_declined');
  await controller.step([{ run: 'echo remembered' }]);
  controller.decideRun(await runShown('echo remembered', 'confirm'), /* run= */ true, 'command');
  assert.deepEqual(statuses(await controller.step([])), ['completed']);
  assert.deepEqual(statuses(await played([{ run: 'echo remembered' }])), ['completed']);
  await controller.step([{ run: 'echo asked' }]);
  await runShown('echo asked', 'confirm');
  controller.userInterrupt();
  // Nothing had happened yet, so the batch counts as discarded (specs/Actions.tla, `Stop`).
  assert.deepEqual(statuses(await controller.listen()), ['discarded']);
  await runShown('echo asked', 'declined');

  // CommandApproval: an explicit all grant applies to different commands until this session ends.
  await controller.step([{ run: 'echo approve-all' }]);
  controller.decideRun(await runShown('echo approve-all', 'confirm'), /* run= */ true, 'all');
  assert.deepEqual(statuses(await controller.step([])), ['completed']);
  assert.deepEqual(statuses(await played([{ run: 'echo approved-another' }])), ['completed']);
  assert.equal(
    api.history().some((event) => event.type === 'run' && event.command === 'echo approved-another' && event.phase === 'confirm'),
    false,
  );
  const savedApproval = controller.saved;
  assert.equal(savedApproval?.scene.allowAllCommands, true);
  await controller.end();
  await controller.start('fresh command approvals');
  await controller.step([{ run: 'echo fresh-approval' }]);
  controller.decideRun(await runShown('echo fresh-approval', 'confirm'), /* run= */ false);
  assert.equal((await controller.step([])).batches[0]?.error?.kind, 'command_declined');
  controller.setConfirmCommands(false);

  // An interrupt during the save before a command stops it before it starts (specs/Terminals.tla, `AbortBeforeStart`).
  fs.writeFileSync(file('unstarted.txt'), 'a\n');
  await controller.read('unstarted.txt');
  const saving = vscode.workspace.onWillSaveTextDocument(() => {
    controller.userInterrupt();
  });
  await controller.step([
    { move: { file: 'unstarted.txt', line: 1, to: 'line_end' } },
    { type: `b${CURSOR_MARKER}` },
    { run: 'echo never' },
  ]);
  const unstarted = await controller.listen();
  saving.dispose();
  assert.deepEqual(statuses(unstarted), ['interrupted']);
  await runShown('echo never', 'declined');
  fs.mkdirSync(file('fresh'), { recursive: true });
  await controller.end();
  await controller.start('another folder', file('fresh'));
  // A terminal closed as it opens fails the run, by the error VS Code gives (specs/Terminals.tla, `RejectClosed`).
  // In a folder of its own, so the run opens a new terminal.
  for (const terminal of vscode.window.terminals) {
    terminal.dispose();
  }
  fs.mkdirSync(file('closing'), { recursive: true });
  await controller.end();
  await controller.start('a terminal closed', file('closing'));
  const closing = vscode.window.onDidOpenTerminal((terminal) => {
    terminal.dispose();
  });
  const closed = await played([{ run: 'echo closed' }]);
  closing.dispose();
  assert.match(closed.batches[0]?.error?.message ?? '', /disposed/, JSON.stringify(closed));
  await runShown('echo closed', 'declined');
  await controller.end();
  await controller.start('another folder', file('fresh'));
  // A file outside the session's folder is named by its absolute path.
  await controller.read(file('one.txt'));
  const outside = await played([{ move: { file: file('one.txt'), line: 1, to: 'line_end' } }]);
  assert.equal(outside.cursor?.file ?? outside.batches[0]?.code?.file, file('one.txt'), JSON.stringify(outside));
  await controller.end();
  await controller.start('paths again');

  // A save that fails: the file on disk changed under the agent's edits. Before a command it doesn't run; at the
  // end of a batch the report names it (specs/RunBox.tla, `FailSave`).
  for (const run of [true, false]) {
    fs.writeFileSync(file('unsaved.txt'), 'a\n');
    await reads(file('unsaved.txt'), 'a\n');
    await controller.read('unsaved.txt');
    const changed = vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document.uri.fsPath === file('unsaved.txt') && e.contentChanges.length > 0) {
        changed.dispose();
        fs.writeFileSync(file('unsaved.txt'), 'changed on disk\n');
      }
    });
    const actions: Action[] = [{ move: { file: 'unsaved.txt', line: 1, to: 'line_end' } }, { type: `b${CURSOR_MARKER}` }];
    const report = await played(run ? [...actions, { run: 'true' }] : actions);
    if (run) {
      assert.equal(report.batches[0]?.error?.kind, 'save_failed', JSON.stringify(report));
    } else {
      assert.equal(report.batches[0]?.unsaved?.[0]?.file, 'unsaved.txt', JSON.stringify(report));
    }
    await revert(file('unsaved.txt'));
  }

  // An interrupt in each pause: before a move, before a select, before the first keystroke, and part way
  // through a type, slow and fast (specs/Actions.tla, `StopAtCheck`).
  controller.setSpeed(1);
  fs.writeFileSync(file('pauses.txt'), 'one\ntwo\n');
  await controller.read('pauses.txt');
  await played([{ move: { file: 'pauses.txt', line: 1, to: 'line_end' } }]);
  // A key a second, so the interrupt lands with some of the text after the marker typed and some not.
  const slowKeys = { type: { charMs: MS_PER_KEY, wordStartMs: 0 } };
  const cases: Array<{ timing: object; actions: Action[]; rest?: 'type' | 'type_fast' }> = [
    { timing: { beforeMoveMs: LONG_PAUSE_MS }, actions: [{ move: { line: 2, to: 'line_end' } }] },
    { timing: { beforeSelectMs: LONG_PAUSE_MS }, actions: [{ select: { line: 1, text: 'one' } }] },
    { timing: { type: { charMs: LONG_PAUSE_MS, wordStartMs: LONG_PAUSE_MS } }, actions: [{ type: `x${CURSOR_MARKER}` }] },
    { timing: slowKeys, actions: [{ type: `a${CURSOR_MARKER}${AFTER_MARKER}` }], rest: 'type' },
    { timing: { ...slowKeys, fastFactor: 1 }, actions: [{ type_fast: `a${CURSOR_MARKER}${AFTER_MARKER}` }], rest: 'type_fast' },
  ];
  for (const { timing, actions, rest } of cases) {
    controller.setTiming(timing);
    await controller.read('pauses.txt');
    await controller.step([{ move: { file: 'pauses.txt', line: 1, to: 'line_end' } }, ...actions]);
    await sleep(rest === undefined ? INTO_PAUSE_MS : INTO_TYPING_MS);
    controller.userInterrupt();
    const report = await controller.listen();
    controller.setTiming({});
    if (rest !== undefined) {
      // What is left of it: the marker, then the end of the text after it.
      const [left] = report.batches[0]?.unplayed ?? [];
      const text =
        left === undefined ? undefined : rest === 'type' && 'type' in left ? left.type : 'type_fast' in left ? left.type_fast : undefined;
      assert.ok(typeof text === 'string' && text.startsWith(CURSOR_MARKER), JSON.stringify(report));
      const after = text.slice(CURSOR_MARKER.length);
      assert.ok(after !== '' && after.length < AFTER_MARKER.length && AFTER_MARKER.endsWith(after), JSON.stringify(report));
    } else {
      assert.notEqual(report.batches[0]?.status, 'completed', JSON.stringify(report));
    }
  }

  // Back at the cursor from code pointed at far off, the far move's pause comes first; an interrupt there stops
  // the batch (specs/PointFocus.tla, `ActAtCursor`).
  fs.writeFileSync(file('far.txt'), Array.from({ length: FAR_LINES }, (_, i) => `x${i + 1}\n`).join(''));
  await controller.read('far.txt');
  await played([{ move: { file: 'far.txt', line: 1, to: 'line_end' } }]);
  await played([{ point: { file: 'far.txt', line: FAR_LINES, text: `x${FAR_LINES}` } }]);
  controller.setTiming({ afterMoveFarMs: LONG_PAUSE_MS });
  await controller.step([{ point: { file: 'far.txt', line: FAR_LINES, text: `x${FAR_LINES}` } }, { type: `y${CURSOR_MARKER}` }]);
  await sleep(INTO_PAUSE_MS);
  controller.userInterrupt();
  const farBack = await controller.listen();
  controller.setTiming({});
  assert.notEqual(farBack.batches[0]?.status, 'completed', JSON.stringify(farBack));

  // Code longer than a report shows skips its middle, and keeps the cursor's line.
  controller.setSpeed(20);
  fs.writeFileSync(file('long.txt'), '');
  const longText = Array.from({ length: FAR_LINES }, (_, i) => `line ${i + 1}`).join('\n');
  const longReport = await played([{ move: { file: 'long.txt', line: 1, to: 'line_end' } }, { type_fast: `${longText}${CURSOR_MARKER}` }]);
  const shownLines = longReport.batches[0]?.code?.lines ?? [];
  assert.ok(shownLines.length < FAR_LINES && shownLines.at(-1)?.text.includes(CURSOR_MARKER) === true, JSON.stringify(shownLines));

  // A batch queued behind another, which created a file a document was kept for after it was deleted, follows
  // the file being written again by someone else (specs/Rehearsal.tla, `EditAsOther`).
  fs.writeFileSync(file('recreated.txt'), 'a\n');
  await reads(file('recreated.txt'), 'a\n');
  fs.rmSync(file('recreated.txt'));
  controller.setReadingSpeed(1);
  await controller.step([{ say: Array.from({ length: 10 }, (_, i) => `word${i}`).join(' ') }]);
  const queued = controller.step([{ move: { file: 'recreated.txt', line: 1, to: 'line_end' } }]);
  await sleep(INTO_PAUSE_MS);
  fs.writeFileSync(file('recreated.txt'), 'b\n');
  await reads(file('recreated.txt'), 'b\n');
  const queuedReport = await queued;
  controller.setReadingSpeed(10);
  const followed = await controller.step([]);
  const events = [...queuedReport.events, ...followed.events];
  assert.ok(
    events.some((e) => e.kind === 'edit' && e.file === 'recreated.txt'),
    JSON.stringify(events),
  );
  // It played on the text written again.
  assert.equal(followed.batches.at(-1)?.code?.lines[0]?.text, `b${CURSOR_MARKER}`, JSON.stringify(followed));

  // A delete interrupted while its file comes into view stops before it deletes (specs/Player.tla, `StartDelete`).
  controller.setSpeed(20);
  await controller.read('pauses.txt');
  const beforeDelete = (await vscode.workspace.openTextDocument(file('pauses.txt'))).getText();
  await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(file('one.txt')));
  const show = api.editor.show.bind(api.editor);
  let shows = 0;
  api.editor.show = async (name) => {
    if (++shows === 2) controller.userInterrupt();
    return show(name);
  };
  await controller.step([{ select: { file: 'pauses.txt', line: 1, text: 'one' } }, { delete: true }]);
  const kept = await controller.listen();
  api.editor.show = show;
  assert.notEqual(kept.batches[0]?.status, 'completed', JSON.stringify(kept));
  assert.equal((await vscode.workspace.openTextDocument(file('pauses.txt'))).getText(), beforeDelete);
  await controller.end();
  controller.setSpeed(10);
  controller.setTiming(vscode.workspace.getConfiguration('aiPair').get('timing'));
  console.log('the player: every refusal, every way a run ends, a failed save, and an interrupt in each pause');
}

/** Checks that the real demo explains and ends after a programmer interrupt. */
export async function interruptedDemoPaths(api: Api): Promise<void> {
  const controller = api.controller;
  // A real interrupt immediately after demo admission must make it explain why it stops.
  // The exact method is restored below and called with its original receiver.
  // oxlint-disable-next-line typescript/unbound-method
  const startDemo = controller.start;
  const previousEvents = new Set(api.history());
  let interruptedDemo = false;
  controller.start = async (...args) => {
    const report = await startDemo.apply(controller, args);
    interruptedDemo = true;
    controller.userInterrupt();
    return report;
  };
  try {
    await api.playDemo();
    assert.equal(interruptedDemo, true, 'the demo never started');
    assert.equal(controller.isActive, false, 'the interrupted demo did not end');
    assert.ok(
      api
        .history()
        .some(
          (event) =>
            !previousEvents.has(event) &&
            event.type === 'say' &&
            event.text === "I'm a scripted demo, so I can't adapt to that. Let's stop here.",
        ),
      'the interrupted demo did not explain why it stopped',
    );
  } finally {
    controller.start = startDemo;
  }
}

/** Plays the controller's paths: the programmer's input with and without a session, and calls cut short. */
export async function controllerPaths(api: Api, root: string): Promise<void> {
  const { controller } = api;
  function file(name: string): string {
    return path.join(root, name);
  }
  fs.writeFileSync(file('paths.txt'), PATHS);
  await reads(file('paths.txt'), PATHS);
  fs.mkdirSync(file('folder'), { recursive: true });
  const selection = { file: file('paths.txt'), from: { line: 1, column: 1 }, to: { line: 1, column: 6 }, text: 'alpha' };

  // With no session, the programmer's input goes nowhere, and nothing breaks (specs/Resume.tla).
  assert.equal(controller.isActive, false);
  controller.userMessage('anyone?');
  controller.userInterrupt();
  controller.takeTurn();
  controller.handBack();
  controller.endSession();
  controller.decideRun(0, /* run= */ true);
  await vscode.commands.executeCommand('aiPair.toggleTurn');
  assert.equal(controller.turn, undefined);
  // A session saved by 0.6.10 or earlier holds `null` where nothing was set; it revives all the same.
  const old: unknown = JSON.parse(
    '{"scene":{"turn":"agent","cursor":null,"selection":null,"allowedCommands":[]},"finished":[],"events":[]}',
  );
  assert.ok(isSavedSession(old));
  controller.revive(old);
  assert.equal(controller.isSuspended, true);
  // Reviving again, with one already there, keeps it.
  controller.revive(old);
  controller.endSession();
  assert.equal(controller.isActive, false);

  // The programmer typing outside a session: nothing is recorded.
  const outsideDoc = await vscode.workspace.openTextDocument(file('paths.txt'));
  const typed = new vscode.WorkspaceEdit();
  typed.insert(outsideDoc.uri, new vscode.Position(0, 0), '#');
  await vscode.workspace.applyEdit(typed);
  await revert(file('paths.txt'));

  await controller.start('controller paths');
  // An answer for a run no one is asked about changes nothing.
  controller.decideRun(-1, /* run= */ true);
  await assert.rejects(controller.start('again'), /already active in this window/);
  await assert.rejects(controller.read('folder'));
  // The turn's toggle, as the command and the panel's button give it (specs/Turns.tla, `ChangeTurn`).
  await vscode.commands.executeCommand('aiPair.toggleTurn');
  assert.equal(controller.turn, 'programmer');
  controller.takeTurn();
  await controller.listen();
  await vscode.commands.executeCommand('aiPair.toggleTurn');
  controller.handBack();
  assert.equal(controller.turn, 'agent');
  controller.userMessage('see this', selection);
  const messaged = await controller.listen();
  assert.equal(messaged.events.at(-1)?.kind, 'message');

  // Pauses: a report while paused says why; one reason of two resumed leaves it paused; a point the programmer
  // looked away from stops being what the view follows (specs/PointFocus.tla).
  controller.pause('programmer');
  controller.pause('away');
  controller.userInterrupt();
  const paused = await controller.listen();
  assert.deepEqual(paused.paused?.toSorted(), ['away', 'programmer']);
  controller.resume('programmer');
  assert.equal(controller.isPaused, true);
  controller.resume();
  await controller.read('paths.txt');
  await controller.step([{ point: { file: 'paths.txt', line: 1, text: 'beta' } }]);
  await controller.step([]);
  controller.pause('away');
  controller.resume('away');
  assert.equal(controller.isPaused, false);

  // A batch after one that stopped short must say where the cursor is (#112, specs/Anchor.tla).
  controller.setSpeed(1);
  await controller.step([{ move: { file: 'paths.txt', line: 1, to: 'line_end' } }, { type: `${'z'.repeat(40)}${CURSOR_MARKER}` }]);
  await sleep(INTO_PAUSE_MS * 2);
  controller.userInterrupt();
  await controller.listen();
  controller.setSpeed(20);
  const unanchored = await controller.step([{ type: `x${CURSOR_MARKER}` }]);
  assert.equal(unanchored.rejected?.error.kind, 'unanchored', JSON.stringify(unanchored));
  await revert(file('paths.txt'));

  // A call canceled while it waits its turn never runs; one canceled while its batch is rehearsed ends without
  // blocking; a cancel after the call ended changes nothing (specs/Serialize.tla: `Guard`, `Rehearse`, `Cancel`).
  const first = controller.listen();
  const waiting = new AbortController();
  const second = controller.listen(waiting.signal);
  waiting.abort();
  await assert.rejects(second, /cancel/i);
  controller.userInterrupt();
  await first;
  const rehearsing = new AbortController();
  const getText = api.editor.getText.bind(api.editor);
  // Whatever is still unreported goes first, or the batch would be discarded unrehearsed.
  await controller.step([]);
  await controller.read('paths.txt');
  // The rehearsal reads the file: the cancel comes then.
  api.editor.getText = async (f) => {
    rehearsing.abort();
    return getText(f);
  };
  const cut = controller.step([{ point: { file: 'paths.txt', line: 1, text: 'beta' } }], rehearsing.signal);
  await assert.rejects(cut, /cancel/i);
  api.editor.getText = getText;
  const late = new AbortController();
  controller.userInterrupt();
  await controller.listen(late.signal);
  late.abort();

  // An interrupt during a batch's last save, which a participant holds open, leaves it to complete. A step
  // discarded meanwhile waits for it (#219, specs/Serialize.tla, `DiscardedWaits`); its timer fires first, and
  // that report leaves the session stale until the batch completes (specs/Rehearsal.tla, `EndStale`), so the
  // next step is rehearsed, not discarded.
  await controller.read('paths.txt');
  controller.setTimeouts({ maxBlockMs: SHORT_BLOCK_MS });
  // Set by the participant, so the loop below sees it change.
  const held: { discarded?: Promise<Report> } = {};
  const holding = vscode.workspace.onWillSaveTextDocument((event) => {
    if (held.discarded !== undefined) {
      return;
    }
    controller.userInterrupt();
    held.discarded = controller.step([{ say: 'Again.' }]);
    event.waitUntil(sleep(SAVE_HOLD_MS));
  });
  // The completion trace precedes the asynchronous Facepalm beat; wait for the finished report instead.
  const traces: string[] = [];
  const trace = controller.trace;
  controller.trace = (line) => {
    trace?.(line);
    traces.push(line);
  };
  const started = await controller.step([{ move: { file: 'paths.txt', line: 2, to: 'line_end' } }, { type: `!${CURSOR_MARKER}` }]);
  assert.ok(started.submitted, JSON.stringify({ started, traces }));
  const heldId = started.submitted.id;
  for (let i = 0; i < DEMO_POLLS && held.discarded === undefined; i++) {
    await sleep(POLL_MS);
  }
  holding.dispose();
  assert.ok(held.discarded, 'the batch never saved');
  const timedOut = await held.discarded;
  controller.setTimeouts({ maxBlockMs: defaultConfig.maxBlockMs });
  assert.equal(timedOut.waiting, true, JSON.stringify(timedOut));
  assert.deepEqual(statuses(timedOut), ['discarded']);
  // Still stale while the batch saves: a read shows the editor's text (specs/Rehearsal.tla, `Read`).
  assert.equal((await controller.read('paths.txt')).lines[1]?.text, 'gamma!');
  for (let i = 0; i < DEMO_POLLS && controller.saved?.finished.some((batch) => batch.id === heldId) !== true; i++) {
    await sleep(POLL_MS);
  }
  controller.trace = trace;
  assert.equal(
    controller.saved?.finished.find((batch) => batch.id === heldId)?.status,
    'completed',
    JSON.stringify({ started, timedOut, traces }),
  );
  const rehearsed = await controller.step([{ say: 'Now.' }]);
  assert.deepEqual(statuses(rehearsed), ['completed'], JSON.stringify({ started, timedOut, rehearsed, traces }));
  assert.ok(rehearsed.submitted, JSON.stringify({ started, timedOut, rehearsed, traces }));
  await controller.step([]);
  await revert(file('paths.txt'));

  // A report the agent never took, put back after its session closed: the next call takes it, and closes the
  // session again (#60, specs/Controller.tla, `Restore`).
  const ended = await controller.end();
  assert.ok(ended.sessionId !== undefined && ended.sessionId !== '', 'the ended report has no session origin');
  controller.restore({ sessionId: ended.sessionId, batches: [], events: [{ kind: 'interrupt' }], turn: 'agent' });
  assert.deepEqual((await controller.listen()).events, [{ kind: 'interrupt' }]);
  assert.equal(controller.isActive, false);
  // With nothing closed to take it, it goes nowhere.
  controller.disconnect();
  controller.restore({ sessionId: ended.sessionId, batches: [], events: [{ kind: 'interrupt' }], turn: 'agent' });
  assert.equal(controller.isActive, false);

  // An edit restored with its report comes again with its diff; a rejection restored is held for the next report.
  const restoredStart = await controller.start('restored');
  assert.ok(restoredStart.sessionId !== undefined && restoredStart.sessionId !== '', 'the restored session has no origin');
  controller.restore({
    sessionId: restoredStart.sessionId,
    batches: [],
    events: [
      { kind: 'edit', file: 'paths.txt', diff: '@@ -1 +1 @@', by: 'other', omitted: 2 },
      { kind: 'edit', file: 'one.txt', diff: '@@ -1 +1 @@', by: 'programmer' },
    ],
    turn: 'agent',
    rejected: { index: 1, action: { say: 'x' }, error: { kind: 'invalid_action', message: 'No.' } },
  });
  const again = await controller.listen();
  assert.deepEqual(again.events, [
    { kind: 'edit', file: 'paths.txt', diff: '@@ -1 +1 @@', by: 'other', omitted: 2 },
    { kind: 'edit', file: 'one.txt', diff: '@@ -1 +1 @@', by: 'programmer' },
  ]);
  assert.equal(again.rejected?.error.message, 'No.');
  // A change someone else made and undid, to a file no batch edits, isn't reported.
  fs.writeFileSync(file('undone-other.txt'), 'a\n');
  await reads(file('undone-other.txt'), 'a\n');
  fs.writeFileSync(file('undone-other.txt'), 'ba\n');
  await reads(file('undone-other.txt'), 'ba\n');
  fs.writeFileSync(file('undone-other.txt'), 'a\n');
  await reads(file('undone-other.txt'), 'a\n');
  controller.userInterrupt();
  const quiet = await controller.listen();
  assert.ok(!quiet.events.some((e) => e.kind === 'edit' && e.file === 'undone-other.txt'), JSON.stringify(quiet));

  // The programmer ending a session while it is suspended mid-batch: the batch stops there (specs/Resume.tla).
  controller.setSpeed(1);
  await controller.read('paths.txt');
  await controller.step([{ move: { file: 'paths.txt', line: 1, to: 'line_end' } }, { type: `${'w'.repeat(40)}${CURSOR_MARKER}` }]);
  await sleep(INTO_PAUSE_MS * 2);
  controller.disconnect();
  controller.endSession();
  assert.equal(controller.isActive, false);
  controller.setSpeed(10);
  await revert(file('paths.txt'));
  // An ended session the agent's relay then leaves is closed (specs/Bridge.tla, `CloseEnded`).
  await controller.start('ended, then left');
  controller.endSession();
  controller.disconnect();
  assert.equal(controller.isActive, false);
  console.log('the controller: input without a session, the turn, pauses, canceled calls, restored reports');
}

/**
 * Plays what the extension wires up that the test can drive: its commands, its settings, and the passage the
 * calibration takes. Last, since it leaves a calibration armed.
 */
export async function extensionPaths(api: Api, root: string): Promise<void> {
  const { controller } = api;
  const settings = vscode.workspace.getConfiguration('aiPair');
  const global = vscode.ConfigurationTarget.Global;
  fs.writeFileSync(path.join(root, 'paths.txt'), PATHS);
  await reads(path.join(root, 'paths.txt'), PATHS);

  // With no session, nothing is saved.
  await sleep(SAVE_SETTLE_MS);
  assert.equal(api.saved(), undefined);

  // The playback's settings, changed, reach the controller and the editor.
  await settings.update('speed', 2, global);
  await settings.update('readingSpeed', 2, global);
  await settings.update('agentName', 'Pal', global);
  await settings.update('agentName', undefined, global);

  // The programmer selecting code: the panel offers to send it with a reply.
  const selecting = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(path.join(root, 'paths.txt')));
  selecting.selection = new vscode.Selection(0, 0, 0, 'alpha'.length);
  await sleep(POLL_MS);
  selecting.selection = new vscode.Selection(0, 0, 0, 0);

  // The commands, with a session.
  await controller.start('commands');
  await vscode.commands.executeCommand('aiPair.togglePause');
  assert.equal(controller.isPaused, true);
  await vscode.commands.executeCommand('aiPair.togglePause');
  assert.equal(controller.isPaused, false);
  await vscode.commands.executeCommand('aiPair.interrupt');
  assert.equal((await controller.listen()).events.at(-1)?.kind, 'interrupt');
  await vscode.commands.executeCommand('aiPair.focusReply');
  await vscode.commands.executeCommand('aiPair.askAboutSelection');
  await vscode.commands.executeCommand('aiPair.endSession');
  assert.equal(controller.isActive, false);

  // The demo, from its command, at speed.
  // The setting goes up to 4; the controller takes any speed.
  controller.setSpeed(SPEED_DEMO);
  await vscode.commands.executeCommand('aiPair.playDemo');
  for (let i = 0; i < DEMO_POLLS && !controller.isActive; i++) {
    await sleep(POLL_MS);
  }
  for (let i = 0; i < DEMO_POLLS && controller.isActive; i++) {
    await sleep(POLL_MS);
  }
  assert.equal(controller.isActive, false, 'the demo is still playing');

  await interruptedDemoPaths(api);
  await settings.update('speed', undefined, global);
  await settings.update('readingSpeed', undefined, global);

  // The calibration's passage, from the setting (#109): none set, then each form it may take. The first arms the
  // calibration; the rest find it under way, and an agent's passage does too.
  const passages: unknown[] = [
    undefined,
    'not an object',
    { text: '  ' },
    { title: 5, text: 'Some words to read.' },
    { title: 'Mine', text: 'Some words to read.', notice: 'From me.' },
  ];
  for (const passage of passages) {
    await settings.update('calibrationPassage', passage, global);
    await vscode.commands.executeCommand('aiPair.calibrate');
  }
  await settings.update('calibrationPassage', undefined, global);
  const link = new EditorLink(root, discoveryDir());
  await link.call('start', { task: 'calibrate while one runs', cwd: root });
  await assert.rejects(link.call('calibrate', { title: 'Agent', file: 'paths.txt' }), /already under way/);
  await link.call('end', {});
  link.close();
  console.log('the extension: its commands, its settings, and the passage a calibration takes');
}

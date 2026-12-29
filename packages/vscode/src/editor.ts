// The EditorPort for VS Code: documents, edits, the agent cursor, follow mode.

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { DIAGNOSTIC_SNAPSHOT_WARNING, LABEL_SEPARATOR } from '@ai-pair/core/constants';
import {
  MissingFile,
  samePath,
  withinFolder,
  type ActiveFileSave,
  type AgentState,
  type Change,
  type CommandDiagnostic,
  type CommandOutcome,
  type Controller,
  type CursorView,
  type DiagnosticCheck,
  type EditorDiagnostic,
  type EditOptions,
  type EditorPort,
  type Focus,
  type Ref,
  type RunOptions,
  type SharedSelection,
} from '@ai-pair/core';
import { timings } from './timings';
import { comfortable, glideTop, isOwnEdit, landing, row, viewport, type Lines } from './view';
import { PairTerminals } from './terminal';
import { pythonDiagnostic } from './python_diagnostics';

interface OwnEdit {
  offset: number;
  deleteLength: number;
  text: string;
}

/** A place follow mode keeps in view. */
interface Target {
  file: string;
  offset: number;
}

/** States in which the programmer's view follows the agent cursor. */
const FOLLOWING: ReadonlySet<AgentState> = new Set(['typing', 'read', 'thinking', 'absent', 'listening']);

/** VS Code's default for `editor.stickyScroll.maxLineCount`. */
const STICKY_LINES = 5;
/** The cursor's opacity in each state. */
const DIM = 0.6;
const FAINT = 0.45;
const SOFT = 0.8;

/** A shared selection is cut off here; the agent can `read` the rest. */
const MAX_EXCERPT = 8000;
/** Bounds diagnostics sent in a report. */
const MAX_DIAGNOSTICS = 50;
const MAX_DIAGNOSTIC_MESSAGE = 1000;

function cursorDecoration(color: string, style: string, opacity: number) {
  return vscode.window.createTextEditorDecorationType({
    before: {
      contentText: '\u200B',
      textDecoration: `none; position: relative; border-left: 2px ${style} ${color}; margin-left: -1px; margin-right: -1px; opacity: ${opacity};`,
    },
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
}

/** Makes the label's decoration. `color` and `foreground`: the label's background and its text, a pair of theme colors. */
function labelDecoration(text: string, color: string, foreground: string, opacity: number) {
  return vscode.window.createTextEditorDecorationType({
    before: {
      contentText: text,
      textDecoration: `none; position: absolute; transform: translateY(-105%); z-index: 10; pointer-events: none; padding: 0 4px; border-radius: 3px; font-size: 0.75em; line-height: 1.35; white-space: nowrap; background-color: ${color}; color: ${foreground}; opacity: ${opacity};`,
    },
  });
}

/** Returns the visible ranges, by their lines. */
function lines(ranges: readonly vscode.Range[]): Lines[] {
  return ranges.map((r) => ({ start: r.start.line, end: r.end.line }));
}

const CURSOR = 'var(--vscode-aiPair-cursor)';
const READ = 'var(--vscode-aiPair-cursorRead)';
const CURSOR_TEXT = 'var(--vscode-aiPair-cursorForeground)';
const READ_TEXT = 'var(--vscode-aiPair-cursorReadForeground)';

/** The controller's editor, over VS Code's API: documents, cursors, decorations, scrolling, and saves. */
export class VsCodeEditor implements EditorPort, vscode.Disposable {
  /** Reads current VS Code errors and checks Python syntax without executing the source. */
  async diagnostics(file: string): Promise<DiagnosticCheck> {
    const diagnostics: EditorDiagnostic[] = [];
    const warnings = [DIAGNOSTIC_SNAPSHOT_WARNING];
    const seen = new Set<string>();
    function add(item: EditorDiagnostic): void {
      const bounded = { ...item, message: item.message.slice(0, MAX_DIAGNOSTIC_MESSAGE) };
      const key = JSON.stringify(bounded);
      if (!seen.has(key) && diagnostics.length < MAX_DIAGNOSTICS) {
        seen.add(key);
        diagnostics.push(bounded);
      }
    }
    try {
      for (const item of vscode.languages.getDiagnostics(vscode.Uri.file(file))) {
        if (item.severity === vscode.DiagnosticSeverity.Error) {
          add({
            line: item.range.start.line + 1,
            endLine: item.range.end.line + 1,
            message: item.message,
            ...(item.source === undefined ? {} : { source: item.source.slice(0, MAX_DIAGNOSTIC_MESSAGE) }),
          });
        }
      }
    } catch {
      warnings.push('VS Code diagnostics could not be read.');
    }
    if (file.toLowerCase().endsWith('.py')) {
      warnings.push('Python syntax check uses system python3, which may differ from the project interpreter.');
      try {
        const text = await this.getText(file);
        const checked = await pythonDiagnostic(text);
        if ((await this.getText(file)) !== text) {
          warnings.push('Python syntax check discarded because the file changed while it ran.');
        } else {
          if (checked.diagnostic !== undefined) add(checked.diagnostic);
          if (checked.warning !== undefined) warnings.push(checked.warning);
        }
      } catch {
        warnings.push('Python syntax check unavailable because the file could not be read.');
      }
    }
    return { diagnostics, warnings };
  }
  /** The programmer's selection changed: what the panel offers to send along with a reply. */
  onSelection?: (ref: Ref | undefined) => void;
  private lastEditor?: vscode.TextEditor;
  private lastSelectionKey = '';
  private readonly terminals: PairTerminals;
  private readonly mirror = new Map<string, string>();
  private readonly own = new Map<string, OwnEdit[]>();
  /** Called with a file the editor writes on disk itself, and its text: `show` creating it (#15). */
  wrote?: (file: string, text: string) => void;
  /** Files we're saving: changes to them meanwhile are by save participants, like format on save. */
  private readonly saving = new Set<string>();
  private cursor: CursorView | undefined = undefined;
  private state: AgentState = 'thinking';
  private point: { file: string; start: number; end: number } | undefined = undefined;
  private codeReading: { file: string; start: number; end: number } | undefined = undefined;
  private focus: Focus = 'cursor';
  private pulse?: ReturnType<typeof setInterval>;
  private pulseOn = true;
  private selfNavUntil = 0;
  /** Our shows in progress: view changes meanwhile are ours, however long VS Code takes (#56). */
  private showing = 0;
  private revealGeneration = 0;
  /**
   * How many lines each editor group's viewport shows, as last seen without a document's end in view,
   * or measured. A zoom or a resize since, with a document's end in view, goes unnoticed.
   */
  private readonly viewportLines = new Map<vscode.ViewColumn | undefined, number>();
  /** Our own scroll is under way: until it finishes, the visible ranges are the ones from before it. */
  private scrolling = false;
  /** A scroll stopped short, as the state stopped following: a command ran (specs/Scroll.tla). */
  private cut = false;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly cursorTypes: Map<string, vscode.TextEditorDecorationType>;
  private labelTypes = new Map<string, vscode.TextEditorDecorationType>();
  private readonly selectionType = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('aiPair.selectionBackground'),
  });
  private readonly pointType = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('aiPair.pointBackground'),
    border: '1px solid',
    borderColor: new vscode.ThemeColor('aiPair.pointBorder'),
    borderRadius: '2px',
  });

  constructor(
    private readonly root: string,
    agentName: string,
    /** The controller, made after the editor: read once the programmer edits or looks away, or the view scrolls. */
    private readonly controller: () => Controller,
    showTerminalsAutomatically: () => boolean,
    onDiagnostic?: (event: CommandDiagnostic) => void,
  ) {
    this.terminals = new PairTerminals(showTerminalsAutomatically, onDiagnostic);
    this.cursorTypes = new Map([
      ['typing', cursorDecoration(CURSOR, 'solid', /* opacity= */ 1)],
      ['read', cursorDecoration(READ, 'solid', /* opacity= */ 1)],
      ['readDim', cursorDecoration(CURSOR, 'solid', /* opacity= */ DIM)],
      ['thinking', cursorDecoration(CURSOR, 'solid', /* opacity= */ FAINT)],
      ['running', cursorDecoration(CURSOR, 'solid', /* opacity= */ DIM)],
      ['paused', cursorDecoration(CURSOR, 'dashed', /* opacity= */ DIM)],
      ['listening', cursorDecoration(CURSOR, 'dotted', /* opacity= */ SOFT)],
      ['navigator', cursorDecoration(CURSOR, 'dotted', /* opacity= */ SOFT)],
    ]);
    this.setAgentName(agentName);
    for (const doc of vscode.workspace.textDocuments) {
      this.track(doc);
    }
    this.disposables.push(
      vscode.workspace.onDidOpenTextDocument((doc) => {
        this.track(doc);
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        this.mirror.delete(doc.uri.fsPath);
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        this.onChange(e);
      }),
      vscode.window.onDidChangeActiveTextEditor((e) => {
        this.onActiveEditor(e);
      }),
      vscode.window.onDidChangeTextEditorVisibleRanges((e) => {
        this.onScroll(e);
      }),
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        for (const editor of editors) {
          this.viewport(editor);
        }
        this.redraw();
      }),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        this.onSelectionChange(e.textEditor);
      }),
      this.terminals,
    );
    this.lastEditor = vscode.window.activeTextEditor;
  }

  setAgentName(name: string): void {
    for (const t of this.labelTypes.values()) {
      t.dispose();
    }
    this.labelTypes = new Map([
      ['typing', labelDecoration(name, CURSOR, CURSOR_TEXT, /* opacity= */ 1)],
      ['read', labelDecoration(name, READ, READ_TEXT, /* opacity= */ 1)],
      ['readDim', labelDecoration(name, CURSOR, CURSOR_TEXT, /* opacity= */ 1)],
      ['thinking', labelDecoration(name, CURSOR, CURSOR_TEXT, /* opacity= */ DIM)],
      ['running', labelDecoration(`${name}${LABEL_SEPARATOR}running`, CURSOR, CURSOR_TEXT, /* opacity= */ SOFT)],
      ['paused', labelDecoration(`${name}${LABEL_SEPARATOR}paused`, CURSOR, CURSOR_TEXT, /* opacity= */ SOFT)],
      ['listening', labelDecoration(`${name}${LABEL_SEPARATOR}listening`, CURSOR, CURSOR_TEXT, /* opacity= */ SOFT)],
      ['navigator', labelDecoration(`${name}${LABEL_SEPARATOR}your turn`, CURSOR, CURSOR_TEXT, /* opacity= */ SOFT)],
    ]);
    this.redraw();
  }

  // ---- EditorPort ----------------------------------------------------------

  /** Resolves `file` spelled the way VS Code spells it: an open document's path, else a workspace folder's. */
  resolvePath(file: string): string {
    const resolved = vscode.Uri.file(path.resolve(this.root, file)).fsPath;
    const open = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && samePath(d.uri.fsPath, resolved));
    if (open) return open.uri.fsPath;
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const inside = withinFolder(folder.uri.fsPath, resolved);
      if (inside !== undefined) return inside;
    }
    return resolved;
  }

  displayPath(file: string): string {
    const inside = withinFolder(this.root, file);
    return inside === undefined ? file : path.relative(this.root, inside);
  }

  async getText(file: string): Promise<string> {
    return (await this.document(file)).getText();
  }

  async eol(file: string): Promise<string> {
    return (await this.document(file)).eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
  }

  isDirty(file: string): Promise<boolean> {
    return Promise.resolve(this.openDocument(file)?.isDirty ?? false);
  }

  async show(file: string): Promise<void> {
    const uri = vscode.Uri.file(file);
    await this.create(file);
    // A file already in a visible editor: no navigation, no window (specs/FollowMode.tla, `ShowVisible`).
    if (this.visibleEditor(file)) return;
    // The change of active editor comes before showTextDocument's reply, however long that takes
    // (specs/FollowMode.tla, `StartShow` with `HoldWhileShowing`, then `ShowFile`).
    this.showing++;
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc, {
        preview: false,
        preserveFocus: true,
        viewColumn: vscode.window.activeTextEditor?.viewColumn,
      });
    } finally {
      // specs/FollowMode.tla, `ShowResolves`: the held window gets its `selfNavMs` from now (`WindowExpires`).
      this.showing--;
      this.selfNav();
    }
  }

  async edit(file: string, offset: number, deleteLength: number, text: string, options: EditOptions): Promise<void> {
    const editor = this.visibleEditor(file);
    const entry: OwnEdit = { offset, deleteLength, text };
    const pending = this.own.get(file) ?? [];
    this.own.set(file, pending);
    // specs/EditorAdapter.tla, `EditAsAgent`: the entry is in `own` before VS Code applies the edit.
    pending.push(entry);
    try {
      if (editor) {
        const doc = editor.document;
        const range = new vscode.Range(doc.positionAt(offset), doc.positionAt(offset + deleteLength));
        const applied = await editor.edit((b) => {
          b.replace(range, text);
        }, options);
        // specs/EditorAdapter.tla, `RejectEdit`: a refused edit sends no event; `finally` drops its entry.
        if (!applied) throw new Error('The edit was rejected.');
      } else {
        // Not visible (e.g. the programmer looked away): no control over undo stops. An edit is to the
        // document VS Code holds, if any, even one whose file is gone: `create` empties that one.
        const doc = this.openDocument(file) ?? (await this.document(file));
        const range = new vscode.Range(doc.positionAt(offset), doc.positionAt(offset + deleteLength));
        const edit = new vscode.WorkspaceEdit();
        edit.replace(doc.uri, range, text);
        if (!(await vscode.workspace.applyEdit(edit))) throw new Error('The edit was rejected.');
      }
    } finally {
      // specs/EditorAdapter.tla, `ResolveEdit`: the entry goes, if its event didn't take it.
      const i = pending.indexOf(entry);
      if (i !== -1) pending.splice(i, 1);
    }
  }

  async save(file: string): Promise<void> {
    const doc = this.openDocument(file);
    if (doc?.isDirty !== true) return;
    await this.saveDocument(doc);
  }

  /** Saves the workspace document active when playback reaches the save action. */
  async saveActiveFile(): Promise<ActiveFileSave> {
    const doc = vscode.window.activeTextEditor?.document;
    if (doc === undefined || doc.uri.scheme !== 'file' || !this.inWorkspace(doc.uri.fsPath)) return { saved: false };
    try {
      if (doc.isDirty) await this.saveDocument(doc);
      return { saved: true };
    } catch {
      return { saved: false, file: doc.uri.fsPath };
    }
  }

  private async saveDocument(doc: vscode.TextDocument): Promise<void> {
    const file = doc.uri.fsPath;
    // First a round trip to the main thread: its answer comes after every change event VS Code sent
    // before it, so a change made before this save is handled before `saving` says otherwise (#40):
    // specs/EditorAdapter.tla, `StartSave`.
    await vscode.workspace.fs.stat(doc.uri);
    this.saving.add(file);
    try {
      // The save participants run (specs/EditorAdapter.tla, `RunParticipant`, `FinishParticipants`), then the file is written.
      // A save that fails, say because the file on disk is newer, resolves to false instead of throwing.
      if (!(await doc.save())) throw new Error("the editor didn't save it; the file on disk may have changed");
    } finally {
      // specs/EditorAdapter.tla, `FinishSave`: save() resolves after every change event before it.
      this.saving.delete(file);
    }
  }

  renderCursor(cursor: CursorView | undefined, state: AgentState, focus: Focus): void {
    const previous = this.cursor?.file;
    if (previous !== undefined && previous !== cursor?.file && !this.inWorkspace(previous)) this.mirror.delete(previous);
    this.cursor = cursor;
    if (cursor !== undefined && previous !== cursor.file) {
      const doc = this.openDocument(cursor.file);
      if (doc !== undefined) this.track(doc);
    }
    this.focus = focus;
    const changed = state !== this.state;
    if (changed) {
      this.state = state;
      this.updatePulse();
    }
    this.redraw();
    if (!changed) return;
    // A scroll a command cut short goes on once it's done; a pause's end reveals the target anyway,
    // and the programmer's turn is theirs to look where they like. specs/Scroll.tla: leaving the
    // following states is `Leave`, and coming back `Follow`.
    if (state === 'navigator') {
      this.cut = false;
    } else if (this.cut && FOLLOWING.has(state)) {
      this.cut = false;
      this.follow();
    }
  }

  renderPoint(point: { file: string; start: number; end: number } | undefined): void {
    this.point = point;
    this.redraw();
  }

  /** Highlights the inserted group with the existing theme-aware point decoration. */
  renderCodeReading(range: { file: string; start: number; end: number } | undefined): void {
    this.codeReading = range;
    this.redraw();
  }

  /** Focuses and centers the agent cursor without changing the follow target. */
  revealCursor(): void {
    const generation = ++this.revealGeneration;
    if (this.cursor === undefined) return;
    // specs/RevealCursor.tla, `Show`: navigation preserves playback and turn.
    this.showing++;
    void (async () => {
      while (this.cursor !== undefined) {
        const file = this.cursor.file;
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
        if (generation !== this.revealGeneration || this.cursor === undefined) return;
        if (this.cursor.file !== file) continue;
        const editor = await vscode.window.showTextDocument(document, {
          preview: false,
          preserveFocus: false,
          viewColumn: this.visibleEditor(file)?.viewColumn ?? vscode.window.activeTextEditor?.viewColumn,
        });
        if (generation !== this.revealGeneration || this.cursor === undefined) return;
        if (this.cursor.file !== file) continue;
        const position = document.positionAt(this.cursor.offset);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
        return;
      }
    })()
      .catch(() => {
        if (generation === this.revealGeneration) {
          void vscode.window.showErrorMessage('Could not reveal the agent cursor.');
        }
      })
      .finally(() => {
        this.showing--;
        this.selfNav();
      });
  }

  reveal(): void {
    // specs/Scroll.tla, `Follow`: a pause ends in `resume`, which reveals the target.
    const target = this.target();
    if (target) {
      void this.show(target.file).then(() => {
        this.follow();
      });
    }
  }

  follow(): void {
    // specs/Scroll.tla, `Move`: the player calls this once an action moves the target.
    const target = this.target();
    if (target && FOLLOWING.has(this.state)) this.keepInView(target);
  }

  runCommand(command: string, options: RunOptions): Promise<CommandOutcome> {
    return this.terminals.run(command, options);
  }

  /** Reveals the owned terminal associated with a command, if still available. */
  showTerminal(id: number): boolean {
    return this.terminals.showTerminal(id);
  }

  /** Cleans up idle owned terminals at the end of a session. */
  cleanupIdleTerminals(): void {
    this.terminals.cleanupIdle();
  }

  // ---- The programmer's selection ------------------------------------------

  /** Returns the native active caret for a workspace or current agent cursor file. */
  programmerCursor(): { file: string; line: number; column: number } | undefined {
    const editor = vscode.window.activeTextEditor;
    if (editor === undefined || editor.document.uri.scheme !== 'file') return undefined;
    const file = editor.document.uri.fsPath;
    if (!this.inWorkspace(file) && file !== this.cursor?.file) return undefined;
    const position = editor.selection.active;
    return { file, line: position.line + 1, column: position.character + 1 };
  }

  /** Returns what the programmer has selected in a workspace file, if anything. */
  programmerSelection(): SharedSelection | undefined {
    const editor = this.lastEditor;
    if (!editor || !vscode.window.visibleTextEditors.includes(editor)) return undefined;
    const doc = editor.document;
    const sel = editor.selection;
    if (doc.uri.scheme !== 'file' || !this.inWorkspace(doc.uri.fsPath) || sel.isEmpty) return undefined;
    const text = doc.getText(sel);
    const excerpt: SharedSelection = {
      file: doc.uri.fsPath,
      from: { line: sel.start.line + 1, column: sel.start.character + 1 },
      to: { line: sel.end.line + 1, column: sel.end.character + 1 },
      text: text.length > MAX_EXCERPT ? text.slice(0, MAX_EXCERPT) : text,
    };
    if (text.length > MAX_EXCERPT) excerpt.truncated = true;
    return excerpt;
  }

  selectionRef(): Ref | undefined {
    const s = this.programmerSelection();
    return s && { file: this.displayPath(s.file), line: s.from.line, endLine: s.to.line };
  }

  private onSelectionChange(editor: vscode.TextEditor): void {
    if (editor.document.uri.scheme !== 'file') return;
    this.lastEditor = editor;
    // The agent's typing shifts the programmer's selection on every keystroke; only real changes count.
    const ref = this.selectionRef();
    const key = ref ? `${ref.file}:${ref.line}:${ref.endLine}` : '';
    if (key === this.lastSelectionKey) return;
    this.lastSelectionKey = key;
    this.onSelection?.(ref);
  }

  // ---- Programmer activity -------------------------------------------------

  /** Mirrors the text of a workspace file's document: what a change to it is a change from. */
  private track(doc: vscode.TextDocument): void {
    if (doc.uri.scheme === 'file' && (this.inWorkspace(doc.uri.fsPath) || doc.uri.fsPath === this.cursor?.file)) {
      this.mirror.set(doc.uri.fsPath, doc.getText());
    }
  }

  private onChange(event: vscode.TextDocumentChangeEvent): void {
    const doc = event.document;
    if (doc.uri.scheme !== 'file' || event.contentChanges.length === 0) return;
    const file = doc.uri.fsPath;
    // Only workspace files and the current agent cursor file are mirrored.
    const before = this.mirror.get(file);
    if (before === undefined) return;
    const after = doc.getText();
    this.mirror.set(file, after);

    // Applied from the highest offset down, each change leaves the offsets below it valid.
    const changes: Change[] = event.contentChanges
      .toSorted((a, b) => b.rangeOffset - a.rangeOffset)
      .map((c) => ({ offset: c.rangeOffset, deleteLength: c.rangeLength, text: c.text }));

    // specs/EditorAdapter.tla, `Handle`: the agent's edit in flight, or else `byProgrammer` decides.
    const pending = this.own.get(file);
    if (pending && isOwnEdit(changes, pending[0])) {
      pending.shift();
      return;
    }

    if (this.byProgrammer(event, after)) {
      const autoTakeTurn: unknown = vscode.workspace.getConfiguration('aiPair').get('autoTakeTurnOnEdit');
      if (autoTakeTurn === true && vscode.window.activeTextEditor?.document === doc && event.reason === undefined && before !== after) {
        this.controller().userEdit(file, before, after, changes, /* autoTakeTurn= */ true);
      } else {
        this.controller().userEdit(file, before, after, changes);
      }
    } else {
      this.controller().otherEdit(file, before, after, changes);
    }
  }

  /**
   * Decides whether a change is the programmer's. VS Code doesn't say who made it, but two kinds aren't theirs. Edits by save
   * participants (format on save, trimming whitespace) while we save; those of the programmer's own
   * saves arrive before any event says a save has begun, so they count as theirs. And a reload from
   * disk: it leaves a clean document (`isDirty` is still as it was before the change) reading
   * exactly what's on disk, which typing into a clean document never does. Anything unsure counts as
   * the programmer's, so it interrupts.
   */
  private byProgrammer(e: vscode.TextDocumentChangeEvent, after: string): boolean {
    const file = e.document.uri.fsPath;
    if (this.saving.has(file)) return false;
    if (e.reason !== undefined || e.document.isDirty) return true;
    try {
      return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') !== after;
    } catch {
      return true;
    }
  }

  // Looking away from what the view follows pauses playback: the cursor, or the code it points at.

  private onActiveEditor(editor: vscode.TextEditor | undefined): void {
    // specs/PointFocus.tla: away from the target is `LookAway`; no editor at all (`CloseTab`) pauses nothing.
    // specs/ScrollPause.tla, SwitchFile: this pause is independent of the scroll preference.
    // specs/FollowMode.tla, `HandleEditorChange`: a change during our own navigation pauses nothing; one later is `LookAway`.
    if (editor?.document.uri.scheme === 'file') this.onSelectionChange(editor);
    const target = this.target();
    if (!editor || this.navigating() || !target || !FOLLOWING.has(this.state)) return;
    if (editor.document.uri.fsPath !== target.file) this.controller().pause('away');
  }

  private onScroll(e: vscode.TextEditorVisibleRangesChangeEvent): void {
    this.viewport(e.textEditor);
    const target = this.target();
    if (this.navigating() || !target || !FOLLOWING.has(this.state)) return;
    if (e.textEditor.document.uri.fsPath !== target.file) return;
    // specs/ScrollPause.tla, Scroll: use the current preference for each viewport change.
    const pauseOnScroll: unknown = vscode.workspace.getConfiguration('aiPair').get('pauseOnScroll');
    if (pauseOnScroll === false) return;
    const line = e.textEditor.document.positionAt(target.offset).line;
    const visible = e.visibleRanges.some((r) => r.start.line <= line && line <= r.end.line);
    if (!visible) this.controller().pause('away');
  }

  // ---- Rendering -----------------------------------------------------------

  /** Returns what follow mode keeps in view: the agent cursor, or the start of the code it points at. */
  private target(): Target | undefined {
    // specs/PlaybackAnchor.tla, ReadingTargetsGroup: follow the group being read.
    if (this.codeReading) return { file: this.codeReading.file, offset: this.codeReading.start };
    if (this.focus === 'point' && this.point) return { file: this.point.file, offset: this.point.start };
    return this.cursor;
  }

  /**
   * Keeps the target out of the viewport's top and bottom quarters: from there, or from out of view,
   * scrolls it to a third of the way down. At the top of a file it may have to sit higher.
   */
  private keepInView(target: Target): void {
    if (this.scrolling) return;
    const editor = this.visibleEditor(target.file);
    const view = editor && this.viewport(editor);
    if (!editor || !view) return;
    const line = editor.document.positionAt(target.offset).line;
    const at = row(lines(editor.visibleRanges), line);
    const { height } = view;
    // Not knowing the height, at a document's end, the target is in view: everything to the end is.
    if (height === undefined ? at >= 0 : comfortable(at, height)) return;
    if (height !== undefined && this.landing(editor, line, height) === view.top) return;
    // At a document's end, the height may be out of date, so measure it on the way.
    const measure = view.atEnd && this.scrollsBeyondEnd(editor);
    void this.scroll(editor, line, view.top, measure ? undefined : (height ?? view.rows));
  }

  /**
   * Scrolls the target to a third of the way down. Without `height`, first to the middle, which VS
   * Code can do knowing its viewport, so the lines above it are half of the viewport's; then on, from
   * where the target is by then. Afterwards, catches up with the target if it moved to another line
   * meanwhile. Only then: a landing the editor can't reach would otherwise be tried again and again.
   * specs/Scroll.tla, `Glide`. `from` is the view's top line as it starts.
   */
  private async scroll(editor: vscode.TextEditor, line: number, from: number, height?: number): Promise<void> {
    this.scrolling = true;
    try {
      if (height === undefined) {
        await this.revealLine(editor, line, vscode.TextEditorRevealType.InCenter);
        // Near a document's start, the middle is out of reach and the view stays at its top.
        if (editor.visibleRanges[0] && editor.visibleRanges[0].start.line > 0) {
          height = 2 * row(lines(editor.visibleRanges), line);
          this.viewportLines.set(editor.viewColumn, height);
        }
        const target = this.target();
        if (!FOLLOWING.has(this.state)) this.cut = true;
        if (height === undefined || target?.file !== editor.document.uri.fsPath || !FOLLOWING.has(this.state)) return;
        line = editor.document.positionAt(target.offset).line;
      }
      await this.glide(editor, from, this.landing(editor, line, height), height);
    } finally {
      this.scrolling = false;
    }
    const target = this.target();
    if (target?.file !== editor.document.uri.fsPath || editor.document.positionAt(target.offset).line !== line) this.follow();
  }

  /**
   * Scrolls the view's top line from `from` to `to`, easing out over the controller's `glideMs`, a
   * line at a time: the API scrolls by lines. With `editor.smoothScrolling`, VS Code animates the
   * scroll itself, at its own pace.
   */
  private async glide(editor: vscode.TextEditor, from: number, to: number, height: number): Promise<void> {
    const smooth = vscode.workspace.getConfiguration('editor', editor.document).get('smoothScrolling', false);
    const duration = this.controller().glideMs(Math.abs(to - from));
    if (smooth) return this.revealTop(editor, to, height);
    // Back from the middle, if measuring went there, before anyone sees it.
    if (editor.visibleRanges[0]?.start.line !== from) await this.revealTop(editor, from, height);
    const started = Date.now();
    let top = from;
    // specs/Scroll.tla, `Glide`: each frame nearer the landing, until the state stops following.
    while (top !== to) {
      await new Promise((resolve) => {
        setTimeout(resolve, timings.frameMs);
      });
      if (!FOLLOWING.has(this.state)) {
        this.cut = true;
        return;
      }
      const t = Math.min(1, (Date.now() - started) / duration);
      const next = glideTop(from, to, t);
      if (next === top) continue;
      top = next;
      await this.revealTop(editor, top, height);
    }
  }

  /**
   * Scrolls `top` to the top of the view. A reveal at the top leaves room above for sticky scroll or
   * `editor.cursorSurroundingLines`, up to half the viewport, so it reveals that much lower.
   */
  private revealTop(editor: vscode.TextEditor, top: number, height: number): Promise<void> {
    const options = vscode.workspace.getConfiguration('editor', editor.document);
    const sticky = options.get('stickyScroll.enabled', true) ? options.get('stickyScroll.maxLineCount', STICKY_LINES) : 0;
    const room = Math.floor(Math.min(height / 2, Math.max(options.get('cursorSurroundingLines', 0), sticky)));
    return this.revealLine(editor, top + room, vscode.TextEditorRevealType.AtTop);
  }

  /** Returns the top line of the view that has `line` a third of the way down, as far as the editor can scroll. */
  private landing(editor: vscode.TextEditor, line: number, height: number): number {
    return landing(line, height, editor.document.lineCount, this.scrollsBeyondEnd(editor));
  }

  /** Returns whether the editor scrolls on past a document's last line, up to where it's the top one. */
  private scrollsBeyondEnd(editor: vscode.TextEditor): boolean {
    return vscode.workspace.getConfiguration('editor', editor.document).get('scrollBeyondLastLine', true);
  }

  /**
   * Reveals a line, and waits for the scroll to finish, so the visible ranges are the new ones. Without
   * smooth scrolling, that's their first change: waiting any longer would show a measuring stop.
   */
  private revealLine(editor: vscode.TextEditor, line: number, type: vscode.TextEditorRevealType): Promise<void> {
    const smooth = vscode.workspace.getConfiguration('editor', editor.document).get('smoothScrolling', false);
    return new Promise((resolve) => {
      const cleanup: Array<() => void> = [];
      function done(): void {
        for (const undo of cleanup) {
          undo();
        }
        resolve();
      }
      let quiet = setTimeout(done, timings.scrollQuietMs);
      cleanup.push(() => {
        clearTimeout(quiet);
      });
      const max = setTimeout(done, timings.scrollMaxMs);
      cleanup.push(() => {
        clearTimeout(max);
      });
      const changes = vscode.window.onDidChangeTextEditorVisibleRanges((e) => {
        if (e.textEditor !== editor) return;
        if (!smooth) {
          done();
          return;
        }
        clearTimeout(quiet);
        quiet = setTimeout(done, timings.scrollQuietMs);
      });
      cleanup.push(() => {
        changes.dispose();
      });
      this.selfNav();
      editor.revealRange(new vscode.Range(line, 0, line, 0), type);
    });
  }

  /**
   * Returns the editor's view: its top line, how many lines it shows, and how many its viewport fits,
   * if known. At a document's end the visible ranges stop at its last line, short of the viewport's
   * bottom, so there the height is the one last seen or measured.
   */
  private viewport(editor: vscode.TextEditor): ReturnType<typeof viewport> {
    const view = viewport(lines(editor.visibleRanges), editor.document.lineCount, this.viewportLines.get(editor.viewColumn));
    if (view && !view.atEnd) this.viewportLines.set(editor.viewColumn, view.rows);
    return view;
  }

  private redraw(): void {
    const cursorKey = this.state === 'read' ? (this.pulseOn ? 'read' : 'readDim') : this.state;
    for (const editor of vscode.window.visibleTextEditors) {
      const file = editor.document.uri.fsPath;
      const doc = editor.document;
      const here = this.cursor && this.cursor.file === file ? this.cursor : undefined;
      const at = here ? [new vscode.Range(doc.positionAt(here.offset), doc.positionAt(here.offset))] : [];
      for (const [key, type] of this.cursorTypes) {
        editor.setDecorations(type, key === cursorKey ? at : []);
      }
      for (const [key, type] of this.labelTypes) {
        editor.setDecorations(type, key === cursorKey ? at : []);
      }
      const sel = here?.selection;
      editor.setDecorations(this.selectionType, sel ? [new vscode.Range(doc.positionAt(sel.start), doc.positionAt(sel.end))] : []);
      const readingOrPoint = this.codeReading ?? this.point;
      const point = readingOrPoint && readingOrPoint.file === file ? readingOrPoint : undefined;
      editor.setDecorations(this.pointType, point ? [new vscode.Range(doc.positionAt(point.start), doc.positionAt(point.end))] : []);
    }
  }

  private updatePulse(): void {
    clearInterval(this.pulse);
    this.pulse = undefined;
    this.pulseOn = true;
    if (this.state !== 'read') return;
    this.pulse = setInterval(() => {
      this.pulseOn = !this.pulseOn;
      this.redraw();
    }, timings.pulseMs);
  }

  // ---- Helpers -------------------------------------------------------------

  private selfNav(): void {
    this.selfNavUntil = Date.now() + timings.selfNavMs;
  }

  /** Returns whether a view change now is from our own navigation. */
  private navigating(): boolean {
    return this.showing > 0 || Date.now() < this.selfNavUntil;
  }

  /** Returns whether `file` is in the workspace. Not by `relative`: it gives another drive's path, and `..cache` starts with "..", too (#5). */
  private inWorkspace(file: string): boolean {
    return withinFolder(this.root, file) !== undefined;
  }

  private openDocument(file: string): vscode.TextDocument | undefined {
    return vscode.workspace.textDocuments.find((d) => d.uri.fsPath === file);
  }

  /**
   * Returns the document for a file, as the session takes it (#88, #89). One with unsaved changes is the
   * programmer's text, whether its file still exists or not. Otherwise the file on disk decides:
   * VS Code keeps a document after its file is deleted, with the text it had, so a file that isn't
   * on disk is `NoSuchFile`, whatever document there is. specs/FileText.tla, `GetText`.
   */
  private async document(file: string): Promise<vscode.TextDocument> {
    const doc = this.openDocument(file);
    if (doc?.isDirty === true) return doc;
    if (!(await this.exists(file))) throw new MissingFile(file);
    return doc ?? (await vscode.workspace.openTextDocument(vscode.Uri.file(file)));
  }

  private async exists(file: string): Promise<boolean> {
    try {
      await vscode.workspace.fs.stat(vscode.Uri.file(file));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Creates a missing file, empty. A document VS Code kept for it when it was deleted is emptied and
   * saved, which creates the file, so the two agree at once rather than when VS Code reloads it. One
   * with unsaved changes is left as it is: the programmer's text (#88). specs/FileText.tla,
   * `Show`.
   */
  private async create(file: string): Promise<void> {
    if (await this.exists(file)) return;
    const doc = this.openDocument(file);
    if (doc?.isDirty === true) return;
    const text = doc?.getText() ?? '';
    if (doc && text !== '') {
      await this.edit(file, 0, text.length, '', { undoStopBefore: true, undoStopAfter: true });
      // specs/EditorAdapter.tla, `StartCreateSave` and `FinishCreateSave`: saved without `saving`, so a change made
      // during this save counts as the programmer's.
      if (!(await doc.save())) throw new Error(`Couldn't create ${file}.`);
      return;
    }
    await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(file)));
    this.wrote?.(file, '');
    await vscode.workspace.fs.writeFile(vscode.Uri.file(file), new Uint8Array());
  }

  private visibleEditor(file: string): vscode.TextEditor | undefined {
    return vscode.window.visibleTextEditors.find((e) => e.document.uri.fsPath === file);
  }

  dispose(): void {
    // specs/RevealCursor.tla, `Dispose`: invalidate pending navigation.
    this.revealGeneration++;
    clearInterval(this.pulse);
    for (const d of this.disposables) {
      d.dispose();
    }
    for (const t of [...this.cursorTypes.values(), ...this.labelTypes.values()]) {
      t.dispose();
    }
    this.selectionType.dispose();
    this.pointType.dispose();
  }
}

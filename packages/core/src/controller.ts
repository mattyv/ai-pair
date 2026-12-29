// The protocol state machine: sessions, the batch queue, and reports. Playing a batch is player.ts.
// See PROTOCOL.md for the rules implemented here.

import { randomUUID } from 'node:crypto';

import {
  spokenSay,
  withinFolder,
  CURSOR_MARKER,
  FACEPALM_DEFAULT_BEAT_MS,
  WORKER_TEXT_LIMIT,
  ToolError,
  type Action,
  type BatchResult,
  type Event,
  type Excerpt,
  type FacepalmCue,
  type FileContent,
  type Passage,
  type PauseReason,
  type Report,
  type NavigatorCommentary,
  type Turn,
} from '@ai-pair/protocol';
import { DIAGNOSTIC_SNAPSHOT_WARNING } from './constants';
import { reportDiagnostic } from './diagnostic_delivery';
import { lineChanges, numberedDiff } from './diff';
import { facepalmBeatKind } from './facepalm_cue';
import { HostedDeliveryUnknownError, HostedProviderError } from './hosted_provider';
import { LineIds, type Sighting } from './lines';
import { agentPath, displayPath, Player, type Failure, type Scene } from './player';
import {
  MissingFile,
  type AgentState,
  type Change,
  type CursorView,
  type DiagnosticEvent,
  type EditorPort,
  type FacepalmPort,
  type NarrationPort,
  type PanelPort,
  type Ref,
  type SharedSelection,
} from './ports';
import { followChange, rehearse, type Rehearsal } from './rehearsal';
import { fileLines } from './text';
import { Timeline } from './timeline';
import { SpeechReminder } from './speech_reminder';
import { defaultConfig, type Config, type Timeouts } from './config';
import { defaultTiming, glideDuration, withOverrides } from './timing';

/** Bounds a navigator listen while the programmer is working. */
const NAVIGATOR_BLOCK_MS = 10_000;
const WORKER_ACTIVITY_LIMIT = 500;

const UNANCHORED =
  'Your previous batch was interrupted, discarded, or failed, so your cursor is where it stopped, not where that batch would have ended. `read` the file, then start this batch with a `move` or `select` that gives both `file` and `line`.';
const FILE_REQUIRED =
  'Name the target file in a `move`, `select`, or `point` before the first edit in each batch. The cursor can be in a different file than you expect.';

interface Batch {
  id: number;
  actions: Action[];
  state: 'queued' | 'playing' | 'done';
  result?: BatchResult;
}

/** A batch in the queue: played in memory when it was queued, so it knows where the next batch is rehearsed from. */
interface QueuedBatch extends Batch {
  after: Rehearsal;
  workerResolve?: (result: BatchResult) => void;
  workerReject?: (error: unknown) => void;
}

/** Like `Event`, but an edit since the last report gets its diff when the report is taken; a restored one has it. */
type PendingEvent = Receipted | ReportedEdit | RecordedEdit;

/** An event other than an edit; a programmer's message carries the receipt the panel shows it by (#117). */
type Receipted = Exclude<Event, { kind: 'edit' }>;

/** An edit a restored report carries, with its diff. */
type ReportedEdit = Extract<Event, { kind: 'edit' }> & { interrupted?: true };

/**
 * An edit since the last report, which the report diffs (specs/EditEvents.tla, `Record`): the file's text at the
 * first edit since then, and now. `interrupted` records whether an edit actually interrupted playback.
 */
interface RecordedEdit {
  kind: 'edit';
  file: string;
  by: 'programmer' | 'other';
  interrupted?: true;
  before: string;
  after: string;
}

/** The first action at the cursor, and whether it anchors the cursor: a `move` or `select` giving both `file` and `line` (#112). */
interface CursorAnchor {
  /** The action's number in the batch, from 1. */
  index: number;
  action: Action;
  anchored: boolean;
}

/** A session as the window saves it across a reload, as JSON: what it needs to carry on (#25). */
export interface SavedSession {
  sessionId?: string;
  task?: string;
  host?: { provider?: string; ref?: string };
  scene: Pick<Scene, 'root' | 'turn' | 'cursor' | 'selection' | 'allowAllCommands'> & { allowedCommands: string[] };
  finished: BatchResult[];
  /** The next batch ID, absent in sessions saved by older versions. */
  nextBatchId?: number;
  /** The next message receipt, absent in sessions saved by older versions (#117). */
  nextReceipt?: number;
  /** The next worker activity ID, absent in sessions saved by older versions. */
  nextWorkerActivityId?: number;
  events: Receipted[];
}

/** Selects a fixed notice without exposing provider diagnostics. */
function hostedFailureNotice(error: unknown): string {
  if (error instanceof HostedDeliveryUnknownError) {
    return 'The reply may have reached the agent. Its delivery is unknown; it will not be sent again automatically.';
  }
  if (error instanceof HostedProviderError) {
    // oxlint-disable-next-line default-case -- The category is a closed union.
    switch (error.category) {
      case 'cli_missing':
        return 'The agent CLI was not found. Install it on the workspace host and try again.';
      case 'unavailable':
        return 'The agent could not be started. Check its CLI on the workspace host.';
      case 'unsupported_version':
        return 'This agent CLI version is unsupported. Install a supported version on the workspace host.';
      case 'resume_unavailable':
        return 'The saved conversation could not be resumed. End it to start a new conversation.';
      case 'safety_check_failed':
        return 'Agent tool safety checks failed. Review the workspace host configuration before trying again.';
      case 'sign_in_required':
        return 'Agent sign-in is required on the workspace host. Sign in with the agent CLI, then try again.';
    }
  }
  return 'The hosted reply could not be sent. Its delivery may be unknown.';
}

/** Returns the receipts of the programmer's messages among `events` (#117). */
function receiptsOf(events: readonly Event[]): number[] {
  return events.flatMap((e) => ((e.kind === 'message' || e.kind === 'turn') && e.receipt !== undefined ? [e.receipt] : []));
}

/** Returns whether `v` has the fields of a saved session; its storage is the window's own, so the check is shallow. */
export function isSavedSession(v: unknown): v is SavedSession {
  return typeof v === 'object' && v !== null && 'scene' in v && 'finished' in v && 'events' in v;
}

interface Session {
  sessionId: string;
  task?: string;
  speechReminder: SpeechReminder;
  scene: Scene;
  player: Player;
  /** Batches not yet finished; the head may be playing. */
  queue: QueuedBatch[];
  /** Finished batches not yet reported. */
  finished: BatchResult[];
  /** Whether this session has already attached the diagnostic snapshot caveat. */
  diagnosticSnapshotWarned: boolean;
  events: PendingEvent[];
  /** Messages waiting for the current action to finish. */
  deferredMessages: PendingEvent[];
  /** An interruption or failure not yet reported, or reported while a batch it left still plays: new batches are discarded. */
  stale: boolean;
  /** A report told the agent of the interruption while a batch it left plays: `stale` clears when that batch ends (#219). */
  staleReported: boolean;
  /** A report told the agent a batch stopped short: the next batch must anchor the cursor with a file and line (#112). */
  anchorNeeded: boolean;
  /** Rejections handed back by `restore`, to be reported again, one per report (#28), each marked if the agent may have seen it. */
  held: Array<{ rejected: NonNullable<Report['rejected']>; mayRepeat: boolean }>;
  /** A report restored may have reached the agent already: the next report says so (#67). */
  mayRepeat: boolean;
  timeline: Timeline;
  running: boolean;
  /** A `run` waiting for the programmer's go-ahead. */
  confirming?: { id: number; command: string; decide: (run: boolean) => void };
  /** Ended by the programmer; the final report hasn't been delivered yet. */
  ended: boolean;
  /** Its agent disconnected, or the window reloaded: it waits for a `start` from its directory (#25). */
  suspended: boolean;
  commentaryPending: boolean;
  commentaryGeneration: number;
  navigatorReady: boolean;
  navigatorObserved: boolean;
  navigatorGeneration: number;
  navigatorTimer?: ReturnType<typeof setTimeout>;
  /** The cursor's line as the agent last saw it in a report, so reports only show it when it changed. */
  seenCursor?: string;
  /** The identities of the lines of the files in the editor. */
  lines: LineIds;
  /** For each file, the line the agent was last shown at each number, by its identity. */
  seen: Map<string, Map<number, number>>;
}

interface Call {
  kind: 'step' | 'listen' | 'end';
  /** The session it was made on: the one it reports on. */
  session: Session;
  batch?: Batch;
  summary?: string;
  timer: ReturnType<typeof setTimeout>;
  startedAt: number;
  resolve: (report: Report) => void;
  reject: (error: unknown) => void;
}

/**
 * Returns whether an event interrupts. Recorded edits carry their actual interruption; restored programmer edits retain
 * the existing conservative treatment. An event it holds for is `Interrupt` in specs/ListenGrace.tla.
 */
function interrupting(e: PendingEvent): boolean {
  return (
    e.kind !== 'command_exit' &&
    e.kind !== 'worker_notice' &&
    (e.kind !== 'edit' || ('before' in e ? e.interrupted === true : e.by === 'programmer' || e.interrupted === true))
  );
}

/** Returns whether an event is an edit since the last report, which awaits its diff. */
function isRecorded(e: PendingEvent): e is RecordedEdit {
  return e.kind === 'edit' && 'before' in e;
}

/** Returns the edit to `file` that awaits its diff, if any: one at most, since a file's edits are one event until a report takes them. */
function pendingEdit(session: Session, file: string): RecordedEdit | undefined {
  return session.events.find((e): e is RecordedEdit => isRecorded(e) && e.file === file);
}

/** Marks an interruption or failure the agent has not been told of (specs/Rehearsal.tla: `stale`, not `staleReported`). */
function markStale(session: Session): void {
  session.stale = true;
  session.staleReported = false;
}

/** Returns whether a call can return its report now: specs/Serialize.tla, `Return`. */
function callReady(session: Session, call: Call): boolean {
  switch (call.kind) {
    case 'step':
      // A discarded step waits for queued batches, including the one an interrupt left playing (#219).
      // specs/CommandDelivery.tla, PromptRunReady: an empty step can return command news before later work.
      if (call.batch === undefined) {
        return (
          session.queue.length === 0 ||
          session.events.some((e) => e.kind === 'command_exit') ||
          session.finished.some((r) => (r.runs?.length ?? 0) > 0)
        );
      }
      if (call.batch.result?.status === 'discarded') return session.queue.length === 0;
      // A step's batch is done, or plays next (`AtHead`): the step returns once the one before it has (#150).
      return call.batch.state === 'done' || session.queue[0] === call.batch;
    case 'end':
      return session.queue.length === 0;
    default:
      // The last kind, `listen`: a new kind would widen `call.kind` here and fail the `satisfies`.
      call.kind satisfies 'listen';
      if (session.held.length > 0 || session.events.some((e) => e.kind === 'command_exit' || e.kind === 'worker_notice')) return true;
      // specs/CommandDelivery.tla, PromptRunReady: command output is actionable even while later batches play.
      if (session.finished.some((r) => r.status !== 'completed' || (r.runs?.length ?? 0) > 0)) return true;
      // Other completed batches and noninterrupting edits stay quiet (specs/ListenGrace.tla, `QuietNews`).
      if (session.queue.length > 0) return false;
      if (session.scene.turn === 'agent') return session.events.some(interrupting);
      // The programmer's edits during their turn wait until they pause typing (specs/Navigator.tla, `Return`).
      return session.events.some((e) => e.kind !== 'edit') || session.navigatorReady;
  }
}

/** Returns a report in one log line: its batches, events, flags, and size (#149). */
function describeReport(report: Report): string {
  const parts = [
    `batches [${report.batches.map((b) => `${b.id} ${b.status}`).join(', ')}]`,
    `events [${report.events.map((e) => (e.kind === 'edit' ? `edit ${e.file}` : e.kind)).join(', ')}]`,
  ];
  if (report.waiting) parts.push('waiting');
  if (report.paused) parts.push(`paused (${report.paused.join(', ')})`);
  if (report.rejected) parts.push(`rejected at action ${report.rejected.index}: ${report.rejected.error.kind}`);
  parts.push(`${JSON.stringify(report).length} chars`);
  return parts.join(', ');
}

/** Returns the first action at the cursor, and whether it anchors the cursor: a `move` or `select` giving both `file` and `line` (#112). */
function cursorAnchor(actions: Action[]): CursorAnchor | undefined {
  for (const [i, action] of actions.entries()) {
    if (typeof action !== 'object' || action === null) return undefined;
    if ('say' in action || 'run' in action || 'point' in action || 'save' in action) continue;
    const place = 'move' in action ? action.move : 'select' in action ? action.select : undefined;
    const relativeMove = 'move' in action && action.move?.to === 'next_close';
    return { index: i + 1, action, anchored: !relativeMove && place?.file !== undefined && place?.line !== undefined };
  }
  return undefined;
}

/** Finds the first edit that has no explicitly named file in its batch (specs/BatchFile.tla, `EditRequiresNamed`). */
function unnamedEdit(actions: Action[]): { index: number; action: Action } | undefined {
  let named = false;
  for (const [index, action] of actions.entries()) {
    if (typeof action !== 'object' || action === null) return undefined;
    if ('move' in action || 'select' in action || 'point' in action) {
      const place: unknown = 'move' in action ? action.move : 'select' in action ? action.select : action.point;
      if (typeof place !== 'object' || place === null) return undefined;
      if ('file' in place && place.file !== undefined) {
        if (typeof place.file !== 'string') return undefined;
        named = true;
      }
    } else if ('type' in action || 'type_fast' in action || 'delete' in action || 'newline' in action) {
      if (!named) return { index: index + 1, action };
    }
  }
  return undefined;
}

/** Returns the error a cancelled call rejects with. */
function cancelled(): ToolError {
  return new ToolError('cancelled', 'The call was cancelled.');
}

/** The session: takes the agent's tool calls, queues its batches, plays them through the editor, and reports what happened. */
export class Controller {
  private session: Session | undefined = undefined;
  private hosted = false;
  private hostedEnding = false;
  private hostedRef?: string;
  private hostedProvider?: string;
  private conversation?: Pick<import('./conversation').Conversation, 'ref' | 'send' | 'stop' | 'close'>;
  /** The session the last report closed, until another starts: a report handed back puts it back. */
  private closed: Session | undefined = undefined;
  private call: Call | undefined = undefined;
  /** After a `listen` that timed out empty, the status stays "listening" until this fires (specs/ListenGrace.tla). */
  private grace: ReturnType<typeof setTimeout> | undefined = undefined;
  /** Armed while no call is open; when it fires, the status is "absent" (specs/ListenGrace.tla, `GoAbsent`, #149). */
  private quiet: ReturnType<typeof setTimeout> | undefined = undefined;
  private absent = false;
  /** Tool calls that have arrived and not settled: the quiet starts when the last one does. */
  private openCalls = 0;
  private chain: Promise<unknown> = Promise.resolve();
  private nextBatchId = 1;
  private workerCapability: string | undefined;
  private workerActivityId: number | undefined;
  private nextWorkerActivityId = 1;
  private workerBusy = false;
  private mainRehearsing = false;
  private workerSpeech: Promise<void> = Promise.resolve();
  private workerSpeechGeneration = 0;
  private workerSpeechPending = 0;
  /** The next receipt for a programmer's message, kept across reloads so a replayed history never shares one (#117). */
  private nextReceipt = 1;
  /** Receipts of messages a report the agent may have seen carried: they stay received (specs/MessageReceipt.tla, `maybe`). */
  private readonly maySeen = new Set<number>();
  private readonly pauseReasons = new Set<PauseReason>();
  /** Fences stale navigator and commentary notices. */
  private noticeGeneration = 0;
  private attention: 'none' | 'requested' | 'granted' = 'none';
  private attentionRelease: (() => void) | undefined;
  private attentionWait: Promise<void> = Promise.resolve();
  private navigatorCommentary: NavigatorCommentary = 'helpful';
  private autoTurnTransitions = 0;
  private speed = 1;
  private readingSpeed = 1;
  private codePlayback: import('./typing').CodePlayback = 'typing';
  private lastPosted = '';
  /** After any change the session's `saved` form may have: the window saves it (#25). */
  onChange?: () => void;
  /** Receives allowlisted lifecycle facts, without session text. */
  onDiagnostic?: (event: DiagnosticEvent) => void;

  /** Reports diagnostics without allowing an observer to affect the operation. */
  private diagnostic(event: DiagnosticEvent): void {
    reportDiagnostic(this.onDiagnostic, event, this);
  }

  /** Where the session's interactions are logged: statuses, batches, pauses, interrupts, edits, reports (#149). */
  trace?: (line: string) => void;

  constructor(
    private readonly editor: EditorPort,
    private readonly panel: PanelPort,
    private config: Config = defaultConfig,
    private readonly narration?: NarrationPort,
    private readonly options: { workerEnabled?: () => boolean; facepalm?: FacepalmPort } = {},
  ) {}

  /** Sets the preference projected on subsequent reports (specs/NavigatorCommentary.tla, SetMode). */
  setNavigatorCommentary(mode: NavigatorCommentary): void {
    if (this.navigatorCommentary === mode) return;
    const previous = this.navigatorCommentary;
    this.navigatorCommentary = mode;
    const session = this.activeSession();
    if (session === undefined || session.suspended) return;
    // specs/SilentNavigator.tla, Silent and Talk: invalidate old pauses and re-arm retained edits.
    if (mode === 'silent' || previous === 'silent') {
      session.navigatorReady = false;
      session.navigatorGeneration = ++this.noticeGeneration;
      clearTimeout(session.navigatorTimer);
      if (mode !== 'silent' && session.scene.turn === 'programmer') this.armNavigator(session);
    }
    // specs/NavigatorCommentary.tla, SetMode: retain the newest notice.
    session.commentaryPending = true;
    session.commentaryGeneration = ++this.noticeGeneration;
    this.pump();
  }

  /**
   * Tells Facepalm how the programmer says they felt at a beat the panel offered them (#83). The
   * panel can only have offered one once `markFacepalmBeat` posted a cue, which it only does with a
   * `FacepalmPort` configured, so this is never called without one. A no-op once the session that
   * could carry it has ended: the panel should already have disabled the card by then (#140), and
   * without this guard `FacepalmClient.feel` would otherwise be the only thing stopping a stale
   * click from reconnecting Facepalm's camera for a feeling it refuses.
   */
  feelFacepalm(id: number, feeling: FacepalmCue['feeling']): Promise<void> {
    if (this.activeSession() === undefined) return Promise.resolve();
    // oxlint-disable-next-line typescript/no-non-null-assertion -- see the invariant above
    return this.options.facepalm!.feel(id, feeling);
  }

  // ---- Tools -------------------------------------------------------------

  /** Starts a session, or resumes a suspended one from the same directory. `rules`: the project guides the relay read for the agent, named for the panel (#23). */
  start(task?: string, root?: string, rules?: string[]): Promise<Report> {
    return this.serialize(async () => {
      // In the editor's spelling, so paths inside it are reported relative to it.
      const at = root === undefined ? undefined : this.editor.resolvePath(root);
      const waiting = this.session;
      if (this.hosted) throw new ToolError('session_active', 'A hosted conversation already owns this window.');
      if (waiting?.suspended === true) {
        // Its agent is back, from its directory: it carries on where it left off (#25, specs/Resume.tla, `Start`).
        if (waiting.scene.root === at) return this.resumeSession(waiting, rules);
        // Another directory: another session, which ends the one waiting.
        this.close(waiting);
      } else if (waiting && !waiting.ended) {
        throw new ToolError('session_active', 'A pairing session is already active in this window.');
      }
      // specs/CommandApproval.tla, Fresh: a new session begins with no all-command grant.
      const scene: Scene = {
        root: at,
        turn: 'agent',
        cursor: undefined,
        selection: undefined,
        point: undefined,
        focus: 'cursor',
        pointFar: false,
        allowedCommands: new Set(),
      };
      const opened = this.open(scene, task);
      this.diagnostic({ kind: 'session', state: 'active' });
      this.reportPause();
      this.trace?.(`session started${task === undefined ? '' : `: ${task}`}`);
      this.panel.post({ type: 'session', active: true, task, ...(rules !== undefined && rules.length > 0 ? { rules } : {}) });
      this.panel.post({ type: 'attention', state: 'none' });
      this.render();
      return { batches: [], events: [], turn: scene.turn, sessionId: opened.sessionId };
    });
  }

  /**
   * Takes up a suspended session again: its turn, cursor, and history are as they were. The agent may
   * be a new conversation, so it has seen no lines: it reads them before it gives a line number.
   */
  private resumeSession(session: Session, rules?: string[]): Promise<Report> {
    session.suspended = false;
    session.commentaryPending = false;
    session.commentaryGeneration = ++this.noticeGeneration;
    this.diagnostic({ kind: 'session', state: 'active' });
    this.trace?.('session resumed');
    session.seen = new Map();
    session.seenCursor = undefined;
    this.panel.post({
      type: 'session',
      active: true,
      task: session.task,
      resumed: true,
      ...(rules !== undefined && rules.length > 0 ? { rules } : {}),
    });
    this.render();
    return this.withCursor(session, { ...this.snapshot(session, /* waiting= */ false), resumed: true });
  }

  /** Opens a new session, the window's from now on. */
  private open(scene: Scene, task?: string, sessionId?: string): Session {
    const timeline = new Timeline(this.pauseReasons.size > 0);
    const lines = LineIds.editor();
    const s: Session = {
      sessionId: sessionId ?? randomUUID(),
      task,
      scene,
      speechReminder: new SpeechReminder(),
      player: new Player(scene, {
        editor: this.editor,
        panel: this.panel,
        pacing: timeline,
        config: () => this.config,
        speed: () => this.speed,
        readingSpeed: () => this.readingSpeed,
        codePlayback: () => this.codePlayback,
        narration: this.narration,
        // specs/SpeechLookahead.tla, Hint: the next spoken line may sit in a batch queued behind this one.
        nextSpokenSay: () => s.queue.find((batch) => batch.state === 'queued')?.actions.find((action) => spokenSay(action)),
        attentionBoundary: (speech) => this.attentionBoundary(s, speech),
        afterAction: () => {
          if (s.deferredMessages.length > 0) this.interrupt(s);
        },
        render: () => {
          this.render();
        },
        confirm: (id, command) => this.confirm(s, id, command),
        commandExited: (event) => {
          // specs/CommandTracking.tla, End: a predecessor cannot publish into a successor.
          if (this.session !== s || s.ended) return;
          s.events.push(event);
          this.panel.post({ type: 'run', id: event.id, command: event.command, phase: 'exited', exitCode: event.exit_code });
          this.update();
        },
        lines,
      }),
      queue: [],
      finished: [],
      diagnosticSnapshotWarned: false,
      events: [],
      deferredMessages: [],
      stale: false,
      staleReported: false,
      anchorNeeded: false,
      held: [],
      mayRepeat: false,
      timeline,
      running: false,
      ended: false,
      suspended: false,
      commentaryPending: false,
      commentaryGeneration: ++this.noticeGeneration,
      navigatorReady: false,
      navigatorObserved: false,
      navigatorGeneration: ++this.noticeGeneration,
      lines,
      seen: new Map(),
    };
    // specs/RecoveryBatchIds.tla, `Fresh`: each new session starts its own batch sequence.
    this.nextBatchId = 1;
    this.session = s;
    this.closed = undefined;
    this.lastPosted = '';
    return s;
  }

  /**
   * Returns the session as the window saves it in the workspace's storage, to bring it back suspended after a
   * reload (#25, specs/Resume.tla, `Store`); none once it has ended. Edits aren't kept: their diffs need the
   * text from before them, and the agent reads its files again when it resumes.
   */
  get saved(): SavedSession | undefined {
    const session = this.session;
    if (!session || session.ended) return undefined;
    const { root, turn, cursor, selection } = session.scene;
    return {
      sessionId: session.sessionId,
      task: session.task,
      ...(this.hosted
        ? {
            host: {
              provider: this.hostedProvider,
              ...((this.conversation?.ref ?? this.hostedRef) === undefined ? {} : { ref: this.conversation?.ref ?? this.hostedRef }),
            },
          }
        : {}),
      scene: {
        root,
        turn,
        cursor,
        selection,
        allowedCommands: [...session.scene.allowedCommands],
        ...(session.scene.allowAllCommands === true ? { allowAllCommands: true } : {}),
      },
      finished: session.finished,
      nextBatchId: this.nextBatchId,
      nextReceipt: this.nextReceipt,
      nextWorkerActivityId: this.nextWorkerActivityId,
      // specs/Resume.tla, Store: a queued reply survives reload without changing the live queue.
      events: [...session.events, ...session.deferredMessages].filter((e): e is Receipted => e.kind !== 'edit'),
    };
  }

  /** Revives, after a reload, the session the window saved, suspended until its agent's `start` (#25). */
  revive(saved: SavedSession): void {
    if (this.session) return;
    this.hosted = saved.host !== undefined;
    this.hostedRef = saved.host?.ref;
    this.hostedProvider = saved.host?.provider;
    // A session saved by 0.6.10 or earlier holds `null` where nothing was set.
    const scene: Scene = {
      ...saved.scene,
      cursor: saved.scene.cursor ?? undefined,
      selection: saved.scene.selection ?? undefined,
      point: undefined,
      focus: 'cursor',
      pointFar: false,
      allowedCommands: new Set(saved.scene.allowedCommands),
      // specs/CommandApproval.tla, Suspend and Resume: preserve only an explicit grant from the saved session.
      allowAllCommands: saved.scene.allowAllCommands === true,
    };
    const session = this.open(
      scene,
      saved.task,
      typeof saved.sessionId === 'string' && saved.sessionId !== '' ? saved.sessionId : undefined,
    );
    session.suspended = true;
    this.diagnostic({ kind: 'session', state: 'suspended' });
    this.reportPause();
    this.trace?.('session revived after a reload, suspended');
    // specs/RecoveryBatchIds.tla, `Reload`: restore the saved allocation high-water mark.
    const next = saved.nextBatchId;
    const reportedNext = Math.max(1, ...saved.finished.map((batch) => batch.id + 1));
    this.nextBatchId = typeof next === 'number' && Number.isSafeInteger(next) && next >= reportedNext ? next : reportedNext;
    // specs/WorkerOutput.tla, Reload: replayed output retains its identity, not its authority.
    const nextWorker = saved.nextWorkerActivityId;
    this.nextWorkerActivityId = typeof nextWorker === 'number' && Number.isSafeInteger(nextWorker) && nextWorker > 0 ? nextWorker : 1;
    session.finished = [...saved.finished];
    session.events = [...saved.events];
    // A receipt is never reused, or a new message would share an old one's bubble; the spec does not model ids.
    const savedReceipt = saved.nextReceipt;
    const pendingReceipt = Math.max(0, ...receiptsOf(saved.events)) + 1;
    this.nextReceipt = Math.max(
      this.nextReceipt,
      typeof savedReceipt === 'number' && Number.isSafeInteger(savedReceipt) && savedReceipt >= pendingReceipt
        ? savedReceipt
        : pendingReceipt,
    );
    // specs/Resume.tla, `ReloadWindow`: the replayed history may end with the session live (#138).
    this.panel.post({ type: 'session', active: true, task: session.task, suspended: true });
    this.panel.post({ type: 'attention', state: 'none' });
    this.render();
  }

  /** Opens a hosted session without starting its provider until the first reply. */
  startHosted(
    conversation: Pick<import('./conversation').Conversation, 'ref' | 'send' | 'stop' | 'close'>,
    root: string,
    provider: string,
  ): void {
    if (this.session !== undefined || this.hosted) {
      throw new ToolError('session_active', 'A pairing session is already active in this window.');
    }
    this.endQuiet();
    this.endGrace();
    this.hosted = true;
    this.conversation = conversation;
    this.hostedRef = conversation.ref;
    this.hostedProvider = provider;
    this.open({
      root: this.editor.resolvePath(root),
      turn: 'agent',
      cursor: undefined,
      selection: undefined,
      point: undefined,
      focus: 'cursor',
      pointFar: false,
      allowedCommands: new Set(),
    });
    this.panel.post({ type: 'session', active: true });
    this.panel.post({ type: 'attention', state: 'none' });
    this.render();
  }

  /** Attaches a lazy-resuming conversation to the suspended hosted session. */
  resumeHosted(
    conversation: Pick<import('./conversation').Conversation, 'ref' | 'send' | 'stop' | 'close'>,
    root: string,
    provider: string,
  ): void {
    if (!this.hosted || this.session?.suspended !== true || this.conversation !== undefined) {
      throw new ToolError('session_active', 'No suspended hosted conversation is available.');
    }
    if (
      this.hostedProvider !== provider ||
      this.session.scene.root !== this.editor.resolvePath(root) ||
      typeof this.hostedRef !== 'string' ||
      this.hostedRef === '' ||
      conversation.ref !== this.hostedRef
    ) {
      throw new ToolError('invalid_arguments', 'The hosted conversation reference is unavailable or does not match.');
    }
    this.conversation = conversation;
    this.session.suspended = false;
    this.panel.post({ type: 'session', active: true, resumed: true });
    this.render();
  }

  /** Requests a hosted turn stop separately from playback interruption. */
  async stopHosted(): Promise<void> {
    if (!this.hosted) return;
    this.userInterrupt();
    await this.conversation?.stop();
  }

  /** Retires the provider while keeping the hosted session for later resume. */
  async suspendHosted(): Promise<void> {
    if (!this.hosted) return;
    // Hosted admission always retains its session until retirement.
    // oxlint-disable-next-line typescript/no-non-null-assertion
    const session = this.session!;
    const conversation = this.conversation;
    this.hostedRef = conversation?.ref ?? this.hostedRef;
    session.suspended = true;
    this.panel.post({ type: 'session', active: true, task: session.task, suspended: true });
    this.render();
    await conversation?.close();
    if (this.hosted && !this.hostedEnding && this.session === session && this.conversation === conversation) {
      this.hostedRef = conversation?.ref ?? this.hostedRef;
      this.conversation = undefined;
      this.onChange?.();
    }
  }

  /** Retires the provider before releasing the hosted session. */
  async endHosted(): Promise<void> {
    if (!this.hosted) return;
    this.hostedEnding = true;
    // Hosted admission always retains its session until retirement.
    // oxlint-disable-next-line typescript/no-non-null-assertion
    const session = this.session!;
    const conversation = this.conversation;
    await conversation?.close();
    if (this.session !== session || this.conversation !== conversation || !this.hosted) return;
    this.close(session);
    this.conversation = undefined;
    this.hostedRef = undefined;
    this.hostedProvider = undefined;
    this.hosted = false;
    this.hostedEnding = false;
    this.panel.post({ type: 'session', active: false, reason: 'programmer' });
  }

  /** Grants a single worker the ability to use the visible editing tools. */
  grantWorker(brief?: string): string {
    const session = this.requireSession();
    if (
      this.hosted ||
      this.options.workerEnabled?.() !== true ||
      session.ended ||
      session.suspended ||
      session.scene.turn !== 'agent' ||
      this.workerCapability !== undefined ||
      this.workerBusy ||
      this.mainRehearsing ||
      session.queue.length > 0 ||
      session.stale
    ) {
      throw new ToolError('invalid_arguments', 'Worker editing is unavailable.');
    }
    this.workerCapability = randomUUID();
    this.workerActivityId = this.nextWorkerActivityId++;
    this.workerActivity('started', brief ?? 'Worker started.');
    return this.workerCapability;
  }

  /** Revokes the worker grant; a playing batch retains its slot until it settles. */
  revokeWorker(): void {
    this.clearWorker(true);
    this.pump();
  }

  private workerActivity(phase: 'started' | 'progress' | 'editing' | 'batchDone' | 'completed' | 'stopped', text: string): void {
    if (this.workerActivityId === undefined) return;
    // A live activity ID is created and cleared with its capability.
    const safe = text.replaceAll(String(this.workerCapability), '[redacted]');
    this.panel.post({ type: 'workerActivity', id: this.workerActivityId, phase, text: safe.slice(0, WORKER_ACTIVITY_LIMIT) });
  }

  private clearWorker(notify: boolean): void {
    const hadWorker = this.workerCapability !== undefined;
    if (hadWorker && this.session !== undefined) {
      this.session.events = this.session.events.filter((event) => event.kind !== 'worker_notice');
    }
    if (hadWorker && notify) this.workerActivity('stopped', 'Worker stopped.');
    this.workerSpeechGeneration++;
    if (this.workerSpeechPending > 0) this.narration?.cancel();
    this.workerCapability = undefined;
    this.workerActivityId = undefined;
    if (this.workerBusy) this.session?.timeline.interrupt();
    if (hadWorker && notify && this.session !== undefined) {
      this.session.events.push({ kind: 'worker_complete', text: 'Worker editing stopped.' });
    }
  }

  private requireWorker(capability: string): { session: Session; id: number } {
    const session = this.requireSession();
    const id = this.workerActivityId;
    if (
      id === undefined ||
      this.options.workerEnabled?.() !== true ||
      this.workerCapability !== capability ||
      session.ended ||
      session.suspended ||
      session.scene.turn !== 'agent'
    ) {
      throw new ToolError('invalid_arguments', 'Worker authority is no longer valid.');
    }
    return { session, id };
  }

  /** Reads through the current worker grant. */
  async workerRead(capability: string, file: string, fromLine?: number, toLine?: number): Promise<FileContent> {
    this.requireWorker(capability);
    const result = await this.read(file, fromLine, toLine);
    this.requireWorker(capability);
    return result;
  }

  /** Plays a worker batch visibly after rehearsal and returns its actual result. */
  async workerStep(capability: string, actions: Action[], signal?: AbortSignal): Promise<BatchResult> {
    const { session } = this.requireWorker(capability);
    if (
      this.workerBusy ||
      session.queue.length > 0 ||
      this.mainRehearsing ||
      session.stale ||
      actions.length === 0 ||
      actions.some((action) => 'say' in action)
    ) {
      throw new ToolError('invalid_arguments', 'Worker batch is unavailable or contains an unsupported action.');
    }
    if (signal?.aborted === true) throw cancelled();
    const anchor = cursorAnchor(actions);
    if (unnamedEdit(actions) !== undefined || (session.anchorNeeded && anchor && !anchor.anchored)) {
      throw new ToolError('invalid_arguments', 'Worker edits require an anchored file and line.');
    }
    this.workerBusy = true;
    const abort = () => {
      this.revokeWorker();
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const rehearsal = await this.rehearse(session, actions);
      this.requireWorker(capability);
      if (session.stale) {
        throw new ToolError('invalid_arguments', 'Worker batch was interrupted.');
      }
      if (rehearsal.failed !== undefined) {
        throw new ToolError('invalid_arguments', rehearsal.failed.error.message);
      }
      const result = await new Promise<BatchResult>((resolve, reject) => {
        const batch: QueuedBatch = {
          id: this.nextBatchId++,
          actions,
          state: 'queued',
          after: rehearsal.after,
          workerResolve: resolve,
          workerReject: reject,
        };
        session.queue.push(batch);
        this.workerActivity('editing', 'Worker batch started.');
        if (anchor?.anchored === true) session.anchorNeeded = false;
        this.kick(session);
      });
      return result;
    } finally {
      signal?.removeEventListener('abort', abort);
      this.workerBusy = false;
    }
  }

  /** Completes a worker task and wakes a pending main-agent listen. */
  workerDone(capability: string, text: string): void {
    const { session } = this.requireWorker(capability);
    if (this.workerBusy) throw new ToolError('invalid_arguments', 'Worker batch is still active.');
    const safeText = text.replaceAll(capability, '[redacted]');
    this.workerActivity('completed', safeText);
    this.clearWorker(false);
    session.events.push({ kind: 'worker_complete', text: safeText });
    this.update();
  }

  /** Queues the latest actionable worker notice for the main agent. */
  workerNotice(capability: string, notice: 'question' | 'blocked', text: string): void {
    const { session, id } = this.requireWorker(capability);
    session.events = session.events.filter((event) => event.kind !== 'worker_notice');
    session.events.push({ kind: 'worker_notice', id, notice, text: text.replaceAll(capability, '[redacted]') });
    this.update();
  }

  /** Returns the currently granted worker's activity ID without exposing its capability. */
  activeWorkerId(): number | undefined {
    return this.workerCapability === undefined ? undefined : this.workerActivityId;
  }

  /** Returns the current worker's status without exposing its capability. */
  workerStatus(): { active: boolean; busy: boolean } {
    return { active: this.workerCapability !== undefined, busy: this.workerBusy };
  }

  /** Displays worker progress without interrupting the main conversation. */
  workerProgress(capability: string, text: string): void {
    this.requireWorker(capability);
    this.workerActivity('progress', text);
  }

  /** Posts raw worker output only for the current grant, without changing the conversation. */
  workerOutput(capability: string, text: string, message?: string, final?: true): void {
    const { id } = this.requireWorker(capability);
    if (message?.includes(capability) === true) throw new ToolError('invalid_arguments', 'Invalid worker output message.');
    let safe = text.replaceAll(capability, '[redacted]');
    if (message !== undefined && final !== true) {
      // specs/WorkerSnapshots.tla, Snapshot: withhold a partial capability until it is resolved.
      for (let length = Math.min(capability.length - 1, safe.length); length > 0; length--) {
        if (safe.endsWith(capability.slice(0, length))) {
          safe = safe.slice(0, -length);
          break;
        }
      }
    }
    this.panel.post({ type: 'workerOutput', id, text: safe.slice(0, WORKER_TEXT_LIMIT), ...(message === undefined ? {} : { message }) });
  }

  /** Displays and speaks main-agent narration while worker edits are in progress. */
  workerSay(text: string): Promise<void> {
    const capability = this.workerCapability;
    if (capability === undefined) throw new ToolError('invalid_arguments', 'Worker authority is no longer valid.');
    const { session } = this.requireWorker(capability);
    const safeText = text.replaceAll(capability, '[redacted]');
    const generation = this.workerSpeechGeneration;
    this.workerSpeechPending++;
    const speech = this.workerSpeech
      .then(async () => {
        await session.player.currentSpeech;
        if (
          this.session !== session ||
          session.ended ||
          session.suspended ||
          generation !== this.workerSpeechGeneration ||
          this.options.workerEnabled?.() !== true ||
          this.workerCapability !== capability
        ) {
          return;
        }
        this.panel.post({ type: 'say', text: safeText });
        try {
          const available = (await this.narration?.waitForRetirement?.(session.timeline.signal)) ?? true;
          if (
            available &&
            generation === this.workerSpeechGeneration &&
            this.options.workerEnabled?.() &&
            this.workerCapability === capability
          ) {
            await this.narration?.speak(safeText);
          }
        } catch {
          // Optional narration does not prevent displaying the text.
        }
      })
      .finally(() => {
        this.workerSpeechPending--;
      });
    this.workerSpeech = speech;
    return speech;
  }

  step(actions: Action[], signal?: AbortSignal): Promise<Report> {
    return this.serialize(async () => {
      const session = this.requireExternalSession();
      if (actions.length > 0 && (this.workerCapability !== undefined || this.workerBusy || this.workerSpeechPending > 0)) {
        throw new ToolError('invalid_arguments', 'Worker editing holds the session.');
      }
      // An empty batch only waits for the queued ones, so it isn't a batch of its own.
      if (actions.length === 0) return this.block('step', session, {}, signal);
      // After a report said a batch stopped short, the first action at the cursor must anchor it (#112,
      // specs/Anchor.tla, `SubmitAnchored`, `SubmitUnanchored`, and `RefuseUnanchored`). A rejection `restore` holds comes first, in the
      // report of the step discarded as stale (`TakeHeld`, #193).
      const anchor = cursorAnchor(actions);
      if (session.anchorNeeded && anchor && !anchor.anchored && session.held.length === 0) return this.rejectUnanchored(session, anchor);
      // The target must be explicit even when no interruption was reported (specs/BatchFile.tla, `EditRequiresNamed`).
      const unnamed = unnamedEdit(actions);
      if (unnamed !== undefined && !session.stale && !session.ended && session.held.length === 0) {
        const rejected = { ...unnamed, error: { kind: 'file_required' as const, message: FILE_REQUIRED } };
        const report = { ...this.snapshot(session, /* waiting= */ false), rejected };
        this.trace?.(`report to step: ${describeReport(report)}`);
        this.render();
        return this.withCursor(session, report);
      }
      // Played in memory first, so what would fail is reported now, not when the batch plays (specs/Controller.tla, `Submit`).
      this.mainRehearsing = true;
      let rehearsal: Awaited<ReturnType<typeof rehearse>> | undefined;
      try {
        rehearsal = session.stale || session.ended ? undefined : await this.rehearse(session, actions);
      } finally {
        this.mainRehearsing = false;
      }
      // An interruption arriving meanwhile discards it, like any batch planned without knowing about it
      // (specs/Controller.tla: `FailRehearsal`, else `PassRehearsal`).
      const current = !session.stale && !session.ended;
      // specs/Serialize.tla: `FailRehearsal` answers with the rejection; `Rehearse` queues the batch, or discards it.
      if (current && rehearsal !== undefined && rehearsal.failed !== undefined) {
        return this.rejectBatch(session, rehearsal.failed, rehearsal);
      }
      // specs/RecoveryBatchIds.tla, `Allocate`: the next snapshot carries the incremented counter.
      if (current && rehearsal !== undefined) {
        const queued: QueuedBatch = { id: this.nextBatchId++, actions, state: 'queued', after: rehearsal.after };
        session.queue.push(queued);
        // specs/SpeechLookahead.tla, Hint: a line speaking now can have this batch's first line prepared.
        session.player.announceNext();
        session.speechReminder.batch(actions.some((action) => spokenSay(action)));
        this.trace?.(`batch ${queued.id} queued: ${actions.length} actions`);
        if (anchor?.anchored === true) session.anchorNeeded = false;
        this.kick(session);
        return this.block('step', session, { batch: queued }, signal);
      }
      const batch: Batch = { id: this.nextBatchId++, actions, state: 'queued' };
      this.discard(session, batch);
      return this.block('step', session, { batch }, signal);
    }, signal);
  }

  /** Blocks until there is something to report: `Listen` in specs/Controller.tla and in specs/Navigator.tla. */
  listen(signal?: AbortSignal): Promise<Report> {
    return this.serialize(() => {
      return this.block('listen', this.requireExternalSession(), {}, signal);
    }, signal);
  }

  /** Ends the session, the agent's way: specs/Resume.tla, `EndByAgent`. */
  end(summary?: string, signal?: AbortSignal): Promise<Report> {
    this.revokeWorker();
    return this.serialize(() => {
      this.revokeWorker();
      return this.block('end', this.requireExternalSession(), { summary }, signal);
    }, signal);
  }

  /** Reads a file. Not serialized like the other tools: `read` "does not block and does not deliver events" (PROTOCOL.md). */
  async read(file: string, fromLine?: number, toLine?: number): Promise<FileContent> {
    const session = this.requireExternalSession();
    // `Read` and `GoAbsent` in specs/ListenGrace.tla: a read is a call too, settled at once; it ends the grace (#194).
    if (this.grace !== undefined) {
      this.endGrace();
      this.render();
    }
    if (this.openCalls === 0) this.startQuiet();
    const path = this.resolvePath(session, file);
    const planned = this.planned(session, path);
    const text = planned?.text ?? (await this.textOrMissing(session, path));
    const { lines, finalNewline } = fileLines(text);
    const from = Math.max(1, fromLine ?? 1);
    const to = Math.min(lines.length, toLine ?? lines.length);
    const numbers = Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
    // As the queued batches leave the file, if they edit it (specs/Rehearsal.tla, `Read`).
    this.saw(session, planned?.lines ?? session.lines, { file: path, text, lines: numbers });
    const content: FileContent = {
      file: this.displayPath(session, path),
      dirty: await this.editor.isDirty(path),
      lines: lines.slice(from - 1, to).map((line, i) => ({ number: from + i, text: line })),
    };
    if (to === lines.length) content.end = { final_newline: finalNewline };
    return content;
  }

  /** Returns the file's text; a file that doesn't exist is the agent's to create, with a `move` (#89). */
  private async textOrMissing(session: Session, path: string): Promise<string> {
    try {
      return await this.editor.getText(path);
    } catch (error) {
      if (!(error instanceof MissingFile)) throw error;
      throw new ToolError('invalid_arguments', `${this.displayPath(session, path)} doesn't exist. A \`move\` to it creates it, empty.`);
    }
  }

  /**
   * Returns the text of a file as it will be once the queued batches have played, if they edit it, with
   * the identities of its lines then: they were played in memory when queued. Not after an interruption,
   * which discards what they'd do.
   */
  private planned(session: Session, path: string): { text: string; lines: LineIds } | undefined {
    // specs/Rehearsal.tla, `Read`: while `stale`, the editor's text.
    if (session.stale) return undefined;
    const after = session.queue.at(-1)?.after;
    const text = after?.texts.get(path);
    return after && text !== undefined ? { text, lines: after.lines } : undefined;
  }

  /**
   * Puts a report back to be delivered again. For a report that raced with a cancellation: the
   * call returned just before the cancellation arrived, so the agent never saw the report.
   * `mayRepeat`: or the cancellation came after the answer, and the agent may have seen it (#67).
   */
  restore(report: Report, mayRepeat = false): void {
    if (this.hosted) return;
    // `Restore` in specs/Controller.tla and specs/Anchor.tla. Also once the session ended, or the report closed it: the next call takes the report again,
    // and closes the session again (#60).
    const session = this.session ?? this.closed;
    if (!session) return;
    // specs/CommandTracking.tla, Restore: a report belongs only to its originating session.
    if (report.sessionId !== session.sessionId) return;
    if (!this.session) {
      session.ended = true;
      this.session = session;
      this.closed = undefined;
    }
    const commentary = report.commentaryChanged;
    // specs/NavigatorCommentary.tla, Restore: never revive an older notice.
    if (!session.ended && commentary?.noticeId === session.commentaryGeneration) session.commentaryPending = true;
    const notice = report.navigator;
    // specs/Navigator.tla, Restore: do not revive a superseded notice.
    if (!session.ended && session.scene.turn === 'programmer' && notice?.noticeId !== undefined) {
      if (
        notice.wakeReason === 'typing_pause' &&
        this.navigatorCommentary !== 'silent' &&
        notice.noticeId === session.navigatorGeneration
      ) {
        session.navigatorReady = true;
      }
    }
    session.finished.unshift(...report.batches);
    const hasNotice = session.events.some((event) => event.kind === 'worker_notice');
    const restoredNotice = report.events.findLast((event) => event.kind === 'worker_notice' && event.id === this.workerActivityId);
    session.events.unshift(...report.events.filter((event) => event.kind !== 'worker_notice'));
    if (!hasNotice && restoredNotice !== undefined) session.events.unshift(restoredNotice);
    // specs/MessageReceipt.tla, RestoreUnseen and RestoreRepeat: only a report the agent never saw makes its messages
    // wait again; one it may have seen keeps them received, for good (GuardSticky).
    if (mayRepeat) {
      for (const id of receiptsOf(report.events)) {
        this.maySeen.add(id);
      }
    } else {
      this.postReceipts(report.events, /* received= */ false);
    }
    if (mayRepeat) session.mayRepeat = true;
    if (report.events.some(interrupting) || report.batches.some((b) => b.status !== 'completed')) markStale(session);
    // A step that never queued its batch: its rejection is the only report of it.
    if (report.rejected) {
      session.held.push({ rejected: report.rejected, mayRepeat });
      markStale(session);
    }
    this.update();
  }

  // ---- Programmer input --------------------------------------------------

  /**
   * Records a message from the programmer. `selection`: code they had selected, sent along with it. To an active or a suspended session
   * (specs/Resume.tla, `SendMessage`); the next report takes it to the agent (`Report`). `resume`: a reply from the panel, which
   * ends every pause; they end before a waiting agent is answered, so its report does not say playback is paused (#125).
   */
  userMessage(text: string, selection?: SharedSelection, defer = false, { resume = false }: { resume?: boolean } = {}): void {
    const session = this.activeSession();
    if (!session) return;
    if (this.hosted) {
      if (session.suspended) {
        this.panel.post({ type: 'say', text: 'The hosted conversation is suspended.' });
        return;
      }
      this.panel.post({ type: 'programmer', text });
      // An active hosted session always has a conversation; suspension clears it.
      // oxlint-disable-next-line typescript/no-non-null-assertion
      const conversation = this.conversation!;
      void conversation.send(text).catch((error: unknown) => {
        if (this.conversation === conversation && this.hosted) {
          this.panel.post({ type: 'say', text: hostedFailureNotice(error) });
        }
      });
      if (resume) this.resume(undefined, { reveal: false });
      return;
    }
    const attentionGranted = this.attention === 'granted';
    this.releaseAttention();
    // specs/MessageReceipt.tla, Send: the panel shows the message waiting until a report carries it.
    const receipt = this.nextReceipt++;
    const event: PendingEvent = selection
      ? { kind: 'message', text, selection: this.excerpt(session, selection), receipt }
      : { kind: 'message', text, receipt };
    this.panel.post({ type: 'programmer', text, ref: selection && this.ref(selection), receipt });
    // specs/DeferredMessage.tla, SendDeferred: hold the event until the current action finishes.
    if (defer && !attentionGranted && session.queue[0]?.state === 'playing' && !session.timeline.isInterrupted) {
      session.deferredMessages.push(event);
    } else {
      this.flushDeferred(session);
      session.events.push(event);
      this.interrupt(session);
    }
    // specs/ReplyReport.tla, SendReply: the pauses end before update() answers a waiting listen (NoPausedReply).
    if (resume) this.resume(undefined, { reveal: false });
    this.update();
  }

  userInterrupt(): void {
    const session = this.activeSession();
    if (!session) return;
    if (!this.hosted) {
      this.flushDeferred(session);
      session.events.push({ kind: 'interrupt' });
    }
    this.panel.post({ type: 'interrupt' });
    this.interrupt(session);
    this.update();
  }

  /** Records a change the programmer made. `changes` are applied in order, each to the result of the previous. */
  userEdit(file: string, before: string, after: string, changes: Change[], autoTakeTurn = false): void {
    if (this.hosted) return;
    const session = this.activeSession();
    if (!session) return;
    if (session.scene.turn === 'agent') this.flushDeferred(session);
    const recorded = this.recordEdit(session, file, before, after, changes, 'programmer');
    if (session.scene.turn === 'agent') {
      // specs/AutoTakeTurn.tla, Type: record edit and turn before interrupt can publish.
      const takeTurn = autoTakeTurn && !session.suspended && before !== after;
      if (takeTurn) {
        session.scene.turn = 'programmer';
        session.navigatorGeneration = ++this.noticeGeneration;
        session.scene.focus = 'cursor';
        session.events.push({ kind: 'turn', to: 'programmer' });
      }
      recorded.interrupted = true;
      // specs/Player.tla, `TypeBefore` and `TypeAfter`, and specs/Rehearsal.tla, `EditAsProgrammer`: the edit
      // interrupts playback.
      if (takeTurn) this.autoTurnTransitions++;
      try {
        this.interrupt(session);
        if (takeTurn && this.activeSession() === session && this.turn === 'programmer') {
          this.panel.post({ type: 'turn', to: 'programmer' });
        }
      } finally {
        if (takeTurn) this.autoTurnTransitions--;
      }
    } else {
      if (!session.stale) {
        for (const batch of session.queue) followChange(batch.after, file, after, changes);
      }
      // Interrupting nothing (specs/Controller.tla, `EditQuietly`). Typing again: the pause the timer marked is
      // over, so wait for the next (specs/Navigator.tla, `EditAsProgrammer`).
      session.navigatorReady = false;
      session.navigatorGeneration = ++this.noticeGeneration;
      clearTimeout(session.navigatorTimer);
      if (this.navigatorCommentary !== 'silent') this.armNavigator(session);
    }
    this.update();
  }

  /** Arms a typing-pause report for the current programmer turn. */
  private armNavigator(session: Session): void {
    session.navigatorTimer = setTimeout(() => {
      // specs/SilentNavigator.tla, Fire: silent mode cannot publish a pause.
      if (this.session !== session || session.scene.turn !== 'programmer' || this.navigatorCommentary === 'silent') return;
      session.navigatorReady =
        session.navigatorObserved || session.events.some((event) => isRecorded(event) && event.before !== event.after);
      this.pump();
    }, this.config.navigatorIdleMs);
  }

  /**
   * Records a change the programmer didn't make: by a tool, a formatter, or on disk. It interrupts if the
   * playing or queued batches edit the file, since they were planned against the text before it.
   * Otherwise it's just reported, and the queued rehearsals follow it. A file changed
   * on disk: specs/Reload.tla, `Reload`.
   */
  otherEdit(file: string, before: string, after: string, reported: Change[]): void {
    if (this.hosted) return;
    const session = this.activeSession();
    if (!session) return;
    // A file reloaded from disk comes as one change spanning lines that didn't change (#65).
    const changes = lineChanges(before, reported);
    const planned = session.queue.some((b) => b.after.edits.has(file));
    // The queued rehearsals follow it, reading the file's line identities from the editor (specs/Rehearsal.tla,
    // `EditAsOther`).
    if (!planned) {
      for (const b of session.queue) {
        followChange(b.after, file, after, changes);
      }
    }
    if (planned) this.flushDeferred(session);
    const recorded = this.recordEdit(session, file, before, after, changes, 'other');
    if (planned) {
      recorded.interrupted = true;
      this.interrupt(session);
    }
    this.update();
  }

  /**
   * Records an edit, and returns its event. Edits to a file are reported as one diff, as the programmer's if any of
   * them was (specs/EditEvents.tla: `Record`, for `EditAsProgrammer` and `EditAsOther`).
   */
  private recordEdit(
    session: Session,
    file: string,
    before: string,
    after: string,
    changes: Change[],
    by: RecordedEdit['by'],
  ): RecordedEdit {
    session.lines.of(file, before);
    for (const change of changes) {
      session.player.transform(file, change);
      session.lines.apply(file, change);
    }
    const pending = pendingEdit(session, file);
    if (pending) {
      pending.after = after;
      if (by === 'programmer') pending.by = 'programmer';
      return pending;
    }
    const event: RecordedEdit = { kind: 'edit', file, by, before, after };
    session.events.push(event);
    this.trace?.(`edit ${file} by ${by}`);
    return event;
  }

  takeTurn(): void {
    if (this.hosted) return;
    const session = this.activeSession();
    if (!session || session.scene.turn === 'programmer') return;
    this.releaseAttention();
    if (this.activeSession() !== session) return;
    session.scene.turn = 'programmer';
    session.navigatorGeneration = ++this.noticeGeneration;
    session.scene.focus = 'cursor';
    this.flushDeferred(session);
    session.events.push({ kind: 'turn', to: 'programmer' });
    this.panel.post({ type: 'turn', to: 'programmer' });
    // specs/Turns.tla and specs/Rehearsal.tla, `ChangeTurn`: the turn changes, and playback is interrupted.
    this.interrupt(session);
    this.update();
  }

  /**
   * Hands the turn back to the agent, with what the programmer said, if anything. `resume`: the handback ends every pause,
   * before a waiting agent is answered, so its report does not say playback is paused (#125).
   */
  handBack(message?: string, selection?: SharedSelection, { resume = false }: { resume?: boolean } = {}): void {
    const session = this.activeSession();
    if (!session || session.scene.turn === 'agent') return;
    session.scene.turn = 'agent';
    session.navigatorObserved = false;
    session.navigatorReady = false;
    session.navigatorGeneration = ++this.noticeGeneration;
    clearTimeout(session.navigatorTimer);
    const event: Receipted = { kind: 'turn', to: 'agent' };
    if (message !== undefined) event.message = message;
    if (selection) event.selection = this.excerpt(session, selection);
    // specs/MessageReceipt.tla, Send: a handback that says something waits for its report like a message.
    const receipt = message !== undefined || selection !== undefined ? this.nextReceipt++ : undefined;
    if (receipt !== undefined) event.receipt = receipt;
    this.flushDeferred(session);
    session.events.push(event);
    this.panel.post({
      type: 'turn',
      to: 'agent',
      message,
      ref: selection && this.ref(selection),
      ...(receipt === undefined ? {} : { receipt }),
    });
    // specs/Turns.tla and specs/Rehearsal.tla: plain handback preserves navigator work.
    if (message !== undefined || selection !== undefined) this.interrupt(session);
    // specs/ReplyReport.tla, SendReply: the pauses end before update() answers a waiting listen (NoPausedReply).
    if (resume) this.resume();
    this.update();
  }

  /** Ends the session, the programmer's way, active or suspended: specs/Resume.tla, `EndByProgrammer`. */
  endSession(): void {
    if (this.hosted) {
      const conversation = this.conversation;
      void this.endHosted().catch(() => {
        if (this.hosted && this.conversation === conversation) {
          this.panel.post({ type: 'say', text: 'The hosted conversation could not be stopped.' });
        }
      });
      return;
    }
    const session = this.activeSession();
    if (!session) return;
    if (session.suspended) {
      // No agent is there to take a final report: it's over now (specs/Bridge.tla, `EndSuspended`).
      this.close(session);
      this.panel.post({ type: 'session', active: false, reason: 'programmer' });
      return;
    }
    // `EndByProgrammer` in specs/Bridge.tla and specs/Controller.tla: its last report, to the owner's next call, closes it
    // (`End` in specs/Serialize.tla).
    session.ended = true;
    this.diagnostic({ kind: 'session', state: 'ended' });
    this.flushDeferred(session);
    session.events.push({ kind: 'end' });
    this.interrupt(session);
    this.panel.post({ type: 'session', active: false, reason: 'programmer' });
    this.update();
  }

  /**
   * Suspends the session: the agent is gone (the relay disconnected), so it waits for a `start` from its
   * directory, or for the programmer to end it (#25, specs/Resume.tla, `Disconnect`).
   */
  disconnect(): void {
    if (this.hosted) return;
    const session = this.session;
    this.closed = undefined;
    if (this.call) {
      clearTimeout(this.call.timer);
      this.call.reject(new ToolError('no_session', 'Disconnected.'));
      this.call = undefined;
    }
    if (!session) return;
    if (session.ended) {
      this.close(session);
      return;
    }
    // Nothing plays without its agent: what's queued is discarded, and reported once it's back.
    this.interrupt(session);
    session.suspended = true;
    this.diagnostic({ kind: 'session', state: 'suspended' });
    this.trace?.('session suspended: the agent disconnected');
    this.panel.post({ type: 'session', active: true, task: session.task, suspended: true });
    this.update();
  }

  /** Reports the pause reasons derived from their respective owners. */
  private reportPause(): void {
    const reasons: PauseReason[] = [...this.pauseReasons];
    if (this.attention === 'granted') reasons.push('attention');
    this.diagnostic({ kind: 'pause', paused: reasons.length > 0, reasons });
  }

  /** Requests the floor, or cancels a pending request. */
  requestAttention(): void {
    if (this.hosted) return;
    const session = this.activeSession();
    if (session === undefined || session.suspended) return;
    if (session.scene.turn === 'programmer') {
      // specs/HandHelp.tla, Request: reuse the ordinary message and receipt path.
      const cursor = this.editor.programmerCursor();
      const root = session.scene.root;
      const inside = cursor === undefined || root === undefined ? undefined : withinFolder(root, cursor.file);
      const location = inside === undefined ? undefined : this.displayPath(session, inside);
      // Reject control characters so the location cannot add lines to the message.
      // oxlint-disable-next-line no-control-regex -- control characters are exactly what is unsafe here.
      const safe = location !== undefined && location !== '' && !/[\u0000-\u001F\u007F-\u009F]/u.test(location);
      const suffix = safe && cursor !== undefined ? ` (${location}:${cursor.line}:${cursor.column})` : '';
      this.userMessage(`Can you give me a hint here?${suffix}`);
      return;
    }
    if (this.attention === 'requested') {
      this.releaseAttention();
      return;
    }
    if (this.attention === 'granted') return;
    this.attention = 'requested';
    this.attentionWait = new Promise<void>((resolve) => {
      this.attentionRelease = resolve;
    });
    this.panel.post({ type: 'attention', state: 'requested' });
    if (!session.running) void this.attentionBoundary(session, session.player.currentSpeech);
  }

  /** Grants only at a safe boundary, after existing speech drains. */
  private async attentionBoundary(session: Session, speech: Promise<void>): Promise<void> {
    if (this.attention === 'none') return;
    const wait = this.attentionWait;
    if (this.attention === 'requested') {
      // specs/Attention.tla, Drain and Grant: cancellation wins over a slow voice.
      await Promise.race([speech, wait]);
      if (this.session !== session) return;
      if (wait !== this.attentionWait || this.attentionState() !== 'requested') {
        return this.attentionBoundary(session, speech);
      }
      this.attention = 'granted';
      this.reportPause();
      if (this.session !== session) return;
      if (this.attentionState() !== 'granted' || wait !== this.attentionWait) {
        return this.attentionBoundary(session, speech);
      }
      this.panel.post({ type: 'attention', state: 'granted' });
      this.render();
      if (this.attentionState() !== 'granted' || wait !== this.attentionWait) {
        return this.attentionBoundary(session, speech);
      }
      this.panel.post({ type: 'say', text: "What's up?" });
      this.pump();
      if (this.attention === 'granted' && wait === this.attentionWait && this.pauseReasons.size === 0) {
        void this.narration?.attentionCue().catch(() => {});
      }
    }
    await wait;
    if (this.session === session && this.attentionState() !== 'none') {
      await this.attentionBoundary(session, speech);
    }
  }

  /** Reads attention after an asynchronous boundary. */
  private attentionState(): 'none' | 'requested' | 'granted' {
    return this.attention;
  }

  /** Releases only the attention hold and invalidates its pending grant. */
  private releaseAttention(): void {
    if (this.attention === 'none') return;
    const granted = this.attention === 'granted';
    const release = this.attentionRelease;
    this.attention = 'none';
    this.attentionRelease = undefined;
    const releasedWait = Promise.resolve();
    this.attentionWait = releasedWait;
    release?.();
    if (granted) {
      this.narration?.cancel();
      this.reportPause();
    }
    if (this.attentionWait === releasedWait) this.panel.post({ type: 'attention', state: 'none' });
    this.render();
  }

  /** Adds a pause reason, and pauses playback (specs/Timeline.tla, `Pause`). */
  pause(reason: PauseReason = 'programmer'): void {
    const changed = !this.pauseReasons.has(reason);
    if (changed) this.trace?.(`pause ${reason}`);
    this.pauseReasons.add(reason);
    if (changed) this.reportPause();
    this.session?.timeline.pause();
    this.narration?.pause();
    this.render();
  }

  /** Shows the agent cursor without changing playback or turn. */
  revealCursor(): void {
    // specs/RevealCursor.tla, `Request`: navigation does not change session state.
    this.editor.revealCursor();
  }

  /**
   * Removes one pause reason, or all of them. Playback continues when none are left (specs/Timeline.tla, `Resume`).
   * `reveal`: bring the view back to what it follows, as the Resume button does; a reply doesn't (specs/PointFocus.tla,
   * `SendReply`, issue 125).
   */
  resume(reason?: PauseReason, { reveal = true }: { reveal?: boolean } = {}): void {
    if (reason === undefined && this.attention !== 'none') {
      this.releaseAttention();
      return;
    }
    if (this.pauseReasons.size === 0) return;
    const before = this.pauseReasons.size;
    const lookedAway = this.pauseReasons.has('away');
    if (reason === undefined || this.pauseReasons.has(reason)) this.trace?.(`resume ${reason ?? 'all'}`);
    if (reason === undefined) {
      this.pauseReasons.clear();
    } else {
      this.pauseReasons.delete(reason);
    }
    if (this.pauseReasons.size !== before) {
      this.reportPause();
    }
    if (this.pauseReasons.size > 0) return;
    this.narration?.resume();
    const session = this.session;
    if (session) {
      // A point the programmer looked away from is stale: from now on the view follows the cursor,
      // not it (specs/PointFocus.tla, `ResumeAll`). The editor is told before a reveal targets it.
      if (lookedAway && session.scene.focus === 'point') {
        session.scene.focus = 'cursor';
        this.render();
      }
      if (reveal && session.scene.turn === 'agent' && (session.scene.cursor || session.scene.point)) this.editor.reveal();
      session.timeline.resume();
    }
    this.render();
  }

  setSpeed(speed: number): void {
    this.speed = speed;
  }

  /** Returns how long follow mode's scroll glides over `lines` lines, at the playback speed (#123). */
  glideMs(lines: number): number {
    return glideDuration(this.config.timing, lines, this.speed);
  }

  /** Finishes only the current message's reading delay, without ending a pause. */
  finishReading(id: number): void {
    const session = this.activeSession();
    if (session === undefined || session.suspended || session.scene.turn !== 'agent' || this.pauseReasons.size > 0) return;
    if (session.player.isCurrentReading(id)) session.timeline.finish();
  }

  /** Holds or releases only the matching reading delay, preserving pauses. */
  holdReading(id: number, held: boolean): void {
    const session = this.session;
    if (session === undefined) return;
    if (held && (session.ended || session.suspended || session.scene.turn !== 'agent' || this.pauseReasons.size > 0)) return;
    if (!session.player.isCurrentReading(id)) return;
    if (held) session.timeline.hold();
    else session.timeline.release();
  }

  /** Releases a reading hold belonging to a disposed panel. */
  releaseReadingHold(): void {
    const session = this.session;
    if (session !== undefined && session.player.hasCurrentReading()) session.timeline.release();
  }

  /** Sets the granularity used by the next typing action. */
  setCodePlayback(mode: import('./typing').CodePlayback): void {
    this.codePlayback = mode;
  }

  setReadingSpeed(speed: number): void {
    this.readingSpeed = speed;
  }

  /** Sets the timeouts given, in milliseconds: a test sets `TEST_TIMEOUTS`, which it can wait out. */
  setTimeouts(overrides: Partial<Timeouts>): void {
    this.config = { ...this.config, ...overrides };
  }

  setConfirmCommands(confirm: boolean): void {
    this.config = { ...this.config, confirmCommands: confirm };
  }

  /** Returns the current session's automatic command approvals. */
  get commandApprovals(): { all: boolean; commands: string[]; confirmationRequired: boolean } {
    const scene = this.session?.ended === true ? undefined : this.session?.scene;
    return {
      all: scene?.allowAllCommands === true,
      commands: scene === undefined ? [] : [...scene.allowedCommands],
      confirmationRequired: this.config.confirmCommands,
    };
  }

  /** Revokes automatic approvals without changing a pending or running command. */
  revokeCommandApprovals(): void {
    const scene = this.session?.scene;
    if (scene === undefined) return;
    // specs/CommandApproval.tla, Revoke: clear both forms of session grant.
    scene.allowedCommands.clear();
    scene.allowAllCommands = false;
    this.onChange?.();
  }

  /** Resolves a path the agent gave against the session's root: for a file the bridge reads itself. */
  resolveFile(file: string): string {
    return this.resolvePath(this.requireExternalSession(), file);
  }

  /**
   * Hands a passage of the agent's own to the calibration, its `calibrate` tool, through `arm`: the editor's
   * calibration, false while one is under way (#109, specs/Calibration.tla).
   */
  calibrate(passage: Passage, arm: (passage: Passage) => boolean): Report {
    const session = this.requireExternalSession();
    if (!arm(passage)) throw new ToolError('calibration_busy', 'A calibration is already under way in the Pair panel.');
    return { batches: [], events: [], turn: session.scene.turn, sessionId: session.sessionId };
  }

  /**
   * Takes the programmer's answer to a `run` waiting for confirmation. The scope can allow this run,
   * this exact command, or all commands for the rest of this session.
   */
  decideRun(id: number, run: boolean, scope: 'once' | 'command' | 'all' = 'once'): void {
    const session = this.session;
    if (!session) return;
    const c = session.confirming;
    if (c?.id !== id || session.ended || session.suspended || session.timeline.signal.aborted) return;
    // specs/CommandApproval.tla, Decide: stale or declined decisions cannot grant approval.
    session.confirming = undefined;
    if (run && scope === 'command') session.scene.allowedCommands.add(c.command);
    if (run && scope === 'all') session.scene.allowAllCommands = true;
    c.decide(run);
  }

  /** Waits for the programmer's answer to a `run`, or an interruption. */
  private confirm(session: Session, id: number, command: string): Promise<boolean> {
    const signal = session.timeline.signal;
    // An interrupt during the save before it: the abort event has fired already.
    if (signal.aborted) return Promise.resolve(false);
    let ownConfirmation: Session['confirming'];
    return new Promise<boolean>((resolve) => {
      function abort(): void {
        resolve(false);
      }
      ownConfirmation = {
        id,
        command,
        decide: (run) => {
          signal.removeEventListener('abort', abort);
          resolve(run);
        },
      };
      session.confirming = ownConfirmation;
      signal.addEventListener('abort', abort, { once: true });
    }).finally(() => {
      if (session.confirming === ownConfirmation) session.confirming = undefined;
    });
  }

  /** Sets the timing: the calibration's overrides on top of the default. */
  setTiming(overrides: unknown): void {
    this.config = { ...this.config, timing: withOverrides(defaultTiming, overrides) };
  }

  /** Returns whether the session's agent is gone, so a `start` from its directory takes it up again (#25). */
  get isSuspended(): boolean {
    return this.session?.suspended === true;
  }

  get isActive(): boolean {
    return this.activeSession() !== undefined;
  }

  get isPaused(): boolean {
    return this.pauseReasons.size > 0 || this.attention === 'granted';
  }

  /** Whether the hand has reached its safe, held boundary. */
  get isAttentionGranted(): boolean {
    return this.attention === 'granted';
  }

  get turn(): Turn | undefined {
    return this.activeSession()?.scene.turn;
  }

  // ---- Calls and reports -------------------------------------------------

  /** Runs tool calls one at a time. A call cancelled while waiting its turn never runs. */
  private serialize(fn: () => Promise<Report>, signal?: AbortSignal): Promise<Report> {
    // `Call` in specs/ListenGrace.tla: the agent is calling, so it's listening; any call ends the grace (#194).
    this.openCalls++;
    this.endQuiet();
    this.endGrace();
    // specs/Serialize.tla, `Guard`: a call runs once the one before it has settled, unless it was aborted.
    function guarded(): Promise<Report> {
      return signal?.aborted === true ? Promise.reject(cancelled()) : fn();
    }
    // specs/NavigatorCommentary.tla, Deliver: project after asynchronous report preparation.
    const run = this.chain.then(guarded, guarded).then((report) => ({ ...report, navigatorCommentary: this.navigatorCommentary }));
    // The chain carries on past a call that failed; its caller got the rejection.
    this.chain = run.catch(() => {});
    // `GoAbsent` in specs/ListenGrace.tla: once the last open call settles, no call is open until the agent makes the next.
    const settled = () => {
      this.openCalls--;
      if (this.openCalls === 0 && this.session && !this.hosted) this.startQuiet();
    };
    void run.then(settled, settled);
    return run;
  }

  /** Plays a batch in memory, from where the queued batches leave off, or the editor as it is (specs/Rehearsal.tla, `Submit`). */
  private rehearse(session: Session, actions: Action[]): ReturnType<typeof rehearse> {
    const previous = session.queue.at(-1)?.after;
    const from =
      previous === undefined
        ? { scene: session.scene, texts: new Map(), lines: session.lines, edits: new Set<string>() }
        : { ...previous, scene: { ...previous.scene, turn: session.scene.turn } };
    return rehearse(
      this.editor,
      this.config,
      from,
      actions,
      (file, line, id) => session.seen.get(file)?.get(line) === id,
      this.codePlayback,
    );
  }

  /** Reports a batch that played in memory failed, without queuing it; nothing else changes. */
  private async rejectBatch(session: Session, failed: Failure, rehearsal: Awaited<ReturnType<typeof rehearse>>): Promise<Report> {
    const rejected: NonNullable<Report['rejected']> = { ...failed };
    if (rehearsal.result.code) rejected.code = rehearsal.result.code;
    for (const sighting of rehearsal.sightings) {
      this.saw(session, rehearsal.after.lines, sighting);
    }
    const report = { ...this.snapshot(session, /* waiting= */ false), rejected };
    this.trace?.(`report to step: ${describeReport(report)}`);
    this.render();
    return this.withCursor(session, report);
  }

  /** Reports a batch refused for not anchoring the cursor after a discarded one, without queuing it (#112, specs/Anchor.tla). */
  private rejectUnanchored(session: Session, anchor: CursorAnchor): Promise<Report> {
    const error = { kind: 'unanchored' as const, message: UNANCHORED };
    const rejected = { index: anchor.index, action: anchor.action, error };
    const report = { ...this.snapshot(session, /* waiting= */ false), rejected };
    this.trace?.(`report to step: ${describeReport(report)}`);
    this.render();
    return this.withCursor(session, report);
  }

  /** Refuses calls from the external bridge while a hosted session owns the window. */
  private requireExternalSession(): Session {
    if (this.hosted) throw new ToolError('session_active', 'A hosted conversation already owns this window.');
    return this.requireSession();
  }

  private requireSession(): Session {
    if (!this.session) {
      throw new ToolError('no_session', 'No pairing session is active. Call `start` to begin one.');
    }
    return this.session;
  }

  private activeSession(): Session | undefined {
    return this.session && !this.session.ended ? this.session : undefined;
  }

  /**
   * Blocks until the call is ready to report. Cancelling releases the call without taking a
   * report, so nothing is lost: a submitted batch stays queued and is reported on the next call.
   */
  private block(kind: Call['kind'], session: Session, opts: { batch?: Batch; summary?: string }, signal?: AbortSignal): Promise<Report> {
    // An abort that fired while the batch was rehearsed won't fire again (specs/Serialize.tla, `Rehearse`).
    if (signal?.aborted === true) return Promise.reject(cancelled());
    return new Promise((resolve, reject) => {
      const call: Call = {
        kind,
        session,
        ...opts,
        startedAt: Date.now(),
        resolve,
        reject,
        // specs/Navigator.tla, `Timeout`, for a listen; specs/Serialize.tla, `Timeout`.
        timer: setTimeout(
          () => {
            this.finishCall(call, /* timedOut= */ true);
          },
          kind === 'listen' && session.scene.turn === 'programmer'
            ? Math.min(this.config.maxBlockMs, NAVIGATOR_BLOCK_MS)
            : this.config.maxBlockMs,
        ),
      };
      this.call = call;
      // specs/Serialize.tla, `Cancel`: the listener releases the call only while it is this.call.
      // `Cancel` in specs/Controller.tla: a blocked call is released at once.
      signal?.addEventListener('abort', () => {
        if (this.call !== call) return;
        this.call = undefined;
        clearTimeout(call.timer);
        reject(cancelled());
        this.render();
      });
      this.update();
    });
  }

  private ready(call: Call, session: Session): boolean {
    if (session.ended) return true;
    if (call.kind === 'listen' && session.commentaryPending) return true;
    // An interrupted batch finishes promptly; wait for it, so the report says what was typed.
    if (session.queue[0]?.state === 'playing' && session.timeline.isInterrupted) return false;
    return callReady(session, call);
  }

  private pump(): void {
    if (this.autoTurnTransitions > 0) return;
    const call = this.call;
    // specs/Serialize.tla, `Return`.
    if (call && this.ready(call, call.session)) this.finishCall(call, /* timedOut= */ false);
  }

  /** Finishes the open call with a report: `Return` in specs/ListenGrace.tla, or `Timeout` for a listen that comes back with nothing to act on. */
  private finishCall(call: Call, timedOut: boolean): void {
    // specs/Serialize.tla, `Commit`.
    this.call = undefined;
    clearTimeout(call.timer);
    const session = call.session;
    if (call.kind === 'listen' && !session.ended && session.commentaryPending) {
      // specs/NavigatorCommentary.tla, Notice: leave other report evidence intact.
      session.commentaryPending = false;
      const report: Report = {
        batches: [],
        events: [],
        turn: session.scene.turn,
        commentaryChanged: { noticeId: session.commentaryGeneration },
        sessionId: session.sessionId,
      };
      if (this.pauseReasons.size > 0 || this.attention === 'granted') {
        report.paused = [...this.pauseReasons, ...(this.attention === 'granted' ? ['attention' as const] : [])];
      }
      this.render();
      this.trace?.(`report to listen: ${describeReport(report)}`);
      call.resolve(report);
      return;
    }
    // `Commit` in specs/Controller.tla. Nothing more to wait for once the session is ending.
    const events = session.events;
    const wakeReason = timedOut
      ? 'idle_timeout'
      : events.some((event) => event.kind === 'turn')
        ? 'turn_change'
        : events.some((event) => event.kind === 'message')
          ? 'message'
          : session.navigatorReady
            ? 'typing_pause'
            : undefined;
    if (call.kind === 'listen' && wakeReason === 'typing_pause') session.navigatorReady = false;
    const programmerCursor = this.editor.programmerCursor();
    const report = this.snapshot(
      session,
      /* waiting= */ timedOut && !session.ended && call.kind !== 'end',
      call.batch,
      /* retainEdits= */
      timedOut &&
        call.kind === 'listen' &&
        session.scene.turn === 'programmer' &&
        this.navigatorCommentary === 'silent' &&
        session.events.every((event) => event.kind === 'edit') &&
        session.finished.length === 0 &&
        session.held.length === 0,
    );
    if (call.kind === 'listen' && wakeReason === 'typing_pause') session.navigatorObserved = false;
    if (
      call.kind === 'listen' &&
      !session.ended &&
      wakeReason !== undefined &&
      (session.scene.turn === 'programmer' || events.some((event) => event.kind === 'turn'))
    ) {
      report.navigator = {
        wakeReason,
        elapsedMs: Math.max(0, Date.now() - call.startedAt),
        ...(wakeReason === 'typing_pause' ? { noticeId: session.navigatorGeneration } : {}),
        ...(programmerCursor === undefined
          ? {}
          : { programmerCursor: { ...programmerCursor, file: this.displayPath(session, programmerCursor.file) } }),
      };
    }
    // An ended session stays until its held rejections are out, one per report (specs/Controller.tla, `Commit` with DrainHeld).
    const closing = (session.ended && session.held.length === 0) || call.kind === 'end';
    if (closing) {
      // specs/Bridge.tla and specs/Resume.tla, `CloseEnded`, or `EndByAgent` for the agent's `end`; `this.closed` is
      // `restorable`.
      this.close(session);
      this.closed = session;
      if (call.kind === 'end' && !session.ended) {
        this.panel.post({ type: 'session', active: false, reason: 'agent', summary: call.summary });
      }
    }
    // `Timeout` in specs/ListenGrace.tla: nothing came back for the agent to act on.
    // With batches or events to report, a listen that times out starts no grace (`TimeoutWithNews`).
    const empty = report.batches.length === 0 && report.events.length === 0 && !report.rejected;
    if (call.kind === 'listen' && report.waiting && empty) this.startGrace();
    this.render();
    this.trace?.(`report to ${call.kind}: ${describeReport(report)}`);
    // specs/Serialize.tla, `HandBack`: the report is handed back after the commit.
    // `Deliver` in specs/Controller.tla, unless the agent canceled meanwhile: the relay hands the report back (`Bounce`).
    void this.withCursor(session, report, call.kind === 'step').then(call.resolve, () => {
      call.resolve(report);
    });
  }

  /** Starts the grace: the agent is only waiting, so "listening" stays a while (`Timeout` and `Expire` in specs/ListenGrace.tla). */
  private startGrace(): void {
    this.endGrace();
    this.grace = setTimeout(() => {
      this.grace = undefined;
      this.render();
    }, this.config.listenGraceMs);
  }

  /** Ends the grace: any call does (`Call`, `Read`, and `FailRehearsal` in specs/ListenGrace.tla, #194), and closing the session. */
  private endGrace(): void {
    if (this.grace) clearTimeout(this.grace);
    this.grace = undefined;
  }

  /** Starts the quiet: with no call open for absentMs, the agent isn't listening (`GoAbsent` in specs/ListenGrace.tla, #149). */
  private startQuiet(): void {
    this.endQuiet();
    this.quiet = setTimeout(() => {
      this.quiet = undefined;
      this.absent = true;
      this.render();
    }, this.config.absentMs);
  }

  /** Ends the quiet: a new call does (`Call` in specs/ListenGrace.tla). */
  private endQuiet(): void {
    if (this.quiet) clearTimeout(this.quiet);
    this.quiet = undefined;
    if (!this.absent) return;
    this.absent = false;
    this.render();
  }

  /** Adds the cursor's line to the report, unless it's where the agent last saw it, in a report's code or cursor. */
  private async withCursor(session: Session, report: Report, step = false): Promise<Report> {
    if (step && session.speechReminder.due() && this.narration?.ready !== undefined) {
      const ready = await this.narration.ready().catch(() => false);
      if (session.speechReminder.report(ready)) report = { ...report, speechReminder: true };
    }
    for (const b of report.batches) {
      const line = b.code?.lines.find((l) => l.text.includes(CURSOR_MARKER));
      if (b.code && line) session.seenCursor = `${b.code.file}:${line.number}:${line.text}`;
    }
    const cursor = session.scene.cursor;
    if (!cursor) return report;
    const shown = await session.player.codeAt(cursor);
    const key = `${shown.code.file}:${shown.cursorLine.number}:${shown.cursorLine.text}`;
    if (key === session.seenCursor) return report;
    session.seenCursor = key;
    this.saw(session, session.lines, shown.sighting);
    return { ...report, cursor: shown.code };
  }

  /**
   * Records that the agent was shown lines: it knows which line each number is, while it stays that line's.
   * `lines`: of the version shown, which may be a batch's, as it will play or would have.
   */
  private saw(session: Session, lines: LineIds, { file, text, lines: numbers }: Sighting): void {
    const shown = new Set(numbers);
    let seen = session.seen.get(file);
    if (!seen) {
      seen = new Map<number, number>();
      session.seen.set(file, seen);
    }
    for (const [i, id] of lines.of(file, text).entries()) {
      if (shown.has(i + 1)) seen.set(i + 1, id);
    }
  }

  /** Posts the receipts of the programmer's messages among `events`, if any, as received or waiting again (#117). */
  private postReceipts(events: readonly Event[], received: boolean): void {
    const ids = receiptsOf(events).filter((id) => received || !this.maySeen.has(id));
    if (ids.length > 0) this.panel.post({ type: 'receipt', ids, received });
  }

  /** Takes everything not yet reported. `submitted`: the batch the call submitted, if any. */
  private snapshot(session: Session, waiting: boolean, submitted?: Batch, retainEdits = false): Report {
    const batches = session.finished.toSorted((a, b) => a.id - b.id);
    // The agent planned against where these would have ended; the cursor is where they stopped (#112,
    // specs/Anchor.tla, `StopShort`; a batch that completed is `Complete`).
    if (batches.some((b) => b.status !== 'completed')) session.anchorNeeded = true;
    const events: Event[] = [];
    for (const e of session.events) {
      if (e.kind !== 'edit') {
        events.push(e);
        continue;
      }
      if (retainEdits) continue;
      if (!isRecorded(e)) {
        // Restored from a report, with its diff (`restore`).
        events.push({ kind: 'edit', file: e.file, diff: e.diff, by: e.by, ...(e.omitted === undefined ? {} : { omitted: e.omitted }) });
        continue;
      }
      const { before, after } = e;
      // An edit that interrupted stays, with no diff, though it was undone: the agent has to know
      // why its batches were discarded, and a `listen` woke for it (specs/EditEvents.tla, `Report`).
      if (before === after && !interrupting(e)) continue;
      const file = this.displayPath(session, e.file);
      if (before === after) {
        events.push({ kind: 'edit', file, diff: '', by: e.by });
      } else {
        const shown = numberedDiff(file, before, after);
        if (session.lines.matches(e.file, after)) {
          this.saw(session, session.lines, { file: e.file, text: after, lines: shown.lines });
        }
        if (session.scene.turn === 'programmer') session.navigatorObserved = true;
        events.push({ kind: 'edit', file, diff: shown.diff, by: e.by, ...(shown.omitted === undefined ? {} : { omitted: shown.omitted }) });
      }
    }
    session.finished = [];
    // specs/Resume.tla, `Report`: a message from the programmer goes out with these events.
    // specs/SilentNavigator.tla, Timeout: retain edits for the next actionable report.
    if (!retainEdits) session.events = [];
    // specs/Rehearsal.tla, `Report`: the agent now knows of the interrupt. A batch it left still playing would
    // plan the next batch from where it was rehearsed, so `stale` waits for it to end (#219, `EndStale`).
    if (session.queue.length === 0) {
      session.stale = false;
      session.staleReported = false;
    } else if (session.stale) {
      session.staleReported = true;
    }

    const report: Report = { batches, events, turn: session.scene.turn, sessionId: session.sessionId };
    // specs/MessageReceipt.tla, Report: the messages this report carries are received.
    this.postReceipts(events, /* received= */ true);
    const commands: NonNullable<Report['commands']> = [...session.player.backgroundCommands];
    const confirming = session.confirming;
    if (confirming !== undefined) commands.push({ id: confirming.id, command: confirming.command, phase: 'confirm' });
    else if (session.player.command !== undefined) commands.push(session.player.command);
    if (commands.length > 0) report.commands = commands;
    if (submitted && submitted.state !== 'done') report.submitted = { id: submitted.id, status: submitted.state };
    if (waiting) report.waiting = true;
    // The agent's batches are held: it's told why, so it can say so or wait (#149).
    if (this.pauseReasons.size > 0 || this.attention === 'granted') {
      report.paused = [...this.pauseReasons, ...(this.attention === 'granted' ? ['attention' as const] : [])];
    }
    if (session.mayRepeat) report.repeated = true;
    session.mayRepeat = false;
    // A rejection handed back by `restore`, one per report: while more are held, new batches are still discarded
    // (specs/Anchor.tla, `TakeHeld`).
    const held = session.held.shift();
    if (held) report.rejected = held.rejected;
    // Its own mark: a report before it may have taken session.mayRepeat (specs/Controller.tla, `Commit` with MarkHeld).
    if (held?.mayRepeat === true) report.repeated = true;
    if (session.held.length > 0) markStale(session);
    return report;
  }

  private close(session: Session): void {
    this.clearWorker(true);
    this.releaseAttention();
    this.trace?.('session closed');
    this.diagnostic({ kind: 'session', state: 'ended' });
    this.session = undefined;
    this.narration?.cancel();
    // specs/FacepalmSubscription.tla, `Retire`: ending the session, the agent's own end, or a
    // session replacement all close here, the one place a session's resources are torn down (#138).
    this.options.facepalm?.retire();
    session.timeline.interrupt();
    this.editor.cleanupIdleTerminals();
    clearTimeout(session.navigatorTimer);
    this.endGrace();
    this.endQuiet();
    this.editor.renderPoint(undefined);
    this.render();
  }

  // ---- Queue ---------------------------------------------------------------

  private discard(session: Session, batch: Batch): void {
    batch.state = 'done';
    batch.result = { id: batch.id, status: 'discarded', unplayed: batch.actions };
    session.finished.push(batch.result);
    this.trace?.(`batch ${batch.id} discarded`);
  }

  /**
   * Stops playback and discards everything queued behind it (specs/Controller.tla: `Interrupted`, in `Interrupt` and
   * `EndByProgrammer`; specs/Actions.tla and specs/Serialize.tla, `Interrupt`). A batch already playing plays on and may complete
   * (specs/Rehearsal.tla, `QueuesAfterInterrupt`, #151).
   */
  private flushDeferred(session: Session): void {
    // specs/DeferredMessage.tla, Urgent: preserve replies when an immediate stop arrives.
    session.events.push(...session.deferredMessages.splice(0));
  }

  private interrupt(session: Session): void {
    this.clearWorker(true);
    this.releaseAttention();
    this.flushDeferred(session);
    this.narration?.cancel();
    markStale(session);
    const discarded = session.queue.filter((b) => b.state === 'queued').map((b) => b.id);
    const playing = session.queue.find((b) => b.state === 'playing');
    this.trace?.(`interrupt: discarding [${discarded.join(', ')}]${playing ? `, batch ${playing.id} plays on` : ''}`);
    for (const b of session.queue) {
      if (b.state === 'queued') this.discard(session, b);
    }
    session.queue = session.queue.filter((b) => b.state !== 'done');
    session.timeline.interrupt();
  }

  private update(): void {
    this.render();
    this.pump();
  }

  // ---- Playback ------------------------------------------------------------

  private kick(session: Session): void {
    if (!session.running) void this.run(session);
  }

  private async run(session: Session): Promise<void> {
    session.running = true;
    try {
      while (this.session === session) {
        const batch = session.queue[0];
        if (!batch) break;
        // specs/Controller.tla: `Play`, then `Complete` once it has played.
        this.startHead(session);
        this.render();
        const playback = session.player.play(batch.id, batch.actions);
        const rejectWorker = batch.workerReject;
        const played =
          rejectWorker === undefined
            ? await playback
            : await playback.catch((error: unknown) => {
                session.queue = session.queue.filter((queued) => queued !== batch);
                this.interrupt(session);
                rejectWorker(error);
                this.update();
                return undefined;
              });
        if (played === undefined) continue;
        const { result, sightings, editedFiles } = played;
        if (this.session !== session) {
          batch.workerResolve?.(result);
          break;
        }
        if (session.deferredMessages.length > 0) this.interrupt(session);
        // specs/Diagnostics.tla, `Finish`: inspect only files actually edited; checks remain advisory.
        for (const file of editedFiles) {
          try {
            const checked = await this.editor.diagnostics(file);
            if (this.session !== session) break;
            if (checked.diagnostics.length > 0) {
              result.diagnostics = [
                ...(result.diagnostics ?? []),
                ...checked.diagnostics.map((diagnostic) => ({ ...diagnostic, file: this.displayPath(session, file) })),
              ];
            }
            // specs/Diagnostics.tla, `Finish`: the general snapshot caveat is sent once per session.
            const warnings = checked.warnings.filter((warning) => {
              if (warning !== DIAGNOSTIC_SNAPSHOT_WARNING) return true;
              if (session.diagnosticSnapshotWarned) return false;
              session.diagnosticSnapshotWarned = true;
              return true;
            });
            if (warnings.length > 0) result.warnings = [...(result.warnings ?? []), ...warnings];
          } catch {
            result.warnings = [...(result.warnings ?? []), 'Diagnostics unavailable for an edited file.'];
          }
        }
        if (this.session !== session) {
          batch.workerResolve?.(result);
          break;
        }
        // It played as it did in memory, so the lines it typed are the ones later batches were rehearsed with
        // (specs/Rehearsal.tla, `Play`).
        if (result.status === 'completed') session.lines.adopt(batch.after.lines);
        for (const sighting of sightings) {
          this.saw(session, session.lines, sighting);
        }
        // specs/Serialize.tla, `Played`: batches finish in queue order.
        batch.state = 'done';
        batch.result = result;
        this.trace?.(`batch ${batch.id} ${result.status}`);
        session.queue = session.queue.filter((b) => b !== batch);
        if (batch.workerResolve === undefined) {
          await this.markFacepalmBeat(session, batch, result);
          session.finished.push(result);
        } else {
          if (result.status === 'completed') this.workerActivity('batchDone', 'Worker batch finished.');
          batch.workerResolve(result);
        }
        // specs/Rehearsal.tla, `FailPlay`: a batch that didn't complete interrupts the queue behind it.
        if (result.status !== 'completed') this.interrupt(session);
        // specs/Rehearsal.tla, `EndStale`: the batch an interruption left playing has ended, and it was reported (#219).
        if (session.staleReported) {
          session.stale = false;
          session.staleReported = false;
        }
        // Mark the next batch as playing before reporting, so the report says so.
        this.startHead(session);
        this.update();
      }
    } finally {
      session.running = false;
      if (this.session === session && this.attention === 'requested') {
        void this.attentionBoundary(session, session.player.currentSpeech);
      }
    }
  }

  /**
   * Marks a Facepalm beat for a batch that asked a question or proposed a change, and attaches its
   * read to the batch's own report and to the panel (specs/FacepalmSubscription.tla, `MarkBeat`,
   * `Answer`; #83). A no-op with no `FacepalmPort`, with neither action, or once the session this
   * batch played on has ended or been replaced while the beat's window played out.
   */
  private async markFacepalmBeat(session: Session, batch: Batch, result: BatchResult): Promise<void> {
    const facepalm = this.options.facepalm;
    if (facepalm === undefined) return;
    const played = result.unplayed === undefined ? batch.actions : batch.actions.slice(0, batch.actions.length - result.unplayed.length);
    const kind = facepalmBeatKind(played);
    if (kind === undefined) return;
    const cue = await facepalm.markBeat(kind, FACEPALM_DEFAULT_BEAT_MS);
    if (cue === undefined || this.session !== session || session.ended) return;
    result.facepalm = cue;
    this.panel.post({ type: 'facepalmCue', id: cue.id, feeling: cue.feeling, feelings: cue.feelings });
  }

  /** Starts the next batch, with the timeline reset: specs/Turns.tla, `StartHead`. */
  private startHead(session: Session): void {
    const head = session.queue[0];
    if (head?.state !== 'queued') return;
    head.state = 'playing';
    this.trace?.(`batch ${head.id} playing`);
    session.timeline.reset();
  }

  // ---- Shared selections ---------------------------------------------------

  private excerpt(session: Session, selection: SharedSelection): Excerpt {
    return { ...selection, file: this.displayPath(session, selection.file) };
  }

  private ref(selection: SharedSelection): Ref {
    return { file: this.editor.displayPath(selection.file), line: selection.from.line, endLine: selection.to.line };
  }

  // ---- Paths ---------------------------------------------------------------

  private resolvePath(session: Session, file: string): string {
    return agentPath(this.editor, file, session.scene.root);
  }

  private displayPath(session: Session, file: string): string {
    return displayPath(this.editor, file, session.scene.root);
  }

  // ---- Rendering -----------------------------------------------------------

  private cursorView(session: Session): CursorView | undefined {
    if (!session.scene.cursor) return undefined;
    return session.scene.selection ? { ...session.scene.cursor, selection: session.scene.selection } : { ...session.scene.cursor };
  }

  private state(): AgentState {
    const session = this.session;
    if (!session || session.scene.turn === 'programmer') return 'navigator';
    if (this.pauseReasons.size > 0 || this.attention === 'granted') return 'paused';
    if (session.queue.length > 0) return session.player.reading ? 'read' : session.player.commandRunning ? 'running' : 'typing';
    // `Status` in specs/ListenGrace.tla: with the queue empty, "listening" during a listen or its grace, then "absent" once quiet.
    const waiting = this.grace !== undefined && !session.events.some(interrupting);
    return this.call?.kind === 'listen' || waiting ? 'listening' : this.absent ? 'absent' : 'thinking';
  }

  private render(): void {
    this.onChange?.();
    const session = this.activeSession();
    const state = this.state();
    this.editor.renderCursor(session ? this.cursorView(session) : undefined, state, session?.scene.focus ?? 'cursor');
    if (!session) return;
    const paused = this.pauseReasons.size > 0 || this.attention === 'granted';
    // specs/ReadyCount.tla, Accept/Start/Discard: count accepted batches not yet playing.
    const ready = session.queue.filter((batch) => batch.state === 'queued').length;
    const speechPaused = this.pauseReasons.size > 0;
    const key = `${state}/${session.scene.turn}/${paused}/${ready}/${speechPaused}`;
    if (key === this.lastPosted) return;
    this.lastPosted = key;
    this.trace?.(`status ${state}, ${session.scene.turn}'s turn${paused ? ', paused' : ''}`);
    this.panel.post({
      type: 'state',
      state,
      turn: session.scene.turn,
      paused,
      ready,
      ...(this.attention === 'granted' ? { speechPaused } : {}),
    });
  }
}

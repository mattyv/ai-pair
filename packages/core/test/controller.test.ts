import { reportDiagnostic } from '../src/diagnostic_delivery';
// The controller on its own: sessions, the batch queue, calls and their reports, the programmer's input, pauses,
// and the panel's status (specs/Controller.tla, specs/Serialize.tla, specs/ListenGrace.tla, specs/Navigator.tla,
// specs/Resume.tla, specs/Anchor.tla, specs/EditEvents.tla, specs/Rehearsal.tla, specs/Timeline.tla). Solitary: the
// Player, LineIds, Timeline, the rehearsal, diff.ts, text.ts, timing.ts's functions, and the protocol's ToolError are
// fakes that record what the controller asks and answer as each case sets; the editor and panel are typed mocks;
// timers are fake. Every report is parsed by REPORT_SCHEMA.

import * as path from 'node:path';
import { ok } from 'node:assert/strict';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { CURSOR_MARKER, REPORT_SCHEMA, type Action, type BatchResult, type FacepalmCue, type Report } from '@ai-pair/protocol';
import { defaultConfig, type Config } from '../src/config';
import { Controller, isSavedSession, type SavedSession } from '../src/controller';
import { HostedDeliveryUnknownError, HostedProviderError } from '../src/hosted_provider';
import { numberedDiff, lineChanges } from '../src/diff';
import { followChange, rehearse } from '../src/rehearsal';
import type { LineIds, Sighting } from '../src/lines';
import type { Failure, Scene, Stage } from '../src/player';
import type { DiagnosticEvent, EditorPort, FacepalmPort, NarrationPort, PanelEvent, PanelPort, SharedSelection } from '../src/ports';
import { glideDuration, withOverrides } from '../src/timing';

vi.mock('../src/hosted_provider', () => ({
  HostedDeliveryUnknownError: class extends Error {},
  HostedProviderError: class extends Error {
    constructor(readonly category: string) {
      super('provider details');
    }
  },
}));

vi.mock('node:crypto', () => {
  let next = 0;
  return { randomUUID: () => `session-${++next}` };
});

/** What the mocked modules share with the tests, made before the `vi.mock` factories run. */
const fakes = vi.hoisted(() => {
  /** A LineIds, faked: the methods the controller calls. */
  interface FakeLines {
    of: ReturnType<typeof vi.fn<(file: string, text: string) => number[]>>;
    matches: ReturnType<typeof vi.fn<(file: string, text: string) => boolean>>;
    apply: ReturnType<typeof vi.fn>;
    adopt: ReturnType<typeof vi.fn>;
    fork: ReturnType<typeof vi.fn>;
    forget: ReturnType<typeof vi.fn>;
  }

  /** The Timeline, faked: it records pauses, resumes, interrupts, and resets, and holds an abort signal. */
  class FakeTimeline {
    isInterrupted = false;
    private abort = new AbortController();
    readonly pause = vi.fn();
    readonly resume = vi.fn();
    readonly finish = vi.fn();
    readonly hold = vi.fn();
    readonly release = vi.fn();
    readonly sleep = vi.fn(() => Promise.resolve(true));
    readonly interrupt = vi.fn(() => {
      this.isInterrupted = true;
      this.abort.abort();
    });
    readonly reset = vi.fn(() => {
      this.isInterrupted = false;
      this.abort = new AbortController();
    });

    constructor(readonly paused: boolean) {
      fakes.timelines.push(this);
    }

    get signal(): AbortSignal {
      return this.abort.signal;
    }
  }

  /** The Player, faked: it records its scene and stage, plays each batch as a test says, and shows no cursor. */
  class FakePlayer {
    reading = false;
    readonly isCurrentReading = vi.fn<(id: number) => boolean>();
    readonly hasCurrentReading = vi.fn<() => boolean>();
    commandRunning = false;
    command?: { id: number; command: string; phase: 'running' };
    backgroundCommands: Array<{ id: number; command: string; phase: 'running' }> = [];
    readonly play = vi.fn((id: number): Promise<{ result: BatchResult; sightings: Sighting[]; editedFiles: string[] }> =>
      Promise.resolve({ result: { id, status: 'completed' }, sightings: [], editedFiles: [] }),
    );
    readonly transform = vi.fn();
    readonly announceNext = vi.fn();
    /** By default, the cursor's file can't be read, so a report adds no cursor. */
    readonly codeAt = vi.fn((): Promise<unknown> => Promise.reject(new Error('unread')));
    readonly scene: unknown;
    readonly stage: unknown;

    constructor(given: unknown, on: unknown) {
      this.scene = given;
      this.stage = on;
      fakes.players.push(this);
    }
  }

  /** ports.ts's error for a file that doesn't exist, faked. */
  class FakeMissingFile extends Error {
    constructor(readonly file: string) {
      super(`${file} doesn't exist`);
    }
  }

  /** The protocol's ToolError, faked: a refused call, with its code. */
  class FakeToolError extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }

  return {
    /** Returns a LineIds, faked: each line's identity is its number, unless a test says otherwise. */
    fakeLines: (): FakeLines => ({
      of: vi.fn((...[, text]: [string, string]) => [...text.split('\n').keys()].map((i) => i + 1)),
      matches: vi.fn(() => true),
      apply: vi.fn(),
      adopt: vi.fn(),
      fork: vi.fn(),
      forget: vi.fn(),
    }),
    reminder: { batch: vi.fn(), due: vi.fn<() => boolean>(), report: vi.fn<(ready: boolean) => boolean>() },
    FakeTimeline,
    FakePlayer,
    FakeMissingFile,
    FakeToolError,
    /** Each Timeline, Player, and LineIds.editor() the controller made, in order. */
    timelines: [] as FakeTimeline[],
    players: [] as FakePlayer[],
    lines: [] as FakeLines[],
  };
});

/** The agent's project. */
const ROOT = '/project';

/** A file of the project, and another. */
const A = path.join(ROOT, 'a.ts');
const B = path.join(ROOT, 'b.ts');

/** The settings: short waits, so the tests can run them out. */
const CONFIG: Config = {
  ...defaultConfig,
  maxBlockMs: 1000,
  navigatorIdleMs: 300,
  listenGraceMs: 500,
  absentMs: 2000,
  confirmCommands: true,
};

/** A batch the agent submits: one that says something. */
const SAY: Action[] = [{ say: 'Hi.' }];

/** A move that anchors the cursor, with its file and line. */
const ANCHORED: Action = { move: { file: 'a.ts', line: 1, to: 'line_end' } };

vi.mock('../src/speech_reminder', () => ({
  SpeechReminder: class {
    batch = fakes.reminder.batch;
    due = fakes.reminder.due;
    report = fakes.reminder.report;
  },
}));
vi.mock('../src/diagnostic_delivery', () => ({
  reportDiagnostic: vi.fn((observer: ((event: unknown) => void) | undefined, event: unknown, receiver: unknown) =>
    observer?.call(receiver, event),
  ),
}));
vi.mock('@ai-pair/protocol', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ai-pair/protocol')>()),
  ToolError: fakes.FakeToolError,
}));
vi.mock('../src/player', () => ({
  Player: vi.fn(fakes.FakePlayer),
  agentPath: vi.fn((...[, file, root]: [unknown, string, string?]) => path.resolve(root ?? ROOT, file)),
  displayPath: vi.fn((...[, file, root]: [unknown, string, string?]) => path.relative(root ?? ROOT, file)),
}));
vi.mock('../src/lines', () => ({
  LineIds: {
    editor: vi.fn(() => {
      const lines = fakes.fakeLines();
      fakes.lines.push(lines);
      return lines;
    }),
  },
}));
vi.mock('../src/timeline', () => ({ Timeline: vi.fn(fakes.FakeTimeline) }));
vi.mock('../src/ports', () => ({ MissingFile: fakes.FakeMissingFile }));
vi.mock('../src/rehearsal', () => ({
  rehearse: vi.fn(() =>
    Promise.resolve({
      result: { id: 0, status: 'completed' },
      sightings: [],
      after: { scene: {}, texts: new Map(), lines: fakes.fakeLines(), edits: new Set() },
    }),
  ),
  followChange: vi.fn(),
}));
vi.mock('../src/diff', () => ({
  numberedDiff: vi.fn((...[file, before, after]: [string, string, string]) => ({ diff: `${file}: ${before} -> ${after}`, lines: [] })),
  lineChanges: vi.fn((...[, changes]: [string, unknown]) => changes),
}));
vi.mock('../src/text', () => ({
  fileLines: vi.fn((text: string) => {
    if (text === '') {
      return { lines: [], finalNewline: true };
    }
    const lines = text.split('\n');
    const finalNewline = text.endsWith('\n');
    if (finalNewline) {
      lines.pop();
    }
    return { lines, finalNewline };
  }),
}));
vi.mock('../src/timing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/timing')>()),
  glideDuration: vi.fn(() => 42),
  withOverrides: vi.fn((...[base]: [unknown, unknown]) => base),
}));

/** A controller on mocks, and the parts a test drives or reads. */
interface Harness {
  controller: Controller;
  editor: ReturnType<typeof mock<EditorPort>>;
  panel: ReturnType<typeof mock<PanelPort>>;
  /** The editor's files, by absolute path. */
  files: Map<string, string>;
  traced: string[];
}

/** A fake Player the controller made. */
type FakePlayer = InstanceType<typeof fakes.FakePlayer>;

/** A fake Timeline the controller made. */
type FakeTimeline = InstanceType<typeof fakes.FakeTimeline>;

/** Returns a controller on mocks, with `config` over CONFIG and `files` in its editor. */
function harness(
  config: Partial<Config> = {},
  files: Record<string, string> = {},
  narration?: NarrationPort,
  facepalm?: FacepalmPort,
): Harness {
  const texts = new Map(Object.entries(files).map(([name, text]) => [path.join(ROOT, name), text]));
  const editor = mock<EditorPort>();
  editor.resolvePath.mockImplementation((file) => path.resolve(ROOT, file));
  editor.displayPath.mockImplementation((file) => path.relative(ROOT, file));
  editor.getText.mockImplementation((file) => {
    const text = texts.get(file);
    return text === undefined ? Promise.reject(new fakes.FakeMissingFile(file)) : Promise.resolve(text);
  });
  editor.isDirty.mockResolvedValue(false);
  const panel = mock<PanelPort>();
  const controller = new Controller(editor, panel, { ...CONFIG, ...config }, narration, facepalm ? { facepalm } : {});
  const traced: string[] = [];
  controller.trace = (line) => {
    traced.push(line);
  };
  return { controller, editor, panel, files: texts, traced };
}

/** Returns a harness with a session started. */
async function started(config: Partial<Config> = {}, files: Record<string, string> = {}): Promise<Harness> {
  const h = harness(config, files);
  await h.controller.start('A task.');
  return h;
}

/** Returns the Player the controller made last. */
function player(): FakePlayer {
  const made = fakes.players.at(-1);
  if (made === undefined) {
    throw new Error('No Player was made.');
  }
  return made;
}

/** Returns the stage the controller gave its last Player. */
function stage(): Stage {
  // The fake Player is handed the controller's stage, of this type.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return player().stage as Stage;
}

/** Returns the scene the controller gave its last Player. */
function scene(): Scene {
  // The fake Player is handed the controller's scene, of this type.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return player().scene as Scene;
}

/** Returns the Timeline the controller made last. */
function timeline(): FakeTimeline {
  const made = fakes.timelines.at(-1);
  if (made === undefined) {
    throw new Error('No Timeline was made.');
  }
  return made;
}

/** Returns the session's LineIds. */
function sessionLines(): ReturnType<typeof fakes.fakeLines> {
  const made = fakes.lines.at(-1);
  if (made === undefined) {
    throw new Error('No LineIds was made.');
  }
  return made;
}

/** Returns fake lines as the LineIds they stand in for: the controller calls only the methods they have. */
function asLines(lines: ReturnType<typeof fakes.fakeLines>): LineIds {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return lines as unknown as LineIds;
}

/** Returns a rejection the agent was given, at action `index`, as a restored report holds it. */
function heldRejection(index: number): NonNullable<Report['rejected']> {
  return { index, action: { say: 'x' }, error: { kind: 'no_line', message: 'No.' } };
}

/** Lets every timer and promise due run. */
async function settle(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

/** Returns a promise's report once it settles, parsed by its schema, letting timers run until then. */
/** Returns the events without the receipts that travel with a programmer's messages, for tests about what was delivered (#117). */
function noReceipts(events: ReadonlyArray<Report['events'][number]>): unknown[] {
  return events.map((event) => {
    if ((event.kind !== 'message' && event.kind !== 'turn') || event.receipt === undefined) return event;
    const { receipt: _receipt, ...rest } = event;
    return rest;
  });
}

async function report(promise: Promise<Report>): Promise<Report> {
  const state = { done: false };
  void promise.finally(() => {
    state.done = true;
  });
  for (let i = 0; i < 100 && !state.done; i++) {
    await settle(10);
  }
  return REPORT_SCHEMA.parse(await promise);
}

/** Returns whether `promise` is still pending once the due timers and promises ran. */
async function pending(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  void promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await settle();
  return !done;
}

/** Returns what the controller posted to the panel. */
function posted(h: Harness): PanelEvent[] {
  return h.panel.post.mock.calls.map(([event]) => event);
}

/** Returns the statuses the panel was told, in order. */
function statuses(h: Harness): string[] {
  return posted(h).flatMap((event) => (event.type === 'state' ? [event.state] : []));
}

/** Makes the next batch the Player plays wait, and returns how to finish it with `result`. */
function holdPlay(): (result?: Partial<BatchResult>, sightings?: Sighting[]) => void {
  const { promise, resolve } = Promise.withResolvers<{ result: BatchResult; sightings: Sighting[]; editedFiles: string[] }>();
  let id = 0;
  player().play.mockImplementationOnce((batch: number) => {
    id = batch;
    return promise;
  });
  return (result = {}, sightings = []) => {
    resolve({ result: { id, status: 'completed', ...result }, sightings, editedFiles: [] });
  };
}

/**
 * Makes the next rehearsal answer with `result`, leaving `texts` in its files and `edits` as the files it edits;
 * `failed` is the action it failed at.
 */
function rehearsed(
  result: Partial<BatchResult> = {},
  texts: Record<string, string> = {},
  edits: string[] = [],
  failed?: Failure,
): ReturnType<typeof fakes.fakeLines> {
  const lines = fakes.fakeLines();
  vi.mocked(rehearse).mockResolvedValueOnce({
    result: { id: 0, status: 'completed', ...result },
    sightings: [],
    failed,
    after: {
      scene: scene(),
      texts: new Map(Object.entries(texts).map(([name, text]) => [path.join(ROOT, name), text])),
      lines: asLines(lines),
      edits: new Set(edits.map((name) => path.join(ROOT, name))),
    },
  });
  return lines;
}

/** A selection the programmer shares, in a.ts. */
function selection(): SharedSelection {
  return { file: A, from: { line: 1, column: 1 }, to: { line: 2, column: 3 }, text: 'x' };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  fakes.timelines.length = 0;
  fakes.players.length = 0;
  fakes.lines.length = 0;
  vi.useRealTimers();
  // Reset, not cleared: a value a case queued with mockResolvedValueOnce and left unused must not reach the next.
  vi.resetAllMocks();
});

describe('isSavedSession', () => {
  it('takes a value with a scene, finished batches, and events as a saved session, and nothing else', () => {
    expect(isSavedSession({ scene: {}, finished: [], events: [] })).toBe(true);
    expect(isSavedSession({ scene: {}, finished: [] })).toBe(false);
    expect(isSavedSession(JSON.parse('null'))).toBe(false);
    expect(isSavedSession('a session')).toBe(false);
  });
});

describe('diagnostic events', () => {
  it('delegates each diagnostic with the current observer and controller receiver', async () => {
    const h = harness();
    const first = vi.fn<(event: DiagnosticEvent) => void>();
    const second = vi.fn<(event: DiagnosticEvent) => void>();
    h.controller.onDiagnostic = first;
    await h.controller.start();
    expect(reportDiagnostic).toHaveBeenCalledWith(first, expect.anything(), h.controller);
    h.controller.onDiagnostic = second;
    h.controller.pause('away');
    expect(reportDiagnostic).toHaveBeenCalledWith(second, expect.anything(), h.controller);
  });

  it('does not flood diagnostics with duplicate pause notifications', async () => {
    const h = harness();
    const events = vi.fn<(entry: DiagnosticEvent) => void>();
    h.controller.onDiagnostic = events;
    await h.controller.start();
    for (let index = 0; index < 120; index++) h.controller.pause('reply');
    expect(events.mock.calls.map(([event]) => event).filter((event) => event.kind === 'pause')).toHaveLength(2);
  });

  it('records session and pause states without task text', async () => {
    const h = harness();
    const events = vi.fn<(entry: DiagnosticEvent) => void>();
    h.controller.onDiagnostic = events;
    await h.controller.start('private task');
    h.controller.pause('away');
    h.controller.resume('away');
    h.controller.disconnect();
    expect(events.mock.calls.map(([event]) => event)).toContainEqual({ kind: 'session', state: 'active' });
    expect(events.mock.calls.map(([event]) => event)).toContainEqual({ kind: 'pause', paused: true, reasons: ['away'] });
    expect(events.mock.calls.map(([event]) => event)).toContainEqual({ kind: 'session', state: 'suspended' });
    expect(JSON.stringify(events.mock.calls)).not.toContain('private task');
  });
});

describe('start', () => {
  it('starts a session with its task, rules, and root, and gives the Player its stage', async () => {
    const h = harness();
    expect(REPORT_SCHEMA.parse(await h.controller.start('Fix it.', 'sub', ['GUIDE.md']))).toEqual({
      batches: [],
      events: [],
      turn: 'agent',
      navigatorCommentary: 'helpful',
      sessionId: h.controller.saved?.sessionId,
    });
    expect(scene()).toMatchObject({ root: path.join(ROOT, 'sub'), turn: 'agent', focus: 'cursor', pointFar: false });
    expect(posted(h)[0]).toEqual({ type: 'session', active: true, task: 'Fix it.', rules: ['GUIDE.md'] });
    expect(h.traced).toContain('session started: Fix it.');
    expect(timeline().paused).toBe(false);
    const given = stage();
    expect([given.speed(), given.readingSpeed(), given.config().maxBlockMs]).toEqual([1, 1, CONFIG.maxBlockMs]);
    given.render();
    expect(statuses(h)).toEqual(['thinking']);
    expect(given.lines).toBe(sessionLines());
    expect(given.pacing).toBe(timeline());
  });

  it('starts without a task, root, or rules, and gives no rules when the list is empty', async () => {
    const h = harness();
    await h.controller.start(undefined, undefined, []);
    expect(posted(h)[0]).toEqual({ type: 'session', active: true, task: undefined });
    expect(scene().root).toBeUndefined();
    expect(h.traced).toContain('session started');
  });

  it('refuses a start while a session is active, and starts anew once that one ended', async () => {
    const h = await started();
    await expect(h.controller.start()).rejects.toMatchObject({ code: 'session_active' });
    h.controller.endSession();
    await h.controller.start('Another.');
    expect(fakes.players).toHaveLength(2);
  });

  it('starts paused when the programmer paused before it', async () => {
    const h = harness();
    h.controller.pause();
    await h.controller.start();
    expect(timeline().paused).toBe(true);
  });
});

describe('a session the agent leaves, and comes back to', () => {
  it('ResumesSameProp, Arrives: suspends a session the agent disconnects from, and resumes it on a start from its directory', async () => {
    const h = harness();
    await h.controller.start('Kept.', ROOT);
    h.controller.disconnect();
    expect(h.controller.isSuspended).toBe(true);
    expect(posted(h).at(-1)).toEqual({ type: 'session', active: true, task: 'Kept.', suspended: true });
    const resumed = REPORT_SCHEMA.parse(await h.controller.start(undefined, ROOT, ['GUIDE.md']));
    expect(resumed).toEqual({
      batches: [],
      events: [],
      turn: 'agent',
      resumed: true,
      navigatorCommentary: 'helpful',
      sessionId: h.controller.saved?.sessionId,
    });
    expect(posted(h).at(-1)).toEqual({ type: 'session', active: true, task: 'Kept.', resumed: true, rules: ['GUIDE.md'] });
    expect(fakes.players).toHaveLength(1);
    h.controller.disconnect();
    await h.controller.start(undefined, ROOT, []);
    expect(posted(h).at(-1)).toEqual({ type: 'session', active: true, task: 'Kept.', resumed: true });
  });

  it('RecoveryBatchIds FreshStartsAtOne: starts numbering again after ending a session', async () => {
    const h = await started();
    await report(h.controller.step(SAY));
    expect(h.controller.saved?.nextBatchId).toBe(2);
    await report(h.controller.end());
    await h.controller.start();
    expect(h.controller.saved?.nextBatchId).toBe(1);
    await report(h.controller.step(SAY));
    expect(player().play).toHaveBeenCalledWith(1, SAY);
  });

  it('RecoveryBatchIds Unique: keeps the next batch ID after saving and reviving a session', async () => {
    const first = await started();
    await report(first.controller.step([{ say: 'First.' }]));
    first.controller.disconnect();
    await first.controller.start();
    expect(first.controller.saved?.nextBatchId).toBe(2);
    const saved = first.controller.saved;
    expect(saved).toBeDefined();
    const second = harness();
    if (saved === undefined) throw new Error('missing session');
    second.controller.revive(saved);
    await second.controller.start(undefined, undefined);
    expect(second.controller.saved?.nextBatchId).toBe(2);
  });

  it.each([undefined, 0, 1.5, 2, 'invalid'])(
    'RecoveryBatchIds Unique: derives a safe counter from legacy or invalid saved value %s',
    (nextBatchId) => {
      const h = harness();
      const value = { scene: { turn: 'agent', allowedCommands: [] }, finished: [{ id: 3, status: 'completed' }], events: [], nextBatchId };
      // The storage boundary accepts unknown JSON, including old and invalid optional fields.
      if (!isSavedSession(value)) throw new Error('missing session');
      h.controller.revive(value);
      expect(h.controller.saved?.nextBatchId).toBe(4);
    },
  );

  it('WaitsProp: starts a new session from another directory, ending the suspended one', async () => {
    const h = harness();
    await h.controller.start('Kept.', ROOT);
    await report(h.controller.step(SAY));
    h.controller.disconnect();
    await h.controller.start('New.', '/other');
    expect(h.controller.saved?.nextBatchId).toBe(1);
    expect(fakes.players).toHaveLength(2);
    expect(scene().root).toBe('/other');
    expect(h.controller.isSuspended).toBe(false);
    expect(posted(h).filter((event) => event.type === 'session')).toEqual([
      { type: 'session', active: true, task: 'Kept.' },
      { type: 'session', active: true, task: 'Kept.', suspended: true },
      { type: 'session', active: true, task: 'New.' },
    ]);
  });

  it('keeps a late result from the old session out of the new session with the same batch ID', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    h.controller.disconnect();
    await h.controller.start('New.', '/other');
    await report(h.controller.step(SAY));
    finish({ status: 'failed' });
    await settle();
    expect(h.controller.saved?.finished).toEqual([{ id: 1, status: 'completed' }]);
  });

  it('WaitsProp: closes a suspended session at once when the programmer ends it', async () => {
    const h = await started();
    h.controller.disconnect();
    h.controller.endSession();
    expect(h.controller.isActive).toBe(false);
    expect(posted(h).at(-1)).toEqual({ type: 'session', active: false, reason: 'programmer' });
  });

  it('EndedHasAgent: rejects the open call when the agent disconnects, and closes at once a session the programmer ended', async () => {
    const h = await started();
    const listen = h.controller.listen();
    const refused = expect(listen).rejects.toMatchObject({ code: 'no_session', message: 'Disconnected.' });
    await settle();
    h.controller.disconnect();
    await refused;
    await h.controller.start(undefined, undefined);
    h.controller.endSession();
    h.controller.disconnect();
    expect([h.controller.isSuspended, h.controller.isActive]).toEqual([false, false]);
    await expect(h.controller.listen()).rejects.toMatchObject({ code: 'no_session' });
    harness().controller.disconnect();
  });

  it('SavedIsCurrent, NotLostProp: saves a session for the window, and none once it ended', async () => {
    const h = harness();
    expect(h.controller.saved).toBeUndefined();
    await h.controller.start('Kept.', ROOT);
    scene().cursor = { file: A, offset: 2 };
    scene().allowedCommands.add('ls');
    h.controller.userInterrupt();
    h.controller.userEdit(A, 'a', 'b', []);
    expect(h.controller.saved).toEqual({
      sessionId: h.controller.saved?.sessionId,
      task: 'Kept.',
      scene: { root: ROOT, turn: 'agent', cursor: { file: A, offset: 2 }, selection: undefined, allowedCommands: ['ls'] },
      finished: [],
      nextBatchId: 1,
      nextReceipt: 1,
      nextWorkerActivityId: 1,
      events: [{ kind: 'interrupt' }],
    });
    h.controller.endSession();
    expect(h.controller.saved).toBeUndefined();
  });

  it('SavedIsCurrent, NotLostProp, ShownIsState: brings back a session the window saved, suspended, after a reload', async () => {
    const h = harness();
    const saved: SavedSession = {
      task: 'Kept.',
      // A session saved by 0.6.10 or earlier holds null where nothing was set.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      scene: {
        root: ROOT,
        turn: 'programmer',
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        cursor: JSON.parse('null') as undefined,
        selection: { start: 0, end: 1 },
        allowedCommands: ['ls'],
      },
      finished: [{ id: 3, status: 'completed' }],
      events: [{ kind: 'interrupt' }],
    };
    h.controller.revive(saved);
    expect(h.controller.isSuspended).toBe(true);
    expect(scene()).toMatchObject({ cursor: undefined, selection: { start: 0, end: 1 }, turn: 'programmer', focus: 'cursor' });
    expect(scene().allowedCommands).toEqual(new Set(['ls']));
    expect(posted(h)[0]).toEqual({ type: 'session', active: true, task: 'Kept.', suspended: true });
    expect(h.traced).toContain('session revived after a reload, suspended');
    h.controller.revive(saved);
    expect(fakes.players).toHaveLength(1);
    const resumed = REPORT_SCHEMA.parse(await h.controller.start(undefined, ROOT));
    expect(resumed).toMatchObject({ batches: [{ id: 3, status: 'completed' }], events: [{ kind: 'interrupt' }], resumed: true });
  });
});

describe('speech reminders', () => {
  it('passes accepted batch selections and readiness to the reminder', async () => {
    const narration = mock<NarrationPort>();
    narration.ready = vi.fn().mockResolvedValue(true);
    fakes.reminder.due.mockReturnValue(true);
    fakes.reminder.report.mockReturnValue(true);
    const h = harness({}, {}, narration);
    await h.controller.start('A task.');
    const result = await report(h.controller.step([{ say: 'One.', speak: false }]));
    expect(fakes.reminder.batch).toHaveBeenCalledWith(false);
    expect(narration.ready).toHaveBeenCalledOnce();
    expect(fakes.reminder.report).toHaveBeenCalledWith(true);
    expect(result.speechReminder).toBe(true);
    fakes.reminder.due.mockReturnValue(false);
    await report(h.controller.step([{ say: 'Spoken.' }]));
    expect(fakes.reminder.batch).toHaveBeenLastCalledWith(true);
  });

  it('treats a failed readiness check as unavailable', async () => {
    const narration = mock<NarrationPort>();
    narration.ready = vi.fn().mockRejectedValue(new Error('unavailable'));
    fakes.reminder.due.mockReturnValue(true);
    fakes.reminder.report.mockReturnValue(false);
    const h = harness({}, {}, narration);
    await h.controller.start('A task.');
    expect((await report(h.controller.step([{ say: 'One.' }]))).speechReminder).toBeUndefined();
    expect(fakes.reminder.report).toHaveBeenCalledWith(false);
  });

  it('does not query readiness until the counter is due', async () => {
    const narration = mock<NarrationPort>();
    narration.ready = vi.fn().mockResolvedValue(true);
    fakes.reminder.due.mockReturnValue(false);
    const h = harness({}, {}, narration);
    await h.controller.start('A task.');
    expect((await report(h.controller.step([{ say: 'One.' }]))).speechReminder).toBeUndefined();
    expect(narration.ready).not.toHaveBeenCalled();
  });
});

describe('steps and their batches', () => {
  it('Admit: queues a spoken batch behind another and accepts several spoken says in one batch', async () => {
    const h = await started();
    const finish = holdPlay();
    const first = await report(h.controller.step([{ say: 'One.' }, { say: 'Two.', speak: true }]));
    expect(first.rejected).toBeUndefined();
    const second = h.controller.step([{ say: 'Three.' }]);
    finish();
    expect((await report(second)).rejected).toBeUndefined();
    await settle();
    expect(player().play).toHaveBeenCalledTimes(2);
  });

  it('Hint: announces the next line when a batch is queued, and finds it in the first queued batch (#108)', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step([{ say: 'One.' }]));
    expect(player().announceNext).toHaveBeenCalledOnce();
    const second = h.controller.step([{ say: 'Shown.', speak: false }, { say: 'Two.' }]);
    await vi.waitFor(() => {
      expect(player().announceNext).toHaveBeenCalledTimes(2);
    });
    expect(stage().nextSpokenSay?.()).toEqual({ say: 'Two.' });
    finish();
    await report(second);
    await settle();
    expect(stage().nextSpokenSay?.()).toBeUndefined();
  });

  it('BatchEnds, ReadyAtHead: returns the first step immediately and blocks the second until the first finishes', async () => {
    const h = await started();
    const finish = holdPlay();
    const first = await report(h.controller.step(SAY));
    expect(first).toMatchObject({ batches: [], submitted: { id: 1, status: 'playing' } });
    const second = h.controller.step(SAY);
    expect(await pending(second)).toBe(true);
    finish();
    expect(await report(second)).toMatchObject({ batches: [{ id: 1, status: 'completed' }] });
    expect(h.traced).toContain('batch 1 queued: 1 actions');
  });

  it('an empty step waits for the queued batches, and returns at once with none', async () => {
    const h = await started();
    expect(await report(h.controller.step([]))).toEqual({
      batches: [],
      events: [],
      turn: 'agent',
      navigatorCommentary: 'helpful',
      sessionId: h.controller.saved?.sessionId,
    });
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    const waiting = h.controller.step([]);
    expect(await pending(waiting)).toBe(true);
    finish();
    expect((await report(waiting)).batches).toEqual([{ id: 1, status: 'completed' }]);
  });

  it('rejects a batch whose rehearsal fails, at the action that failed, with the code it shows, queuing nothing', async () => {
    const h = await started();
    const code = { file: 'a.ts', lines: [{ number: 1, text: 'x' }] };
    const lines = fakes.fakeLines();
    const actions: Action[] = [ANCHORED, { say: 'Hi.' }];
    vi.mocked(rehearse).mockResolvedValueOnce({
      result: { id: 0, status: 'failed', error: { kind: 'not_found', message: 'Not there.' }, unplayed: [{ say: 'Hi.' }], code },
      sightings: [{ file: A, text: 'x\ny', lines: [2] }],
      failed: { index: 2, action: { say: 'Hi.' }, error: { kind: 'not_found', message: 'Not there.' } },
      after: { scene: scene(), texts: new Map(), lines: asLines(lines), edits: new Set() },
    });
    const rejected = await report(h.controller.step(actions));
    expect(rejected.rejected).toEqual({ index: 2, action: { say: 'Hi.' }, error: { kind: 'not_found', message: 'Not there.' }, code });
    expect(lines.of).toHaveBeenCalledWith(A, 'x\ny');
    expect(player().play).not.toHaveBeenCalled();
    expect(h.traced.at(-1)).toMatch(/^report to step: batches \[\], events \[\], rejected at action 2: not_found, \d+ chars$/);
  });

  it('rejects a failed rehearsal without code', async () => {
    const h = await started();
    const error = { kind: 'no_line' as const, message: 'No line 9.' };
    rehearsed({ status: 'failed', error, unplayed: SAY }, {}, [], { index: 1, action: { say: 'Hi.' }, error });
    expect((await report(h.controller.step(SAY))).rejected).toEqual({ index: 1, action: { say: 'Hi.' }, error });
  });

  it('PlaysKnowingEvents: discards a batch planned before an interruption the agent has not seen', async () => {
    const h = await started();
    h.controller.userInterrupt();
    const discarded = await report(h.controller.step(SAY));
    expect(discarded).toMatchObject({ batches: [{ id: 1, status: 'discarded', unplayed: SAY }], events: [{ kind: 'interrupt' }] });
    expect(rehearse).not.toHaveBeenCalled();
    expect(h.traced).toContain('batch 1 discarded');
  });

  it('discards a batch when an interruption arrives during its rehearsal', async () => {
    const h = await started();
    const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<typeof rehearse>>>();
    vi.mocked(rehearse).mockReturnValueOnce(promise);
    const step = h.controller.step(SAY);
    await settle();
    h.controller.userInterrupt();
    resolve({
      result: { id: 0, status: 'completed' },
      sightings: [],
      after: { scene: scene(), texts: new Map(), lines: asLines(fakes.fakeLines()), edits: new Set() },
    });
    expect((await report(step)).batches).toEqual([{ id: 1, status: 'discarded', unplayed: SAY }]);
  });

  it('rehearses each batch from where the queued ones leave off, knowing the lines the agent was shown', async () => {
    const h = await started({}, { 'a.ts': 'x\ny\n' });
    holdPlay();
    await h.controller.read('a.ts');
    const firstLines = rehearsed();
    await report(h.controller.step(SAY));
    const [, , from, , knows] = vi.mocked(rehearse).mock.calls[0] ?? [];
    expect(from?.scene).toBe(scene());
    expect(knows?.(A, 1, 1)).toBe(true);
    expect(knows?.(A, 1, 2)).toBe(false);
    expect(knows?.(B, 1, 1)).toBe(false);
    void h.controller.step(SAY);
    await settle();
    expect(vi.mocked(rehearse).mock.calls[1]?.[2].lines).toBe(firstLines);
  });

  it('NoMisplacedEdit, AcceptsUnanchored: refuses a batch after a discarded one unless it anchors the cursor with a file and line', async () => {
    const h = await started();
    h.controller.userInterrupt();
    await report(h.controller.step(SAY));
    const type: Action = { type: `x${CURSOR_MARKER}` };
    const refused = await report(
      h.controller.step([{ say: 'Again.' }, { point: { line: 1, text: 'x' } }, { run: 'ls' }, { save: true }, type]),
    );
    expect(refused.rejected).toMatchObject({ index: 5, action: type, error: { kind: 'unanchored' } });
    expect((await report(h.controller.step([{ select: { line: 1, text: 'x' } }]))).rejected?.error.kind).toBe('unanchored');
    expect((await report(h.controller.step([{ say: 'Only words.' }]))).rejected).toBeUndefined();
    expect((await report(h.controller.step([{ save: true }]))).rejected).toBeUndefined();
    await report(h.controller.step([ANCHORED]));
    await report(h.controller.step([]));
    expect((await report(h.controller.step([type]))).rejected?.error.kind).toBe('file_required');
  });

  it('EditRequiresNamed: refuses an unnamed editing batch before rehearsal, while allowing named edits and non-editing batches', async () => {
    const h = await started();
    const edit: Action = { type: `x${CURSOR_MARKER}` };
    const refused = await report(h.controller.step([{ say: 'Editing.' }, { move: { line: 1, to: 'line_end' } }, edit]));
    expect(refused.rejected).toMatchObject({ index: 3, action: edit, error: { kind: 'file_required' } });
    expect(rehearse).not.toHaveBeenCalled();
    expect((await report(h.controller.step([{ select: { text: 'x' } }, edit]))).rejected?.error.kind).toBe('file_required');
    expect((await report(h.controller.step([{ say: 'Reading.' }, { point: { line: 1, text: 'x' } }]))).rejected).toBeUndefined();
    expect((await report(h.controller.step([ANCHORED, edit]))).rejected).toBeUndefined();
  });

  it('leaves malformed file-naming actions for rehearsal to reject without throwing', async () => {
    const h = await started();
    for (const value of ['[null]', '[{"point":null},{"delete":true}]', '[{"point":{"file":3}},{"delete":true}]']) {
      // Bridge input is checked by rehearsal and may contain malformed actions.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      const malformed = JSON.parse(value) as Action[];
      await report(h.controller.step(malformed));
    }
    expect(vi.mocked(rehearse).mock.calls).toHaveLength(3);
  });

  it('NoMisplacedEdit: a relative next_close move cannot reanchor after an interrupted batch', async () => {
    const h = await started();
    h.controller.userInterrupt();
    await report(h.controller.step(SAY));
    const action: Action = { move: { file: 'a.ts', line: 1, to: 'next_close' } };
    expect((await report(h.controller.step([action]))).rejected?.error.kind).toBe('unanchored');
  });

  it('NoRejectionLost: delivers a held rejection with the step discarded as stale before refusing an unanchored one (#193)', async () => {
    const h = await started();
    h.controller.userInterrupt();
    await report(h.controller.step(SAY));
    const rejected = { index: 1, action: { say: 'x' }, error: { kind: 'no_line' as const, message: 'No.' } };
    h.controller.restore({ sessionId: h.controller.saved?.sessionId, batches: [], events: [], turn: 'agent', rejected });
    const type: Action = { type: `x${CURSOR_MARKER}` };
    expect(await report(h.controller.step([type]))).toMatchObject({ rejected, batches: [{ status: 'discarded' }] });
    expect((await report(h.controller.step([type]))).rejected?.error.kind).toBe('unanchored');
  });

  it('CancelKeepsBatch, CancelReleases: a step canceled while it waits its turn never queues its batch', async () => {
    const h = await started();
    const listen = h.controller.listen();
    const abort = new AbortController();
    const step = h.controller.step(SAY, abort.signal);
    const refused = expect(step).rejects.toMatchObject({ code: 'cancelled' });
    abort.abort();
    h.controller.userInterrupt();
    await report(listen);
    await refused;
    expect(rehearse).not.toHaveBeenCalled();
  });

  it('NeverBlockedClosed, CancelKeepsBatch, CancelReleases: cancels a step whose abort arrives during its rehearsal', async () => {
    const h = await started();
    const abort = new AbortController();
    const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<typeof rehearse>>>();
    vi.mocked(rehearse).mockReturnValueOnce(promise);
    const step = h.controller.step(SAY, abort.signal);
    await settle();
    abort.abort();
    resolve({
      result: { id: 0, status: 'completed' },
      sightings: [],
      after: { scene: scene(), texts: new Map(), lines: asLines(fakes.fakeLines()), edits: new Set() },
    });
    await expect(step).rejects.toMatchObject({ code: 'cancelled' });
    expect(player().play).toHaveBeenCalled();
  });

  it("CancelKeepsBatch, BatchesDelivered: keeps a canceled step's batch queued and reports it later", async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    const abort = new AbortController();
    const second = h.controller.step(SAY, abort.signal);
    await settle();
    abort.abort();
    await expect(second).rejects.toMatchObject({ code: 'cancelled' });
    finish();
    await settle();
    expect((await report(h.controller.listen())).batches.map((b) => b.id)).toEqual([1, 2]);
  });

  it('BlockedIsCurrent: a call waits its turn while another is blocked, and blocks only once that one has returned', async () => {
    const h = await started();
    const listen = h.controller.listen();
    const end = h.controller.end('Done.');
    await settle();
    expect(await pending(end)).toBe(true);
    h.controller.userInterrupt();
    await report(listen);
    expect(await report(end)).toMatchObject({ events: [] });
    expect(posted(h).at(-1)).toMatchObject({ type: 'session', active: false, reason: 'agent', summary: 'Done.' });
  });

  it('refuses every call without a session, and a read too', async () => {
    const { controller } = harness();
    await expect(controller.step(SAY)).rejects.toMatchObject({ code: 'no_session' });
    await expect(controller.listen()).rejects.toMatchObject({ code: 'no_session' });
    await expect(controller.end()).rejects.toMatchObject({ code: 'no_session' });
    await expect(controller.read('a.ts')).rejects.toMatchObject({ code: 'no_session' });
    expect(() => controller.resolveFile('a.ts')).toThrow('No pairing session is active.');
  });
});

describe('ready count', () => {
  it('Accurate: reports accepted queued batches and clears the count when playback starts', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    const abort = new AbortController();
    const queued = h.controller.step(SAY, abort.signal);
    await settle();
    expect(posted(h).at(-1)).toMatchObject({ type: 'state', ready: 1 });
    abort.abort();
    await expect(queued).rejects.toMatchObject({ code: 'cancelled' });
    const finishSecond = holdPlay();
    finish();
    await settle();
    expect(posted(h).at(-1)).toMatchObject({ type: 'state', ready: 0 });
    finishSecond();
    await settle();
  });
});

describe('ready count rejection', () => {
  it('Accurate: a rejected batch is never counted as ready', async () => {
    const h = await started();
    const error = { kind: 'no_line' as const, message: 'No.' };
    rehearsed({ status: 'failed', error, unplayed: SAY }, {}, [], { index: 1, action: { say: 'Hi.' }, error });
    expect((await report(h.controller.step(SAY))).rejected).toBeDefined();
    expect(posted(h).findLast((event) => event.type === 'state')).toMatchObject({ ready: 0 });
  });
});

describe('ready count interruptions', () => {
  it.each(['interrupt', 'disconnect'] as const)('Accurate: clears queued work on %s', async (action) => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    const abort = new AbortController();
    const queued = h.controller.step(SAY, abort.signal);
    await settle();
    abort.abort();
    await expect(queued).rejects.toMatchObject({ code: 'cancelled' });
    expect(posted(h).at(-1)).toMatchObject({ type: 'state', ready: 1 });
    if (action === 'interrupt') h.controller.userInterrupt();
    else h.controller.disconnect();
    expect(posted(h).findLast((event) => event.type === 'state')).toMatchObject({ ready: 0 });
    finish({ status: 'interrupted' });
    await settle();
  });
});

async function commandWithLaterBatch(): Promise<{ h: Harness; finishLater: ReturnType<typeof holdPlay> }> {
  const h = await started();
  const finishCommand = holdPlay();
  await report(h.controller.step([{ run: 'echo hello' }]));
  const abort = new AbortController();
  const queued = h.controller.step(SAY, abort.signal);
  await settle();
  abort.abort();
  await expect(queued).rejects.toMatchObject({ code: 'cancelled' });
  const finishLater = holdPlay();
  finishCommand({ runs: [{ command: 'echo hello', output: 'hello', exit_code: 0 }] });
  await settle();
  return { h, finishLater };
}

describe('command result delivery', () => {
  it('PromptRunReady, Conservation: wakes a pending listen with the command result once', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step([{ run: 'echo hello' }]));
    const listen = h.controller.listen();
    expect(await pending(listen)).toBe(true);
    finish({ runs: [{ command: 'echo hello', output: 'hello', exit_code: 0 }] });
    await settle();
    expect(await pending(listen)).toBe(false);
    expect((await report(listen)).batches).toEqual([
      { id: 1, status: 'completed', runs: [{ command: 'echo hello', output: 'hello', exit_code: 0 }] },
    ]);
    const next = h.controller.listen();
    expect(await pending(next)).toBe(true);
    h.controller.userInterrupt();
    expect((await report(next)).batches).toEqual([]);
  });

  it('PromptRunReady: an empty step returns command output while a later canceled step still plays', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step([{ run: 'false' }]));
    const abort = new AbortController();
    const queued = h.controller.step(SAY, abort.signal);
    await settle();
    abort.abort();
    await expect(queued).rejects.toMatchObject({ code: 'cancelled' });
    const finishSecond = holdPlay();
    const empty = h.controller.step([]);
    expect(await pending(empty)).toBe(true);
    finish({ runs: [{ command: 'false', output: 'failed', exit_code: 1 }] });
    await settle();
    expect(await pending(empty)).toBe(false);
    expect((await report(empty)).batches).toEqual([
      { id: 1, status: 'completed', runs: [{ command: 'false', output: 'failed', exit_code: 1 }] },
    ]);
    finishSecond();
    await settle();
  });

  it('NoQuietWake: an empty step waits for later work after ordinary typing completes', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    const abort = new AbortController();
    const queued = h.controller.step(SAY, abort.signal);
    await settle();
    abort.abort();
    await expect(queued).rejects.toMatchObject({ code: 'cancelled' });
    const finishLater = holdPlay();
    finish();
    await settle();
    const empty = h.controller.step([]);
    expect(await pending(empty)).toBe(true);
    finishLater();
    await settle();
    expect((await report(empty)).batches.map((batch) => batch.id)).toEqual([1, 2]);
  });

  it('PromptRunReady: listen returns command news while later work plays', async () => {
    const { h, finishLater } = await commandWithLaterBatch();
    const listen = h.controller.listen();
    await settle();
    expect(await pending(listen)).toBe(false);
    expect((await report(listen)).batches[0]?.runs?.[0]?.output).toBe('hello');
    finishLater();
    await settle();
  });

  it('NoInterruptedReturn: command news waits until the interrupted head settles', async () => {
    const { h, finishLater } = await commandWithLaterBatch();
    h.controller.userInterrupt();
    const listen = h.controller.listen();
    expect(await pending(listen)).toBe(true);
    finishLater({ status: 'interrupted' });
    await settle();
    expect((await report(listen)).batches.map((batch) => batch.status)).toEqual(['completed', 'interrupted']);
  });

  it('NoEarlyEnd: command news does not let end return before later work finishes', async () => {
    const { h, finishLater } = await commandWithLaterBatch();
    const end = h.controller.end();
    expect(await pending(end)).toBe(true);
    finishLater();
    await settle();
    expect((await report(end)).batches.map((batch) => batch.id)).toEqual([1, 2]);
  });

  it('NoEarlyDiscarded: command news does not let a discarded step return before the interrupted head', async () => {
    const { h, finishLater } = await commandWithLaterBatch();
    h.controller.userInterrupt();
    const discarded = h.controller.step(SAY);
    expect(await pending(discarded)).toBe(true);
    finishLater({ status: 'interrupted' });
    await settle();
    expect((await report(discarded)).batches.map((batch) => batch.status)).toEqual(['completed', 'interrupted', 'discarded']);
  });

  it('NoQuietWake: a completed batch without a command leaves listen pending', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    const listen = h.controller.listen();
    finish();
    await settle();
    expect(await pending(listen)).toBe(true);
    h.controller.userInterrupt();
    await report(listen);
  });
});

describe('playing the queue', () => {
  it('leaves an edited batch unchanged when the advisory check returns no findings', async () => {
    const h = await started();
    h.editor.diagnostics.mockResolvedValue({ diagnostics: [], warnings: [] });
    player().play.mockResolvedValueOnce({ result: { id: 1, status: 'completed' }, sightings: [], editedFiles: [A] });
    await report(h.controller.step(SAY));
    await settle();
    expect((await report(h.controller.listen())).batches).toContainEqual({ id: 1, status: 'completed' });
  });

  it('accumulates advisory results for multiple edited files', async () => {
    const h = await started();
    h.editor.diagnostics.mockResolvedValue({
      diagnostics: [{ line: 1, endLine: 1, message: 'problem' }],
      warnings: ['warning'],
    });
    player().play.mockResolvedValueOnce({ result: { id: 1, status: 'completed' }, sightings: [], editedFiles: [A, B] });
    await report(h.controller.step(SAY));
    await settle();
    const done = await report(h.controller.listen());
    expect(done.batches[0]?.diagnostics).toHaveLength(2);
    expect(done.batches[0]?.warnings).toEqual(['warning', 'warning']);
  });

  it('OnlyEdited, Advisory: reports diagnostics only for files actually edited and does not reject the batch', async () => {
    const h = await started();
    h.editor.diagnostics.mockResolvedValue({
      diagnostics: [{ line: 3, endLine: 3, message: 'invalid syntax', source: 'Python ast' }],
      warnings: ['VS Code diagnostics may be stale or unavailable.'],
    });
    player().play.mockResolvedValueOnce({ result: { id: 1, status: 'completed' }, sightings: [], editedFiles: [A] });
    await report(h.controller.step(SAY));
    await settle();
    const done = await report(h.controller.listen());
    expect(h.editor.diagnostics.mock.calls).toEqual([[A]]);
    expect(done.batches).toContainEqual({
      id: 1,
      status: 'completed',
      diagnostics: [{ file: 'a.ts', line: 3, endLine: 3, message: 'invalid syntax', source: 'Python ast' }],
      warnings: ['VS Code diagnostics may be stale or unavailable.'],
    });
  });

  it('reports Pylance diagnostics on every batch but the snapshot caveat only once per session', async () => {
    const h = await started();
    h.editor.diagnostics.mockResolvedValue({
      diagnostics: [{ line: 1, endLine: 1, message: '"add" is not defined', source: 'Pylance' }],
      warnings: ['VS Code diagnostics are snapshots; freshness is not confirmed.'],
    });
    player().play.mockResolvedValueOnce({ result: { id: 1, status: 'completed' }, sightings: [], editedFiles: [A] });
    await report(h.controller.step(SAY));
    await settle();
    const first = await report(h.controller.listen());
    expect(first.batches[0]?.warnings).toEqual(['VS Code diagnostics are snapshots; freshness is not confirmed.']);
    player().play.mockResolvedValueOnce({ result: { id: 2, status: 'completed' }, sightings: [], editedFiles: [A] });
    await report(h.controller.step(SAY));
    await settle();
    const second = await report(h.controller.listen());
    expect(second.batches[0]?.diagnostics).toEqual([
      { file: 'a.ts', line: 1, endLine: 1, message: '"add" is not defined', source: 'Pylance' },
    ]);
    expect(second.batches[0]?.warnings).toBeUndefined();
  });

  it('retains the caveat in a restored report and repeats it in a new session', async () => {
    const h = await started();
    const caveat = 'VS Code diagnostics are snapshots; freshness is not confirmed.';
    h.editor.diagnostics.mockResolvedValue({ diagnostics: [], warnings: [caveat] });
    player().play.mockResolvedValueOnce({ result: { id: 1, status: 'completed' }, sightings: [], editedFiles: [A, B] });
    await report(h.controller.step(SAY));
    await settle();
    const first = await report(h.controller.listen());
    expect(first.batches[0]?.warnings).toEqual([caveat]);
    h.controller.restore(first);
    expect((await report(h.controller.listen())).batches[0]?.warnings).toEqual([caveat]);
    h.controller.endSession();
    await h.controller.start('Another session.');
    player().play.mockResolvedValueOnce({ result: { id: 1, status: 'completed' }, sightings: [], editedFiles: [A] });
    await report(h.controller.step(SAY));
    await settle();
    expect((await report(h.controller.listen())).batches[0]?.warnings).toEqual([caveat]);
  });

  it('keeps specific diagnostic failures after the snapshot caveat has been reported', async () => {
    const h = await started();
    const caveat = 'VS Code diagnostics are snapshots; freshness is not confirmed.';
    h.editor.diagnostics.mockResolvedValueOnce({ diagnostics: [], warnings: [caveat] });
    h.editor.diagnostics.mockResolvedValueOnce({ diagnostics: [], warnings: [caveat, 'VS Code diagnostics could not be read.'] });
    player().play.mockResolvedValueOnce({ result: { id: 1, status: 'completed' }, sightings: [], editedFiles: [A] });
    await report(h.controller.step(SAY));
    await settle();
    await report(h.controller.listen());
    player().play.mockResolvedValueOnce({ result: { id: 2, status: 'completed' }, sightings: [], editedFiles: [A] });
    await report(h.controller.step(SAY));
    await settle();
    expect((await report(h.controller.listen())).batches[0]?.warnings).toEqual(['VS Code diagnostics could not be read.']);
  });

  it('Advisory: an unavailable checker leaves the batch result intact', async () => {
    const h = await started();
    h.editor.diagnostics.mockRejectedValue(new Error('unavailable'));
    player().play.mockResolvedValueOnce({
      result: { id: 1, status: 'completed', warnings: ['existing'] },
      sightings: [],
      editedFiles: [A],
    });
    await report(h.controller.step(SAY));
    await settle();
    expect((await report(h.controller.listen())).batches).toContainEqual({
      id: 1,
      status: 'completed',
      warnings: ['existing', 'Diagnostics unavailable for an edited file.'],
    });
  });

  it('Advisory: records a checker failure when the batch had no earlier warnings', async () => {
    const h = await started();
    h.editor.diagnostics.mockRejectedValue(new Error('unavailable'));
    player().play.mockResolvedValueOnce({ result: { id: 1, status: 'completed' }, sightings: [], editedFiles: [A] });
    await report(h.controller.step(SAY));
    await settle();
    expect((await report(h.controller.listen())).batches).toContainEqual({
      id: 1,
      status: 'completed',
      warnings: ['Diagnostics unavailable for an edited file.'],
    });
  });

  it('does not attach a completed old-session check to a replacement session', async () => {
    const h = await started();
    const check = Promise.withResolvers<{ diagnostics: Array<{ line: number; endLine: number; message: string }>; warnings: string[] }>();
    h.editor.diagnostics.mockReturnValueOnce(check.promise);
    player().play.mockResolvedValueOnce({ result: { id: 1, status: 'completed' }, sightings: [], editedFiles: [A] });
    await report(h.controller.step(SAY));
    await settle();
    h.controller.disconnect();
    h.controller.endSession();
    await h.controller.start('Replacement.');
    check.resolve({ diagnostics: [{ line: 1, endLine: 1, message: 'old' }], warnings: [] });
    await settle();
    expect((await report(h.controller.listen())).batches).toEqual([]);
  });
  it('plays each batch in order, takes the lines a completed one leaves, and records what it showed', async () => {
    const h = await started();
    const after = rehearsed();
    player().play.mockResolvedValueOnce({
      result: { id: 1, status: 'completed' },
      sightings: [{ file: A, text: 'x', lines: [1] }],
      editedFiles: [],
    });
    await report(h.controller.step(SAY));
    await settle();
    expect(sessionLines().adopt).toHaveBeenCalledWith(after);
    expect(sessionLines().of).toHaveBeenCalledWith(A, 'x');
    expect(timeline().reset).toHaveBeenCalled();
    expect(h.traced).toEqual(expect.arrayContaining(['batch 1 playing', 'batch 1 completed']));
  });

  it("PlaysAfterCompleted: discards the queued batches behind one that didn't complete, and takes none of its lines", async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    const second = h.controller.step(SAY);
    await settle();
    finish({ status: 'interrupted' });
    expect((await report(second)).batches.map((b) => b.status)).toEqual(['interrupted', 'discarded']);
    expect(sessionLines().adopt).not.toHaveBeenCalled();
    expect(h.traced).toContain('interrupt: discarding [2]');
  });

  it('ReadyWhenEnded: stops playing a session that closed while a batch played', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    void h.controller.step(SAY);
    await settle();
    h.controller.endSession();
    await report(h.controller.listen().catch(() => REPORT_SCHEMA.parse({ batches: [], events: [], turn: 'agent' })));
    finish();
    await settle();
    expect(player().play).toHaveBeenCalledOnce();
  });

  it('FinishAction: leaves playback alone when no reply is queued', async () => {
    await started();
    stage().afterAction?.();
    expect(timeline().interrupt).not.toHaveBeenCalled();
  });

  it('SendDeferred and FinishAction: holds multiple replies until the action boundary', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    h.controller.userMessage('first', undefined, /* defer= */ true);
    h.controller.userMessage('second', undefined, /* defer= */ true);
    expect(timeline().interrupt).not.toHaveBeenCalled();
    stage().afterAction?.();
    expect(timeline().interrupt).toHaveBeenCalledOnce();
    finish({ status: 'interrupted' });
    const result = await report(h.controller.listen());
    expect(noReceipts(result.events)).toEqual([
      { kind: 'message', text: 'first' },
      { kind: 'message', text: 'second' },
    ]);
  });

  it('FinishAction: delivers a reply queued while the completed player is still settling', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    h.controller.userMessage('late', undefined, /* defer= */ true);
    finish();
    await settle();
    expect(timeline().interrupt).toHaveBeenCalledOnce();
    expect(noReceipts((await report(h.controller.listen())).events)).toEqual([{ kind: 'message', text: 'late' }]);
  });

  it('Store: saves queued replies without delivering or duplicating them in the live session', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    h.controller.userMessage('first', undefined, /* defer= */ true);
    h.controller.userMessage('second', undefined, /* defer= */ true);
    const saved = h.controller.saved;
    if (saved === undefined) throw new Error('Missing saved session');
    expect(saved.events).toEqual([
      { kind: 'message', text: 'first', receipt: 1 },
      { kind: 'message', text: 'second', receipt: 2 },
    ]);
    expect(timeline().interrupt).not.toHaveBeenCalled();
    const liveStage = stage();
    const restored = harness();
    restored.controller.revive(saved);
    const reported = [
      { kind: 'message', text: 'first' },
      { kind: 'message', text: 'second' },
    ];
    expect(noReceipts((await report(restored.controller.start())).events)).toEqual(reported);
    liveStage.afterAction?.();
    finish({ status: 'interrupted' });
    expect(noReceipts((await report(h.controller.listen())).events)).toEqual(reported);
  });

  it('SendDeferred: delivers immediately when no action is playing', async () => {
    const h = await started();
    h.controller.userMessage('now', undefined, /* defer= */ true);
    expect(timeline().interrupt).toHaveBeenCalledOnce();
    expect(noReceipts((await report(h.controller.listen())).events)).toEqual([{ kind: 'message', text: 'now' }]);
  });

  it('waits for an interrupted batch to finish before it reports, so the report says what was typed', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    const listen = h.controller.listen();
    h.controller.userInterrupt();
    expect(await pending(listen)).toBe(true);
    expect(h.traced).toContain('interrupt: discarding [], batch 1 plays on');
    finish({ status: 'interrupted' });
    expect((await report(listen)).batches).toEqual([{ id: 1, status: 'interrupted' }]);
  });

  it('DiscardedWaits: reports a step discarded while an interrupted batch plays once that batch ends, then rehearses the next', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    h.controller.userInterrupt();
    const discarded = h.controller.step(SAY);
    expect(await pending(discarded)).toBe(true);
    finish({ status: 'interrupted' });
    expect((await report(discarded)).batches.map((b) => b.status)).toEqual(['interrupted', 'discarded']);
    await report(h.controller.step(SAY));
    expect(rehearse).toHaveBeenCalledTimes(2);
  });

  it('ReadIsStart, ReportedWhilePlaying: stays stale after a report while the batch an interrupt left plays, until it completes', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    h.controller.userInterrupt();
    const timedOut = h.controller.step(SAY);
    await settle(CONFIG.maxBlockMs);
    expect(await report(timedOut)).toMatchObject({ batches: [{ id: 2, status: 'discarded' }], waiting: true });
    finish();
    await settle();
    expect((await report(h.controller.step(SAY))).batches).toEqual([{ id: 1, status: 'completed' }]);
    expect(rehearse).toHaveBeenCalledTimes(2);
  });

  it('ReportedWhilePlaying: publishes the finished batch after its delayed Facepalm beat before clearing stale', async () => {
    const facepalm = mock<FacepalmPort>();
    const beat = Promise.withResolvers<undefined>();
    facepalm.markBeat.mockReturnValueOnce(beat.promise);
    const h = harness({}, {}, undefined, facepalm);
    await h.controller.start('A task.');
    const finish = holdPlay();
    await report(h.controller.step([{ say: 'Ready?' }]));
    h.controller.userInterrupt();
    const timedOut = h.controller.step(SAY);
    await settle(CONFIG.maxBlockMs);
    expect((await report(timedOut)).batches.map((batch) => batch.status)).toEqual(['discarded']);
    finish();
    await settle();
    expect(h.traced).toContain('batch 1 completed');
    expect(h.controller.saved?.finished).toEqual([]);
    beat.resolve(undefined);
    await settle();
    expect(h.controller.saved?.finished).toEqual([{ id: 1, status: 'completed' }]);
    expect((await report(h.controller.step(SAY))).batches).toEqual([{ id: 1, status: 'completed' }]);
    expect(rehearse).toHaveBeenCalledTimes(2);
  });
});

describe('listen', () => {
  it('EventsDelivered: returns once something interrupts, and not for a quiet edit by others', async () => {
    const h = await started();
    const listen = h.controller.listen();
    h.controller.otherEdit(B, 'b', 'c', []);
    expect(await pending(listen)).toBe(true);
    h.controller.userMessage('Look.');
    expect(noReceipts((await report(listen)).events)).toEqual([
      { kind: 'edit', file: 'b.ts', diff: 'b.ts: b -> c', by: 'other' },
      { kind: 'message', text: 'Look.' },
    ]);
  });

  it('returns at once for a batch that did not complete, and waits while the queue plays', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    const listen = h.controller.listen();
    expect(await pending(listen)).toBe(true);
    finish({ status: 'failed', error: { kind: 'no_line', message: 'No.' } });
    expect((await report(listen)).batches[0]?.status).toBe('failed');
  });

  it('BlockedReturns: returns with `waiting` after MAX_BLOCK', async () => {
    const h = await started();
    const listen = h.controller.listen();
    await settle(CONFIG.maxBlockMs);
    expect(await report(listen)).toEqual({
      batches: [],
      events: [],
      turn: 'agent',
      waiting: true,
      navigatorCommentary: 'helpful',
      sessionId: h.controller.saved?.sessionId,
    });
    expect(h.traced.at(-1)).toMatch(/^report to listen: batches \[\], events \[\], waiting, \d+ chars$/);
  });

  it("NotWhileTyping, EditsReported, QuietDelivered: waits in the programmer's turn until they pause typing, or hand the turn back", async () => {
    const h = await started();
    h.controller.takeTurn();
    await report(h.controller.listen());
    const listen = h.controller.listen();
    h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }]);
    await settle(CONFIG.navigatorIdleMs - 1);
    h.controller.userEdit(A, 'ab', 'abc', [{ offset: 2, deleteLength: 0, text: 'c' }]);
    await settle(CONFIG.navigatorIdleMs - 1);
    expect(await pending(listen)).toBe(true);
    await settle(1);
    expect((await report(listen)).events).toEqual([{ kind: 'edit', file: 'a.ts', diff: 'a.ts: a -> abc', by: 'programmer' }]);
    const next = h.controller.listen();
    h.controller.userEdit(A, 'abc', 'abcd', []);
    h.controller.handBack('Your turn.', selection());
    expect(noReceipts((await report(next)).events)).toEqual([
      { kind: 'edit', file: 'a.ts', diff: 'a.ts: abc -> abcd', by: 'programmer' },
      { kind: 'turn', to: 'agent', message: 'Your turn.', selection: { ...selection(), file: 'a.ts' } },
    ]);
  });

  it('NoSilentPause: retains silent edits through idle timeouts and delivers them with a question', async () => {
    const h = await started();
    h.controller.setNavigatorCommentary('silent');
    await report(h.controller.listen());
    h.controller.takeTurn();
    await report(h.controller.listen());
    const listening = h.controller.listen();
    h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }]);
    await settle(CONFIG.navigatorIdleMs);
    expect(await pending(listening)).toBe(true);
    await settle(CONFIG.maxBlockMs);
    expect((await report(listening)).events).toEqual([]);
    const next = h.controller.listen();
    h.controller.userMessage('Why?');
    expect(noReceipts((await report(next)).events)).toEqual([
      { kind: 'edit', file: 'a.ts', diff: 'a.ts: a -> ab', by: 'programmer' },
      { kind: 'message', text: 'Why?' },
    ]);
  });

  it('SilentModeSwitch: discards a stale pause and re-arms retained edits after leaving silent', async () => {
    const h = await started();
    h.controller.takeTurn();
    await report(h.controller.listen());
    h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }]);
    await settle(CONFIG.navigatorIdleMs);
    h.controller.setNavigatorCommentary('silent');
    await report(h.controller.listen());
    const waiting = h.controller.listen();
    expect(await pending(waiting)).toBe(true);
    h.controller.setNavigatorCommentary('quiet');
    await report(waiting);
    const resumed = h.controller.listen();
    expect(await pending(resumed)).toBe(true);
    await settle(CONFIG.navigatorIdleMs);
    expect((await report(resumed)).navigator?.wakeReason).toBe('typing_pause');
  });

  it('SilentHandback: reports retained edits on handback after repeated timeouts', async () => {
    const h = await started();
    h.controller.setNavigatorCommentary('silent');
    await report(h.controller.listen());
    h.controller.takeTurn();
    await report(h.controller.listen());
    h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }]);
    for (let index = 0; index < 2; index++) {
      const listening = h.controller.listen();
      await settle(CONFIG.maxBlockMs);
      expect((await report(listening)).events).toEqual([]);
    }
    const listening = h.controller.listen();
    h.controller.handBack('Please take over.');
    expect(noReceipts((await report(listening)).events)).toEqual([
      { kind: 'edit', file: 'a.ts', diff: 'a.ts: a -> ab', by: 'programmer' },
      { kind: 'turn', to: 'agent', message: 'Please take over.' },
    ]);
  });

  it('keeps an established typing pause when switching between non-silent modes', async () => {
    const h = await started();
    h.controller.takeTurn();
    await report(h.controller.listen());
    h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }]);
    await settle(CONFIG.navigatorIdleMs);
    h.controller.setNavigatorCommentary('quiet');
    await report(h.controller.listen());
    expect((await report(h.controller.listen())).navigator?.wakeReason).toBe('typing_pause');
  });

  it('ignores an already queued navigator timer after handing back or replacing the session', async () => {
    const h = await started();
    h.controller.takeTurn();
    await report(h.controller.listen());
    h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }]);
    // Simulates a callback already queued when its timer was cleared.
    const clear = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => {});
    h.controller.handBack();
    await report(h.controller.listen());
    await settle(CONFIG.navigatorIdleMs);
    clear.mockRestore();
    h.controller.takeTurn();
    await report(h.controller.listen());
    const listening = h.controller.listen();
    expect(await pending(listening)).toBe(true);
    h.controller.userMessage('Next.');
    await report(listening);

    h.controller.userEdit(A, 'ab', 'abc', [{ offset: 2, deleteLength: 0, text: 'c' }]);
    const clearAgain = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(() => {});
    h.controller.endSession();
    await report(h.controller.listen());
    await h.controller.start('Replacement');
    h.controller.takeTurn();
    await report(h.controller.listen());
    await settle(CONFIG.navigatorIdleMs);
    clearAgain.mockRestore();
    const next = h.controller.listen();
    expect(await pending(next)).toBe(true);
    h.controller.userMessage('Replacement.');
    expect((await report(next)).navigator?.wakeReason).toBe('message');
  });

  it('preserves a due typing pause when a queued batch outlasts the timeout', async () => {
    const h = await started();
    h.controller.takeTurn();
    await report(h.controller.listen());
    h.controller.setTimeouts({ navigatorIdleMs: 10, maxBlockMs: 20 });
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    const listening = h.controller.listen();
    h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }]);
    await settle(20);
    expect((await report(listening)).navigator?.wakeReason).toBe('idle_timeout');
    finish();
    await settle();
    expect((await report(h.controller.listen())).navigator?.wakeReason).toBe('typing_pause');
  });

  it('restores an undelivered typing pause unless a newer edit superseded it', async () => {
    const h = await started();
    h.controller.takeTurn();
    await report(h.controller.listen());
    h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }]);
    await settle(CONFIG.navigatorIdleMs);
    const pause = await report(h.controller.listen());
    h.controller.restore(pause);
    expect((await report(h.controller.listen())).navigator?.wakeReason).toBe('typing_pause');
    h.controller.userEdit(A, 'ab', 'abc', [{ offset: 2, deleteLength: 0, text: 'c' }]);
    h.controller.restore(pause);
    const next = h.controller.listen();
    expect(await pending(next)).toBe(true);
    await settle(CONFIG.navigatorIdleMs);
    expect((await report(next)).navigator?.wakeReason).toBe('typing_pause');
  });

  it('AutoTakeTurn: first edit and turn arrive together before a pending listen settles', async () => {
    const h = await started();
    const listening = h.controller.listen();
    expect(await pending(listening)).toBe(true);
    h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }], true);
    const result = await report(listening);
    expect(result.turn).toBe('programmer');
    expect(result.events).toEqual([
      { kind: 'edit', file: 'a.ts', diff: 'a.ts: a -> ab', by: 'programmer' },
      { kind: 'turn', to: 'programmer' },
    ]);
    expect(h.controller.turn).toBe('programmer');
    h.controller.userEdit(A, 'ab', 'abc', [{ offset: 2, deleteLength: 0, text: 'c' }], true);
    expect(posted(h).filter((event) => event.type === 'turn' && event.to === 'programmer')).toHaveLength(1);
  });

  it('AutoTakeTurn: defers a reentrant report until interruption completes', async () => {
    const h = await started();
    h.controller.requestAttention();
    await settle();
    const listening = h.controller.listen();
    expect(await pending(listening)).toBe(true);
    let eventsDuringRelease: unknown;
    h.controller.onDiagnostic = (event) => {
      if (event.kind === 'pause' && !event.paused) {
        h.controller.userMessage('A question');
        eventsDuringRelease = h.controller.saved?.events;
      }
    };
    h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }], true);
    expect(eventsDuringRelease).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'turn', to: 'programmer' })]));
    expect(noReceipts((await report(listening)).events)).toEqual([
      { kind: 'edit', file: 'a.ts', diff: 'a.ts: a -> ab', by: 'programmer' },
      { kind: 'turn', to: 'programmer' },
      { kind: 'message', text: 'A question' },
    ]);
  });

  it('AutoTakeTurn: does not publish a stale turn after a reentrant handback', async () => {
    const h = await started();
    h.controller.requestAttention();
    await settle();
    h.controller.onDiagnostic = (event) => {
      if (event.kind === 'pause' && !event.paused) h.controller.handBack();
    };
    h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }], true);
    expect(h.controller.turn).toBe('agent');
    expect(posted(h)).not.toContainEqual({ type: 'turn', to: 'programmer' });
  });

  it('AutoTakeTurn: a disabled or no-op edit does not change turn', async () => {
    const h = await started();
    h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }]);
    expect(h.controller.turn).toBe('agent');
    h.controller.userEdit(A, 'ab', 'ab', [{ offset: 0, deleteLength: 0, text: '' }], true);
    expect(h.controller.turn).toBe('agent');
  });

  it('AutoTakeTurn: preserves manual pause and does not take over a suspended session', async () => {
    const h = await started();
    h.controller.pause();
    h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }], true);
    expect(h.controller.turn).toBe('programmer');
    expect(h.controller.isPaused).toBe(true);
    h.controller.handBack();
    h.controller.disconnect();
    h.controller.userEdit(A, 'ab', 'abc', [{ offset: 2, deleteLength: 0, text: 'c' }], true);
    expect(h.controller.turn).toBe('agent');
  });

  it('HandHelp: a programmer-turn hand sends one ordinary hint request with a safe cursor', async () => {
    const h = harness();
    await h.controller.start('A task.', ROOT);
    h.controller.setNavigatorCommentary('silent');
    await report(h.controller.listen());
    h.controller.takeTurn();
    await report(h.controller.listen());
    vi.spyOn(h.editor, 'programmerCursor').mockReturnValue({ file: A, line: 4, column: 3 });
    const listening = h.controller.listen();
    h.controller.requestAttention();
    const help = await report(listening);
    expect(help.navigator?.wakeReason).toBe('message');
    expect(help.navigator?.programmerCursor).toEqual({ file: 'a.ts', line: 4, column: 3 });
    expect(noReceipts(help.events)).toEqual([{ kind: 'message', text: 'Can you give me a hint here? (a.ts:4:3)' }]);
    expect(h.controller.turn).toBe('programmer');
    expect(h.controller.isPaused).toBe(false);
    h.controller.restore(help);
    const replay = await report(h.controller.listen());
    expect(replay.events).toEqual(help.events);
    expect(posted(h)).not.toContainEqual({ type: 'say', text: "What's up?" });
    expect(posted(h)).not.toContainEqual({ type: 'attention', state: 'requested' });
    const next = h.controller.listen();
    expect(await pending(next)).toBe(true);
    h.controller.requestAttention();
    expect(noReceipts((await report(next)).events)).toEqual([{ kind: 'message', text: 'Can you give me a hint here? (a.ts:4:3)' }]);
  });

  it('HandHelp: avoids unsafe or missing cursor locations and preserves a manual pause', async () => {
    const h = harness();
    await h.controller.start('A task.', ROOT);
    h.controller.takeTurn();
    await report(h.controller.listen());
    h.controller.pause();
    for (const cursor of [
      undefined,
      { file: '/outside/file.ts', line: 1, column: 1 },
      { file: '/project/bad\nfile.ts', line: 1, column: 1 },
      { file: '/project/bad\u0085file.ts', line: 1, column: 1 },
    ]) {
      vi.spyOn(h.editor, 'programmerCursor').mockReturnValue(cursor);
      const listening = h.controller.listen();
      h.controller.requestAttention();
      const help = await report(listening);
      expect(noReceipts(help.events)).toEqual([{ kind: 'message', text: 'Can you give me a hint here?' }]);
      expect(help.paused).toEqual(['programmer']);
    }
  });

  it('reports navigator timeout elapsed and the current programmer cursor', async () => {
    const h = await started();
    h.controller.takeTurn();
    await report(h.controller.listen());
    vi.spyOn(h.editor, 'programmerCursor').mockReturnValue({ file: A, line: 4, column: 3 });
    h.controller.setTimeouts({ maxBlockMs: 45_000 });
    const listening = h.controller.listen();
    await settle(9999);
    expect(await pending(listening)).toBe(true);
    await settle(1);
    expect((await report(listening)).navigator).toEqual({
      wakeReason: 'idle_timeout',
      elapsedMs: 10_000,
      programmerCursor: { file: 'a.ts', line: 4, column: 3 },
    });
  });

  it('reports a typing pause after a timeout already delivered the edit', async () => {
    const h = await started();
    h.controller.takeTurn();
    await report(h.controller.listen());
    h.controller.setTimeouts({ maxBlockMs: 10, navigatorIdleMs: 20 });
    const first = h.controller.listen();
    h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }]);
    await settle(10);
    expect((await report(first)).navigator?.wakeReason).toBe('idle_timeout');
    const next = h.controller.listen();
    await settle(10);
    expect((await report(next)).navigator?.wakeReason).toBe('typing_pause');
  });

  it("returns in the programmer's turn for something other than an edit", async () => {
    const h = await started();
    h.controller.takeTurn();
    await report(h.controller.listen());
    const listen = h.controller.listen();
    h.controller.userInterrupt();
    expect((await report(listen)).events).toEqual([{ kind: 'interrupt' }]);
  });
});

describe('cancelled calls', () => {
  it('CancelReleases, ChainProgresses, EventsDelivered: releases a blocked call without consuming the report', async () => {
    const h = await started();
    const abort = new AbortController();
    const listen = h.controller.listen(abort.signal);
    await settle();
    abort.abort();
    await expect(listen).rejects.toMatchObject({ code: 'cancelled' });
    h.controller.userMessage('Kept.');
    expect(noReceipts((await report(h.controller.listen())).events)).toEqual([{ kind: 'message', text: 'Kept.' }]);
    abort.abort();
  });

  it('cancels a call aborted before it blocks, and a call already aborted when it is made', async () => {
    const h = await started();
    const abort = new AbortController();
    abort.abort();
    await expect(h.controller.listen(abort.signal)).rejects.toMatchObject({ code: 'cancelled', message: 'The call was cancelled.' });
    await expect(h.controller.step([], abort.signal)).rejects.toMatchObject({ code: 'cancelled' });
  });

  it('lets an aborted listener go once its call is no longer the open one', async () => {
    const h = await started();
    const abort = new AbortController();
    const listen = h.controller.listen(abort.signal);
    h.controller.userInterrupt();
    await report(listen);
    const next = h.controller.listen();
    abort.abort();
    expect(await pending(next)).toBe(true);
    h.controller.userInterrupt();
    await report(next);
  });

  it('carries on past a call that failed', async () => {
    const h = await started();
    await expect(h.controller.start()).rejects.toMatchObject({ code: 'session_active' });
    h.controller.userInterrupt();
    expect((await report(h.controller.listen())).events).toEqual([{ kind: 'interrupt' }]);
  });
});

describe('read', () => {
  it("reads a file's lines between two, saying whether it ends, and knows them from then", async () => {
    const h = await started({}, { 'a.ts': 'one\ntwo\nthree\n' });
    h.editor.isDirty.mockResolvedValueOnce(true);
    expect(await h.controller.read('a.ts', 2)).toEqual({
      file: 'a.ts',
      dirty: true,
      lines: [
        { number: 2, text: 'two' },
        { number: 3, text: 'three' },
      ],
      end: { final_newline: true },
    });
    expect(await h.controller.read('a.ts', 0, 1)).toEqual({ file: 'a.ts', dirty: false, lines: [{ number: 1, text: 'one' }] });
    expect(await h.controller.read('a.ts', 5, 9)).toEqual({ file: 'a.ts', dirty: false, lines: [], end: { final_newline: true } });
  });

  it("Read: reads a file as the queued batches leave it, with their lines, and the editor's once they are stale", async () => {
    const h = await started({}, { 'a.ts': 'now\n' });
    holdPlay();
    const queuedLines = rehearsed({}, { 'a.ts': 'planned\n' });
    await report(h.controller.step(SAY));
    expect((await h.controller.read('a.ts')).lines).toEqual([{ number: 1, text: 'planned' }]);
    expect(queuedLines.of).toHaveBeenCalledWith(A, 'planned\n');
    expect(await h.controller.read('b.ts').catch((error: unknown) => error)).toMatchObject({ code: 'invalid_arguments' });
    h.controller.userInterrupt();
    expect((await h.controller.read('a.ts')).lines).toEqual([{ number: 1, text: 'now' }]);
  });

  it("refuses a file that doesn't exist, which a move creates, and passes on any other failure", async () => {
    const h = await started();
    await expect(h.controller.read('missing.ts')).rejects.toMatchObject({
      code: 'invalid_arguments',
      message: "missing.ts doesn't exist. A `move` to it creates it, empty.",
    });
    h.editor.getText.mockRejectedValueOnce(new Error('disk unreadable'));
    await expect(h.controller.read('a.ts')).rejects.toThrow('disk unreadable');
    expect(h.controller.resolveFile('a.ts')).toBe(A);
  });
});

describe('restore', () => {
  it('HeldMeansStale, BatchesDelivered: reports a returned rejection again, discarding steps until it has', async () => {
    const h = await started();
    const rejected = { index: 1, action: { say: 'x' }, error: { kind: 'no_line' as const, message: 'No.' } };
    h.controller.restore({ sessionId: h.controller.saved?.sessionId, batches: [], events: [], turn: 'agent', rejected });
    const discarded = await report(h.controller.step(SAY));
    expect(discarded).toMatchObject({ rejected, batches: [{ status: 'discarded' }] });
    expect(rehearse).not.toHaveBeenCalled();
  });

  it('NoUnmarkedRepeat: says a returned report may repeat one already seen, and marks each returned rejection the agent may have seen', async () => {
    const h = await started();
    const rejected = { index: 1, action: { say: 'x' }, error: { kind: 'no_line' as const, message: 'No.' } };
    h.controller.restore(
      { sessionId: h.controller.saved?.sessionId, batches: [{ id: 1, status: 'completed' }], events: [], turn: 'agent' },
      /* mayRepeat= */ true,
    );
    h.controller.restore(
      { sessionId: h.controller.saved?.sessionId, batches: [], events: [], turn: 'agent', rejected },
      /* mayRepeat= */ true,
    );
    h.controller.restore({ sessionId: h.controller.saved?.sessionId, batches: [], events: [], turn: 'agent', rejected });
    const first = await report(h.controller.listen());
    expect(first).toMatchObject({ batches: [{ id: 1 }], repeated: true, rejected });
    const second = await report(h.controller.listen());
    expect(second.repeated).toBeUndefined();
    expect(second.rejected).toEqual(rejected);
  });

  it("marks the session stale for a returned report's interrupting events or unfinished batches, not for others' quiet edits", async () => {
    const h = await started();
    h.controller.restore({
      sessionId: h.controller.saved?.sessionId,
      batches: [],
      events: [{ kind: 'edit', file: 'b.ts', diff: 'x', by: 'other' }],
      turn: 'agent',
    });
    expect((await report(h.controller.listen())).events).toEqual([{ kind: 'edit', file: 'b.ts', diff: 'x', by: 'other' }]);
    holdPlay();
    expect((await report(h.controller.step(SAY))).submitted).toEqual({ id: 1, status: 'playing' });
    h.controller.restore({
      sessionId: h.controller.saved?.sessionId,
      batches: [{ id: 9, status: 'interrupted' }],
      events: [],
      turn: 'agent',
    });
    expect((await report(h.controller.step(SAY))).batches.map((b) => [b.id, b.status])).toEqual([
      [2, 'discarded'],
      [9, 'interrupted'],
    ]);
  });

  it('EndDelivered, EventsDelivered: reports a returned report again after the programmer ended the session with it (#60)', async () => {
    const h = await started();
    h.controller.userMessage('Last words.');
    h.controller.endSession();
    const last = await report(h.controller.listen());
    expect(noReceipts(last.events)).toEqual([{ kind: 'message', text: 'Last words.' }, { kind: 'end' }]);
    h.controller.restore(last);
    expect(h.controller.isActive).toBe(false);
    expect((await report(h.controller.listen())).events).toEqual(last.events);
    await expect(h.controller.listen()).rejects.toMatchObject({ code: 'no_session' });
  });

  it('BatchesDelivered: keeps an ended session until its returned rejections are reported, one per call', async () => {
    const h = await started();
    h.controller.restore({ sessionId: h.controller.saved?.sessionId, batches: [], events: [], turn: 'agent', rejected: heldRejection(1) });
    h.controller.restore({ sessionId: h.controller.saved?.sessionId, batches: [], events: [], turn: 'agent', rejected: heldRejection(2) });
    h.controller.endSession();
    expect((await report(h.controller.listen())).rejected?.index).toBe(1);
    expect((await report(h.controller.listen())).rejected?.index).toBe(2);
    await expect(h.controller.listen()).rejects.toMatchObject({ code: 'no_session' });
  });

  it('takes no report back with no session, open or just closed', () => {
    const { controller } = harness();
    controller.restore({ batches: [], events: [], turn: 'agent' });
    expect(controller.isActive).toBe(false);
  });

  it('revives a session saved by 0.6.10 or earlier, which holds null for a selection never set', () => {
    const h = harness();
    // A JSON null, as such a session holds.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const none = JSON.parse('null') as undefined;
    h.controller.revive({
      scene: { turn: 'agent', cursor: { file: A, offset: 0 }, selection: none, allowedCommands: [] },
      finished: [],
      events: [],
    });
    expect(scene()).toMatchObject({ cursor: { file: A, offset: 0 }, selection: undefined });
  });
});

describe('message receipts (#117)', () => {
  it('Send, Report, NoFalseReceipt: shows a message waiting until a report carries it, then received', async () => {
    const h = await started();
    h.controller.userMessage('One.');
    h.controller.userMessage('Two.');
    expect(posted(h).filter((e) => e.type === 'receipt')).toEqual([]);
    await h.controller.listen();
    expect(posted(h).findLast((e) => e.type === 'receipt')).toEqual({ type: 'receipt', ids: [1, 2], received: true });
  });

  it('Report: posts no receipt for a report without a message', async () => {
    const h = await started();
    h.controller.userInterrupt();
    await h.controller.listen();
    expect(posted(h).filter((e) => e.type === 'receipt')).toEqual([]);
  });

  it('RestoreUnseen and RestoreRepeat, NoSeenWaiting: only a report the agent never saw makes its messages wait again', async () => {
    const h = await started();
    h.controller.userMessage('Unseen.');
    h.controller.restore(await h.controller.listen());
    expect(posted(h).findLast((e) => e.type === 'receipt')).toEqual({ type: 'receipt', ids: [1], received: false });
    const again = await h.controller.listen();
    expect(posted(h).findLast((e) => e.type === 'receipt')).toEqual({ type: 'receipt', ids: [1], received: true });
    const before = posted(h).length;
    h.controller.restore(again, /* mayRepeat= */ true);
    expect(
      posted(h)
        .slice(before)
        .filter((e) => e.type === 'receipt'),
    ).toEqual([]);
  });

  it('NoSeenWaiting, GuardSticky: a message the agent may have seen never waits again, even if a later report is put back unseen', async () => {
    const h = await started();
    h.controller.userMessage('Maybe seen.');
    h.controller.restore(await h.controller.listen(), /* mayRepeat= */ true);
    const unseen = await h.controller.listen();
    const before = posted(h).length;
    h.controller.restore(unseen);
    expect(
      posted(h)
        .slice(before)
        .filter((e) => e.type === 'receipt'),
    ).toEqual([]);
  });

  it('Send: a handback that says something waits for its report; a plain one has no receipt', async () => {
    const h = await started();
    h.controller.takeTurn();
    h.controller.handBack('Your turn.');
    expect(posted(h).findLast((e) => e.type === 'turn')).toEqual({
      type: 'turn',
      to: 'agent',
      message: 'Your turn.',
      ref: undefined,
      receipt: 1,
    });
    h.controller.takeTurn();
    h.controller.handBack();
    expect(posted(h).findLast((e) => e.type === 'turn')).toEqual({ type: 'turn', to: 'agent', message: undefined, ref: undefined });
    await h.controller.listen();
    expect(posted(h).filter((e) => e.type === 'receipt')).toEqual([{ type: 'receipt', ids: [1], received: true }]);
  });

  it('Reload: keeps receipt identities already allocated by the same controller', async () => {
    const h = await started();
    const saved = h.controller.saved;
    if (saved === undefined) throw new Error('Missing saved session');
    h.controller.userMessage('May have been seen.');
    h.controller.restore(await h.controller.listen(), /* mayRepeat= */ true);
    await h.controller.end();
    h.controller.revive(saved);
    await h.controller.start();
    h.controller.userMessage('New message.');
    const restoredReport = await h.controller.listen();
    h.controller.restore(restoredReport);
    expect(posted(h).findLast((e) => e.type === 'receipt')).toEqual({ type: 'receipt', ids: [2], received: false });
  });

  it('Reload: saves the next receipt and never reuses one after a reload', async () => {
    const h = await started();
    h.controller.userMessage('Kept.');
    const saved = h.controller.saved;
    if (saved === undefined) throw new Error('Missing saved session');
    expect(saved.nextReceipt).toBe(2);
    for (const [nextReceipt, expected] of [
      [7, 7],
      [undefined, 2],
      [1, 2],
      [Number.NaN, 2],
    ] as const) {
      const restored = harness();
      restored.controller.revive({ ...saved, nextReceipt });
      await restored.controller.start();
      restored.controller.userMessage('New.');
      expect(posted(restored).findLast((e) => e.type === 'programmer')).toMatchObject({ receipt: expected });
    }
    const empty = harness();
    empty.controller.revive({ ...saved, events: [{ kind: 'interrupt' }], nextReceipt: undefined });
    await empty.controller.start();
    empty.controller.userMessage('First.');
    expect(posted(empty).findLast((e) => e.type === 'programmer')).toMatchObject({ receipt: 1 });
  });
});

describe('a reply to a waiting agent (#125)', () => {
  for (const reason of ['reply', 'away', 'programmer'] as const) {
    it(`NoPausedReply: a reply sent during a ${reason} pause answers the listening agent with no pause`, async () => {
      const h = await started();
      const listening = h.controller.listen();
      await settle(CONFIG.listenGraceMs);
      h.controller.pause(reason);
      h.controller.userMessage('But anyway.', undefined, /* defer= */ false, { resume: true });
      const answered = await report(listening);
      expect(answered.events.map((event) => event.kind)).toEqual(['message']);
      expect(answered.paused).toBeUndefined();
      expect(h.controller.isPaused).toBe(false);
    });
  }

  it('NoPausedReply: a handback with a message answers the listening agent with no pause', async () => {
    const h = await started();
    h.controller.takeTurn();
    await report(h.controller.listen());
    const listening = h.controller.listen();
    await settle(CONFIG.listenGraceMs);
    h.controller.pause('reply');
    h.controller.handBack('Your turn.', undefined, { resume: true });
    const answered = await report(listening);
    expect(answered.events.at(-1)).toMatchObject({ kind: 'turn', to: 'agent', message: 'Your turn.' });
    expect(answered.paused).toBeUndefined();
    expect(h.controller.isPaused).toBe(false);
  });

  it('keeps the pause for a message recorded without resuming, as a deferred send or a test does', async () => {
    const h = await started();
    const listening = h.controller.listen();
    await settle(CONFIG.listenGraceMs);
    h.controller.pause('programmer');
    h.controller.userMessage('Noted.');
    expect((await report(listening)).paused).toEqual(['programmer']);
    expect(h.controller.isPaused).toBe(true);
  });
});

describe("the programmer's input", () => {
  it('records a message, with the code they had selected, and shows it in the panel', async () => {
    const h = await started();
    h.controller.userMessage('This.', selection());
    expect(posted(h).at(-1)).toEqual({ type: 'programmer', text: 'This.', ref: { file: 'a.ts', line: 1, endLine: 2 }, receipt: 1 });
    // The receipt travels with the report, so one put back through the relay keeps it; the relay renders only the text (#117).
    expect((await report(h.controller.listen())).events).toEqual([
      { kind: 'message', text: 'This.', selection: { ...selection(), file: 'a.ts' }, receipt: 1 },
    ]);
  });

  it('records an interrupt, stopping playback', async () => {
    const h = await started();
    h.controller.userInterrupt();
    expect(posted(h).at(-1)).toEqual({ type: 'interrupt' });
    expect(timeline().interrupt).toHaveBeenCalled();
  });

  it('ignores input with no session, or with an ended one', () => {
    const h = harness();
    h.controller.userMessage('Hello?');
    h.controller.userInterrupt();
    h.controller.userEdit(A, 'a', 'b', []);
    h.controller.otherEdit(A, 'a', 'b', []);
    h.controller.takeTurn();
    h.controller.handBack();
    h.controller.endSession();
    expect(posted(h)).toEqual([]);
    expect(h.controller.turn).toBeUndefined();
  });

  it('NetReported, EditInterrupts, OnePendingEdit: reports programmer edits as one diff a file, the agent cursor moving with them', async () => {
    const h = await started();
    const changes = [
      { offset: 0, deleteLength: 0, text: 'x' },
      { offset: 1, deleteLength: 0, text: 'y' },
    ];
    h.controller.otherEdit(A, 'a', 'xa', [changes[0] ?? { offset: 0, deleteLength: 0, text: '' }]);
    h.controller.userEdit(A, 'xa', 'xya', [changes[1] ?? { offset: 0, deleteLength: 0, text: '' }]);
    h.controller.otherEdit(A, 'xya', 'xyab', []);
    expect(player().transform.mock.calls).toEqual([
      [A, changes[0]],
      [A, changes[1]],
    ]);
    expect(sessionLines().apply).toHaveBeenCalledTimes(2);
    expect((await report(h.controller.listen())).events).toEqual([
      { kind: 'edit', file: 'a.ts', diff: 'a.ts: a -> xyab', by: 'programmer' },
    ]);
    expect(h.traced).toContain(`edit ${A} by other`);
  });

  it('Explained: reports an interrupting edit the programmer undid, and drops a quiet edit by others that was undone', async () => {
    const h = await started();
    h.controller.otherEdit(B, 'b', 'c', []);
    h.controller.otherEdit(B, 'c', 'b', []);
    h.controller.userEdit(A, 'a', 'b', []);
    h.controller.userEdit(A, 'b', 'a', []);
    expect((await report(h.controller.listen())).events).toEqual([{ kind: 'edit', file: 'a.ts', diff: '', by: 'programmer' }]);
  });

  it('reports an edit whose diff a restored report already carries, as it was', async () => {
    const h = await started();
    h.controller.restore({
      sessionId: h.controller.saved?.sessionId,
      batches: [],
      events: [{ kind: 'edit', file: 'a.ts', diff: '@@', omitted: 900, by: 'programmer' }],
      turn: 'agent',
    });
    h.controller.restore({
      sessionId: h.controller.saved?.sessionId,
      batches: [],
      events: [{ kind: 'edit', file: 'b.ts', diff: '@@', by: 'other' }],
      turn: 'agent',
    });
    expect((await report(h.controller.listen())).events).toEqual([
      { kind: 'edit', file: 'b.ts', diff: '@@', by: 'other' },
      { kind: 'edit', file: 'a.ts', diff: '@@', omitted: 900, by: 'programmer' },
    ]);
  });

  it("ReadIsStart: an edit by others to a file a queued batch edits interrupts it, and to another file the queue's rehearsals follow it", async () => {
    const h = await started();
    holdPlay();
    rehearsed({}, {}, ['a.ts']);
    await report(h.controller.step(SAY));
    const changes = [{ offset: 0, deleteLength: 0, text: 'x' }];
    h.controller.otherEdit(B, 'b', 'xb', changes);
    expect(lineChanges).toHaveBeenCalledWith('b', changes);
    expect(followChange).toHaveBeenCalledWith(expect.objectContaining({ edits: new Set([A]) }), B, 'xb', changes);
    expect(timeline().interrupt).not.toHaveBeenCalled();
    h.controller.otherEdit(A, 'a', 'xa', changes);
    expect(timeline().interrupt).toHaveBeenCalled();
    h.controller.otherEdit(A, 'xa', 'xya', []);
    expect(vi.mocked(followChange).mock.calls).toHaveLength(1);
  });

  it('OnlyTalkInTheirTurn: takes the turn, interrupting playback, and hands it back with no message or selection', async () => {
    const h = await started();
    scene().focus = 'point';
    h.controller.takeTurn();
    expect(h.controller.turn).toBe('programmer');
    expect(scene().focus).toBe('cursor');
    expect(timeline().interrupt).toHaveBeenCalled();
    h.controller.takeTurn();
    h.controller.handBack();
    h.controller.handBack();
    expect(posted(h).filter((event) => event.type === 'turn')).toEqual([
      { type: 'turn', to: 'programmer' },
      { type: 'turn', to: 'agent', message: undefined, ref: undefined },
    ]);
    expect((await report(h.controller.listen())).events).toEqual([
      { kind: 'turn', to: 'programmer' },
      { kind: 'turn', to: 'agent' },
    ]);
  });

  it('EndDelivered: ends when the programmer ends it, delivering a final report', async () => {
    const h = await started();
    h.controller.endSession();
    expect(h.controller.isActive).toBe(false);
    expect(posted(h).at(-1)).toEqual({ type: 'session', active: false, reason: 'programmer' });
    expect((await report(h.controller.listen())).events).toEqual([{ kind: 'end' }]);
    expect(h.traced).toContain('session closed');
    expect(h.editor.cleanupIdleTerminals.mock.calls).toEqual([[]]);
    expect(h.editor.renderPoint.mock.calls).toContainEqual([undefined]);
  });

  it("ends with the agent's end once its batches have played, and closes the session", async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    const end = h.controller.end();
    expect(await pending(end)).toBe(true);
    finish();
    expect((await report(end)).batches).toEqual([{ id: 1, status: 'completed' }]);
    expect(h.controller.isActive).toBe(false);
    await expect(h.controller.listen()).rejects.toMatchObject({ code: 'no_session' });
  });
});

describe('the cursor in a report', () => {
  it("adds the cursor's line to a report when it moved since the agent last saw it, and knows its line from then", async () => {
    const h = await started();
    const cursorLine = { number: 2, text: `x${CURSOR_MARKER}` };
    const shown = { code: { file: 'a.ts', lines: [cursorLine] }, sighting: { file: A, text: 'a\nx', lines: [2] }, cursorLine };
    scene().cursor = { file: A, offset: 3 };
    player().codeAt.mockResolvedValue(shown);
    h.controller.userInterrupt();
    expect((await report(h.controller.listen())).cursor).toEqual(shown.code);
    expect(player().codeAt).toHaveBeenCalledWith({ file: A, offset: 3 });
    expect(sessionLines().of).toHaveBeenCalledWith(A, 'a\nx');
    h.controller.userInterrupt();
    expect((await report(h.controller.listen())).cursor).toBeUndefined();
  });

  it("leaves it out when a batch's code showed it, and when the code can't be read", async () => {
    const h = await started();
    scene().cursor = { file: A, offset: 1 };
    const cursorLine = { number: 1, text: `x${CURSOR_MARKER}` };
    const code = { file: 'a.ts', lines: [cursorLine] };
    player().codeAt.mockResolvedValue({ code, sighting: { file: A, text: 'x', lines: [1] }, cursorLine });
    player().play.mockResolvedValueOnce({ result: { id: 1, status: 'completed', code }, sightings: [], editedFiles: [] });
    await report(h.controller.step(SAY));
    await settle();
    expect((await report(h.controller.listen())).cursor).toBeUndefined();
    player().codeAt.mockRejectedValueOnce(new Error('gone'));
    h.controller.userInterrupt();
    expect((await report(h.controller.listen())).events).toEqual([{ kind: 'interrupt' }]);
  });
});

describe('pause and resume', () => {
  it('Attention: grants idle floor, publishes paused state and releases only its hold', async () => {
    const narration = mock<NarrationPort>();
    narration.attentionCue.mockResolvedValue(undefined);
    const h = harness({}, {}, narration);
    await h.controller.start();
    expect(h.controller.isAttentionGranted).toBe(false);
    h.controller.requestAttention();
    await settle();
    expect(posted(h)).toContainEqual({ type: 'attention', state: 'granted' });
    expect(h.controller.isPaused).toBe(true);
    expect(h.controller.isAttentionGranted).toBe(true);
    expect(narration.attentionCue).toHaveBeenCalledOnce();
    expect(posted(h)).toContainEqual({ type: 'say', text: "What's up?" });
    h.controller.resume();
    expect(h.controller.isPaused).toBe(false);
    expect(h.controller.isAttentionGranted).toBe(false);
    expect(vi.mocked(narration.cancel)).toHaveBeenCalled();
  });

  it('Attention: cancel and disconnect fence a pending speech completion', async () => {
    const h = await started();
    const { promise, resolve } = Promise.withResolvers<void>();
    h.controller.requestAttention();
    h.controller.requestAttention();
    h.controller.requestAttention();
    const currentStage = stage();
    if (currentStage.attentionBoundary === undefined) throw new Error('Missing boundary');
    const waiting = currentStage.attentionBoundary(promise);
    h.controller.disconnect();
    h.controller.endSession();
    resolve();
    await waiting;
    expect(posted(h)).not.toContainEqual({ type: 'attention', state: 'granted' });
  });

  it('HandHelp: taking the turn cancels a pending grant without a late cue', async () => {
    const h = await started();
    const speech = Promise.withResolvers<void>();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    h.controller.requestAttention();
    const currentStage = stage();
    if (currentStage.attentionBoundary === undefined) throw new Error('Missing boundary');
    const boundary = currentStage.attentionBoundary(speech.promise);
    h.controller.takeTurn();
    speech.resolve();
    finish();
    await boundary;
    await settle();
    expect(h.controller.turn).toBe('programmer');
    expect(h.controller.isPaused).toBe(false);
    expect(posted(h)).not.toContainEqual({ type: 'say', text: "What's up?" });
  });

  it('HandHelp: taking the turn releases an already granted attention hold', async () => {
    const h = await started();
    h.controller.requestAttention();
    await settle();
    expect(h.controller.isAttentionGranted).toBe(true);
    h.controller.takeTurn();
    expect(h.controller.isAttentionGranted).toBe(false);
    expect(h.controller.isPaused).toBe(false);
  });

  it('HandHelp: a session closed while releasing attention cannot take the turn', async () => {
    const h = await started();
    h.controller.requestAttention();
    await settle();
    h.controller.onDiagnostic = (event) => {
      if (event.kind === 'pause' && !event.paused) h.controller.endSession();
    };
    h.controller.takeTurn();
    expect(posted(h)).not.toContainEqual({ type: 'turn', to: 'programmer' });
  });

  it('Attention: an ordinary action boundary does not wait', async () => {
    await started();
    const currentStage = stage();
    if (currentStage.attentionBoundary === undefined) throw new Error('Missing boundary');
    await currentStage.attentionBoundary(Promise.resolve());
  });

  it('Attention: reports a granted hold and tolerates repeated or inactive clicks', async () => {
    const h = harness();
    h.controller.requestAttention();
    expect(posted(h)).toEqual([]);
    await h.controller.start();
    h.controller.requestAttention();
    await settle();
    h.controller.requestAttention();
    expect((await report(h.controller.listen())).paused).toEqual(['attention']);
    h.controller.resume();
  });

  it('Attention: waits for a running player to finish before granting at idle', async () => {
    const h = await started();
    const finish = holdPlay();
    void h.controller.step([{ say: 'Working.' }]);
    await settle();
    h.controller.requestAttention();
    finish();
    await settle();
    expect(posted(h)).toContainEqual({ type: 'attention', state: 'granted' });
    h.controller.resume();
  });

  it('Attention: diagnostic release prevents stale grant publication', async () => {
    const narration = mock<NarrationPort>();
    narration.attentionCue.mockResolvedValue(undefined);
    const h = harness({}, {}, narration);
    await h.controller.start();
    h.controller.onDiagnostic = (event) => {
      if (event.kind === 'pause' && event.reasons.includes('attention')) h.controller.resume();
    };
    h.controller.requestAttention();
    await settle();
    expect(h.controller.isPaused).toBe(false);
    expect(posted(h)).not.toContainEqual({ type: 'attention', state: 'granted' });
    expect(narration.attentionCue).not.toHaveBeenCalled();
  });

  it('Attention: diagnostic observer closing the session fences grant publication', async () => {
    const h = await started();
    h.controller.onDiagnostic = (event) => {
      if (event.kind === 'pause' && event.reasons.includes('attention')) {
        h.controller.disconnect();
        h.controller.endSession();
      }
    };
    h.controller.requestAttention();
    await settle();
    expect(posted(h)).not.toContainEqual({ type: 'attention', state: 'granted' });
  });

  it('Attention: a diagnostic observer can request a successor during release', async () => {
    const h = await started();
    h.controller.requestAttention();
    await settle();
    const currentStage = stage();
    if (currentStage.attentionBoundary === undefined) throw new Error('Missing boundary');
    let finished = false;
    const waiting = currentStage.attentionBoundary(Promise.resolve()).then(() => {
      finished = true;
    });
    h.controller.onDiagnostic = (event) => {
      if (event.kind === 'pause' && !event.paused) {
        h.controller.onDiagnostic = undefined;
        h.controller.requestAttention();
      }
    };
    h.controller.resume();
    expect(posted(h).at(-1)).not.toEqual({ type: 'attention', state: 'none' });
    await settle();
    expect(h.controller.isPaused).toBe(true);
    expect(finished).toBe(false);
    h.controller.resume();
    await waiting;
    expect(finished).toBe(true);
  });

  it('Attention: a reentrant observer can release before the cue is posted', async () => {
    const h = await started();
    h.panel.post.mockImplementation((event) => {
      if (event.type === 'attention' && event.state === 'granted') h.controller.resume();
    });
    h.controller.requestAttention();
    await settle();
    expect(posted(h)).not.toContainEqual({ type: 'say', text: "What's up?" });
  });

  it('Attention: an observer may replace a grant before its cue', async () => {
    const h = await started();
    let replaced = false;
    h.panel.post.mockImplementation((event) => {
      if (event.type === 'attention' && event.state === 'granted' && !replaced) {
        replaced = true;
        h.controller.resume();
        h.controller.requestAttention();
      }
    });
    h.controller.requestAttention();
    await settle();
    expect(posted(h).filter((event) => event.type === 'attention' && event.state === 'granted')).toHaveLength(2);
    expect(posted(h).filter((event) => event.type === 'say' && event.text === "What's up?")).toHaveLength(1);
    h.controller.resume();
  });

  it('Attention: a second boundary waits for the same granted hold and its successor', async () => {
    const h = await started();
    h.controller.requestAttention();
    await settle();
    const currentStage = stage();
    if (currentStage.attentionBoundary === undefined) throw new Error('Missing boundary');
    const waiting = currentStage.attentionBoundary(Promise.resolve());
    h.controller.resume();
    h.controller.requestAttention();
    await settle();
    expect(h.controller.isPaused).toBe(true);
    h.controller.resume();
    await waiting;
  });

  it('Attention: an observer may release on text before audio starts', async () => {
    const narration = mock<NarrationPort>();
    narration.attentionCue.mockRejectedValue(new Error('unavailable'));
    const h = harness({}, {}, narration);
    await h.controller.start();
    h.panel.post.mockImplementation((event) => {
      if (event.type === 'say' && event.text === "What's up?") h.controller.resume();
    });
    h.controller.requestAttention();
    await settle();
    expect(narration.attentionCue).not.toHaveBeenCalled();
  });

  it('Attention: unavailable audio does not prevent releasing the floor', async () => {
    const narration = mock<NarrationPort>();
    narration.attentionCue.mockRejectedValue(new Error('unavailable'));
    const h = harness({}, {}, narration);
    await h.controller.start();
    h.controller.requestAttention();
    await settle();
    expect(h.controller.isPaused).toBe(true);
    h.controller.resume();
  });

  it('ShowsCursor: requests cursor navigation without changing pause or turn', async () => {
    const h = await started();
    h.controller.pause();
    const turn = h.controller.turn;
    h.controller.revealCursor();
    expect(h.editor.revealCursor.mock.calls).toHaveLength(1);
    expect(h.controller.isPaused).toBe(true);
    expect(h.controller.turn).toBe(turn);
  });

  it('pauses speech until all pause reasons clear and cancels it on a reply', async () => {
    const narration = mock<NarrationPort>();
    const h = harness({}, {}, narration);
    await h.controller.start();
    expect(stage().narration).toBe(narration);
    h.controller.pause('programmer');
    h.controller.pause('reply');
    h.controller.resume('reply');
    expect(narration.pause).toHaveBeenCalled();
    expect(narration.resume).not.toHaveBeenCalled();
    h.controller.resume('programmer');
    expect(narration.resume).toHaveBeenCalledOnce();
    h.controller.userMessage('Stop.');
    expect(vi.mocked(narration.cancel)).toHaveBeenCalled();
  });

  it('PausedMatchesReasons, NoTimerWhilePaused, ResumeContinues: holds playback until the last pause reason is gone', async () => {
    const h = await started();
    h.controller.pause('programmer');
    h.controller.pause('reply');
    h.controller.pause('reply');
    expect(timeline().pause).toHaveBeenCalledTimes(3);
    expect(h.traced.filter((line) => line.startsWith('pause'))).toEqual(['pause programmer', 'pause reply']);
    h.controller.resume('reply');
    expect(timeline().resume).not.toHaveBeenCalled();
    expect(h.controller.isPaused).toBe(true);
    h.controller.resume('calibrate');
    h.controller.resume('programmer');
    expect(timeline().resume).toHaveBeenCalledOnce();
    expect(h.traced).toEqual(expect.arrayContaining(['resume reply', 'resume programmer']));
    expect(h.traced).not.toContain('resume calibrate');
    h.controller.resume();
    expect(timeline().resume).toHaveBeenCalledOnce();
  });

  it('says the batches are paused, and why, in a report', async () => {
    const h = await started();
    h.controller.pause('reply');
    h.controller.userInterrupt();
    expect((await report(h.controller.listen())).paused).toEqual(['reply']);
    expect(h.traced.at(-1)).toMatch(/^report to listen: batches \[\], events \[interrupt\], paused \(reply\), \d+ chars$/);
  });

  it('NoStaleReveal, ReplyKeepsView: a resume after a look-away reveals the cursor, not the point, and a reply reveals nothing', async () => {
    const h = await started();
    scene().point = { file: A, start: 0, end: 1 };
    scene().focus = 'point';
    h.controller.pause('away');
    h.controller.resume();
    expect(scene().focus).toBe('cursor');
    expect(h.editor.reveal.mock.calls).toHaveLength(1);
    h.controller.pause('reply');
    h.controller.resume('reply', { reveal: false });
    expect(h.editor.reveal.mock.calls).toHaveLength(1);
    scene().point = undefined;
    h.controller.pause();
    h.controller.resume();
    expect(h.editor.reveal.mock.calls).toHaveLength(1);
    scene().cursor = { file: A, offset: 0 };
    scene().turn = 'programmer';
    h.controller.pause();
    h.controller.resume();
    expect(h.editor.reveal.mock.calls).toHaveLength(1);
    scene().turn = 'agent';
    scene().focus = 'cursor';
    h.controller.pause('away');
    h.controller.resume();
    expect(h.editor.reveal.mock.calls).toHaveLength(2);
  });

  it('pauses and resumes with no session', () => {
    const h = harness();
    h.controller.pause();
    h.controller.resume();
    expect(h.controller.isPaused).toBe(false);
  });
});

describe('commands to confirm', () => {
  it('reports approval settings with no session and after the session ends', async () => {
    const idle = harness();
    idle.controller.setConfirmCommands(false);
    expect(idle.controller.commandApprovals).toEqual({ all: false, commands: [], confirmationRequired: false });
    const h = await started();
    expect(h.controller.commandApprovals).toEqual({ all: false, commands: [], confirmationRequired: true });
    const command = stage().confirm(1, 'npm test');
    h.controller.decideRun(1, true, 'command');
    await command;
    h.controller.endSession();
    expect(h.controller.commandApprovals).toEqual({ all: false, commands: [], confirmationRequired: true });
  });

  it('Revoke: clears both kinds of session grant and persists the cleared state', async () => {
    const h = await started();
    const command = stage().confirm(1, 'npm test');
    h.controller.decideRun(1, true, 'command');
    await command;
    const all = stage().confirm(2, 'echo all');
    h.controller.decideRun(2, true, 'all');
    await all;
    expect(h.controller.commandApprovals).toEqual({ all: true, commands: ['npm test'], confirmationRequired: true });
    const changed = vi.fn<() => void>();
    h.controller.onChange = changed;
    h.controller.revokeCommandApprovals();
    expect(changed).toHaveBeenCalledOnce();
    expect(h.controller.commandApprovals).toEqual({ all: false, commands: [], confirmationRequired: true });
    expect(h.controller.saved?.scene.allowedCommands).toEqual([]);
    expect(h.controller.saved?.scene.allowAllCommands).toBeUndefined();
  });

  it('decides a run: yes once, yes for the session, no, an answer to another run, and nothing with no session', async () => {
    const h = await started();
    const once = stage().confirm(1, 'ls');
    h.controller.decideRun(2, true);
    expect(await pending(once)).toBe(true);
    h.controller.decideRun(1, true);
    expect(await once).toBe(true);
    expect(scene().allowedCommands.size).toBe(0);
    const remembered = stage().confirm(2, 'npm test');
    h.controller.decideRun(2, true, 'command');
    expect(await remembered).toBe(true);
    expect(scene().allowedCommands).toEqual(new Set(['npm test']));
    const declined = stage().confirm(3, 'rm -rf .');
    h.controller.decideRun(3, false, 'command');
    expect(await declined).toBe(false);
    expect(scene().allowedCommands.has('rm -rf .')).toBe(false);
    harness().controller.decideRun(1, true);
  });

  it('Revoke: leaves a pending confirmation unresolved until an explicit decision', async () => {
    const h = await started();
    const waiting = stage().confirm(1, 'npm test');
    h.controller.revokeCommandApprovals();
    expect(await pending(waiting)).toBe(true);
    h.controller.decideRun(1, false);
    expect(await waiting).toBe(false);
    expect(h.controller.commandApprovals).toEqual({ all: false, commands: [], confirmationRequired: true });
    harness().controller.revokeCommandApprovals();
  });

  it('CurrentAllGrant: grants all commands only on a current accepted decision and clears it for a fresh session', async () => {
    const h = await started();
    const first = stage().confirm(1, 'echo one');
    h.controller.decideRun(2, true, 'all');
    expect(await pending(first)).toBe(true);
    expect(scene().allowAllCommands).not.toBe(true);
    h.controller.decideRun(1, false, 'all');
    expect(await first).toBe(false);
    expect(scene().allowAllCommands).not.toBe(true);

    const next = stage().confirm(3, 'echo two');
    h.controller.decideRun(3, true, 'all');
    expect(await next).toBe(true);
    expect(scene().allowAllCommands).toBe(true);
    expect(scene().allowedCommands).toEqual(new Set());
    expect(h.controller.saved?.scene.allowAllCommands).toBe(true);

    h.controller.disconnect();
    await h.controller.start('Resumed.');
    expect(scene().allowAllCommands).toBe(true);
    const saved = h.controller.saved;
    expect(saved).toBeDefined();
    const restored = harness();
    if (saved === undefined) throw new Error('Missing saved session');
    restored.controller.revive(saved);
    expect(scene().allowAllCommands).toBe(true);
    await restored.controller.start('Resumed.');
    expect(scene().allowAllCommands).toBe(true);
    restored.controller.endSession();
    await restored.controller.start('Fresh.');
    expect(scene().allowAllCommands).not.toBe(true);
  });

  it('CurrentAllGrant: an older saved session without the grant cannot allow every command', () => {
    const h = harness();
    h.controller.revive({ scene: { turn: 'agent', allowedCommands: [] }, finished: [], events: [] });
    expect(scene().allowAllCommands).not.toBe(true);
  });

  it('CurrentAllGrant: ignores a non-boolean saved grant', () => {
    const h = harness();
    const saved: unknown = JSON.parse(
      '{"scene":{"turn":"agent","allowedCommands":[],"allowAllCommands":"true"},"finished":[],"events":[]}',
    );
    if (!isSavedSession(saved)) throw new Error('Expected a saved session');
    h.controller.revive(saved);
    expect(scene().allowAllCommands).toBe(false);
  });

  it('CurrentAllGrant: a late decision from a replaced suspended session cannot grant the new session', async () => {
    const h = await started();
    const old = stage().confirm(1, 'echo old');
    h.controller.disconnect();
    expect(await old).toBe(false);
    await h.controller.start('New directory.', '/other');
    const current = stage().confirm(2, 'echo current');
    h.controller.decideRun(1, true, 'all');
    expect(await pending(current)).toBe(true);
    expect(scene().allowAllCommands).not.toBe(true);
    h.controller.decideRun(2, false);
    expect(await current).toBe(false);
  });

  it('CurrentAllGrant: a duplicate or interrupted decision cannot grant all commands', async () => {
    const h = await started();
    const declined = stage().confirm(1, 'echo no');
    h.controller.decideRun(1, false);
    h.controller.decideRun(1, true, 'all');
    expect(await declined).toBe(false);
    expect(scene().allowAllCommands).not.toBe(true);

    const interrupted = stage().confirm(2, 'echo stop');
    h.controller.userInterrupt();
    h.controller.decideRun(2, true, 'all');
    expect(await interrupted).toBe(false);
    expect(scene().allowAllCommands).not.toBe(true);
  });

  it('CurrentAllGrant: retiring an earlier confirmation keeps a successor confirmation current', async () => {
    const h = await started();
    const first = stage().confirm(1, 'echo one');
    h.controller.decideRun(1, true);
    const second = stage().confirm(2, 'echo two');
    expect(await first).toBe(true);
    h.controller.decideRun(2, true, 'all');
    expect(await pending(second)).toBe(false);
    expect(await second).toBe(true);
    expect(scene().allowAllCommands).toBe(true);
  });

  it('answers no for an interrupt while it waits, and at once when one came before it asked', async () => {
    const h = await started();
    const waiting = stage().confirm(1, 'ls');
    h.controller.userInterrupt();
    expect(await waiting).toBe(false);
    expect(await stage().confirm(2, 'ls')).toBe(false);
  });
});

describe('settings', () => {
  it('takes the speeds, the timing, and whether commands are confirmed, for the stage', async () => {
    const h = await started();
    h.controller.setSpeed(2);
    h.controller.setReadingSpeed(3);
    expect(stage().codePlayback()).toBe('typing');
    h.controller.setCodePlayback('blocks');
    expect(stage().codePlayback()).toBe('blocks');
    h.controller.setConfirmCommands(false);
    h.controller.setTiming({ glideMs: 1 });
    h.controller.setTimeouts({ maxBlockMs: 4, absentMs: 5 });
    expect([stage().speed(), stage().readingSpeed(), stage().config().confirmCommands]).toEqual([2, 3, false]);
    expect([stage().config().maxBlockMs, stage().config().absentMs, stage().config().listenGraceMs]).toEqual([4, 5, CONFIG.listenGraceMs]);
    expect(withOverrides).toHaveBeenCalledWith(defaultConfig.timing, { glideMs: 1 });
    expect(h.controller.glideMs(10)).toBe(42);
    expect(glideDuration).toHaveBeenCalledWith(defaultConfig.timing, 10, 2);
  });

  it('hands a passage to the calibration, refusing it while one is under way', async () => {
    const h = await started();
    const passage = { title: 'Words', text: 'Some words.' };
    const busy = vi.fn(() => false);
    expect(() => h.controller.calibrate(passage, busy)).toThrow('A calibration is already under way in the Pair panel.');
    expect(busy).toHaveBeenCalledWith(passage);
    expect(REPORT_SCHEMA.parse(h.controller.calibrate(passage, () => true))).toEqual({
      batches: [],
      events: [],
      turn: 'agent',
      sessionId: h.controller.saved?.sessionId,
    });
    expect(() => harness().controller.calibrate(passage, () => true)).toThrow('No pairing session is active.');
  });
});

describe('the status in the panel', () => {
  it("shows typing, reading, running, and paused while batches play, and navigator in the programmer's turn", async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    stage().render();
    player().reading = true;
    stage().render();
    player().reading = false;
    player().commandRunning = true;
    stage().render();
    h.controller.pause();
    h.controller.resume();
    player().commandRunning = false;
    finish();
    await settle();
    h.controller.takeTurn();
    expect(statuses(h)).toEqual(['thinking', 'typing', 'read', 'running', 'paused', 'running', 'thinking', 'navigator']);
    expect(h.traced).toContain("status navigator, programmer's turn");
  });

  it('shows the cursor and its selection in the editor, and no cursor once the session closed', async () => {
    const h = await started();
    scene().cursor = { file: A, offset: 2 };
    stage().render();
    scene().selection = { start: 1, end: 2 };
    stage().render();
    expect(h.editor.renderCursor.mock.calls.slice(-2).map(([cursor]) => cursor)).toEqual([
      { file: A, offset: 2 },
      { file: A, offset: 2, selection: { start: 1, end: 2 } },
    ]);
    h.controller.endSession();
    await report(h.controller.listen());
    expect(h.editor.renderCursor.mock.calls.at(-1)?.[0]).toBeUndefined();
  });

  it('NoFlicker, GraceEnds: keeps listening after a listen times out with nothing to report, until the grace runs out', async () => {
    const h = await started();
    void h.controller.listen();
    await settle(CONFIG.maxBlockMs);
    expect(statuses(h).at(-1)).toBe('listening');
    await settle(CONFIG.listenGraceMs);
    expect(statuses(h).at(-1)).toBe('thinking');
  });

  it('NoFalseYourMove, NewsSkipsGraceProp: shows thinking when a listen times out with a batch to report', async () => {
    const h = await started();
    await report(h.controller.step(SAY));
    await settle();
    const listen = h.controller.listen();
    await settle(CONFIG.maxBlockMs);
    await report(listen);
    expect(statuses(h).at(-1)).toBe('thinking');
  });

  it('NoFalseYourMove: ends the grace when the agent reads, and when its step is refused at once (#194)', async () => {
    const h = await started();
    void h.controller.listen();
    await settle(CONFIG.maxBlockMs);
    expect(statuses(h).at(-1)).toBe('listening');
    await h.controller.read('a.ts').catch(() => undefined);
    expect(statuses(h).at(-1)).toBe('thinking');
    h.controller.userInterrupt();
    await report(h.controller.step(SAY));
    void h.controller.listen();
    await settle(CONFIG.maxBlockMs);
    expect(statuses(h).at(-1)).toBe('listening');
    expect((await report(h.controller.step([{ type: `x${CURSOR_MARKER}` }]))).rejected?.error.kind).toBe('unanchored');
    expect(statuses(h).at(-1)).toBe('thinking');
  });

  it('NoYourMoveAfterInterrupt, NoYourMoveInOtherCall: shows thinking when the programmer acts, or the agent calls, during the grace', async () => {
    const h = await started();
    void h.controller.listen();
    await settle(CONFIG.maxBlockMs);
    h.controller.userMessage('Wait.');
    expect(statuses(h).at(-1)).toBe('thinking');
    await report(h.controller.listen());
    void h.controller.listen();
    await settle(CONFIG.maxBlockMs);
    await report(h.controller.step([]));
    expect(statuses(h).at(-1)).toBe('thinking');
  });

  it('AbsentShows, AbsentWithoutCall: says the agent is not listening once no call has been open for absentMs, until it calls', async () => {
    const h = await started();
    await settle(CONFIG.absentMs);
    expect(statuses(h).at(-1)).toBe('absent');
    void h.controller.listen();
    await settle();
    expect(statuses(h).at(-1)).toBe('listening');
    h.controller.userInterrupt();
    await settle();
    await h.controller.read('a.ts').catch(() => undefined);
    void h.controller.listen();
    await settle();
    await h.controller.read('a.ts').catch(() => undefined);
    h.controller.endSession();
    await settle(CONFIG.absentMs);
    expect(statuses(h).at(-1)).toBe('listening');
  });

  it('tells the panel and the window about each change, posting a status only when it changes', async () => {
    const h = await started();
    const changed = vi.fn<() => void>();
    h.controller.onChange = changed;
    stage().render();
    stage().render();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(statuses(h)).toEqual(['thinking']);
  });
});

describe('reports', () => {
  it('sorts the batches by id, says which batch the step submitted, and anchors after one that stopped short', async () => {
    const h = await started();
    h.controller.restore({
      sessionId: h.controller.saved?.sessionId,
      batches: [{ id: 5, status: 'completed' }],
      events: [],
      turn: 'agent',
    });
    h.controller.restore({
      sessionId: h.controller.saved?.sessionId,
      batches: [{ id: 2, status: 'discarded' }],
      events: [],
      turn: 'agent',
    });
    const listened = await report(h.controller.listen());
    expect(listened.batches.map((b) => b.id)).toEqual([2, 5]);
    expect((await report(h.controller.step([{ type: `x${CURSOR_MARKER}` }]))).rejected?.error.kind).toBe('unanchored');
  });

  it('passes each edit to boundedDiff by the name the agent knows', async () => {
    const h = harness();
    await h.controller.start(undefined, '/work');
    h.controller.userEdit('/work/src/a.ts', 'a', 'b', []);
    await report(h.controller.listen());
    expect(numberedDiff).toHaveBeenCalledWith('src/a.ts', 'a', 'b');
  });
});

describe('finish reading', () => {
  it('IneligibleKeepsReading: finishes only the current reading in an active unpaused agent turn', async () => {
    const idle = harness();
    idle.controller.finishReading(1);
    const h = await started();
    const current = player();
    const clock = timeline();
    current.isCurrentReading.mockImplementation((id) => id === 42);
    h.controller.finishReading(42);
    expect(clock.finish).toHaveBeenCalledOnce();
    h.controller.pause();
    h.controller.finishReading(42);
    h.controller.resume();
    h.controller.takeTurn();
    h.controller.finishReading(42);
    h.controller.handBack();
    h.controller.disconnect();
    h.controller.finishReading(42);
    h.controller.endSession();
    h.controller.finishReading(42);
    expect(clock.finish).toHaveBeenCalledOnce();
  });
});

it('releases an existing reading hold even after a separate pause, but rejects new holds', async () => {
  const idle = harness();
  idle.controller.holdReading(42, true);
  idle.controller.releaseReadingHold();
  const h = await started();
  const current = player();
  const clock = timeline();
  current.isCurrentReading.mockReturnValue(true);
  current.hasCurrentReading.mockReturnValue(true);
  h.controller.holdReading(42, true);
  h.controller.pause();
  h.controller.holdReading(42, true);
  h.controller.holdReading(42, false);
  h.controller.releaseReadingHold();
  expect(clock.hold).toHaveBeenCalledOnce();
  expect(clock.release).toHaveBeenCalledTimes(2);
  expect(h.controller.isPaused).toBe(true);
});

it('ScopedHold: controls only the current reading and releases while globally paused', async () => {
  const h = await started();
  const current = player();
  const clock = timeline();
  current.isCurrentReading.mockImplementation((id) => id === 42);
  current.hasCurrentReading.mockReturnValue(true);
  h.controller.finishReading(41);
  h.controller.holdReading(41, true);
  expect(clock.finish).not.toHaveBeenCalled();
  expect(clock.hold).not.toHaveBeenCalled();
  h.controller.finishReading(42);
  h.controller.holdReading(42, true);
  expect(clock.finish).toHaveBeenCalledOnce();
  expect(clock.hold).toHaveBeenCalledOnce();
  h.controller.pause();
  h.controller.holdReading(42, true);
  h.controller.holdReading(42, false);
  h.controller.releaseReadingHold();
  expect(clock.hold).toHaveBeenCalledOnce();
  expect(clock.release).toHaveBeenCalledTimes(2);
  expect(h.controller.isPaused).toBe(true);
});

it.each(['programmer', 'suspended', 'ended'] as const)(
  'releases a matching reading in the %s state while rejecting new holds',
  async (state) => {
    const h = await started();
    const current = player();
    const clock = timeline();
    current.isCurrentReading.mockImplementation((id) => id === 42);
    if (state === 'programmer') h.controller.takeTurn();
    if (state === 'suspended') h.controller.disconnect();
    if (state === 'ended') h.controller.endSession();
    h.controller.holdReading(42, true);
    h.controller.holdReading(41, false);
    h.controller.holdReading(42, false);
    expect(clock.hold).not.toHaveBeenCalled();
    expect(clock.release).toHaveBeenCalledOnce();
  },
);

describe('NavigatorCommentary projection', () => {
  it('CurrentAtDelivery: projects after an asynchronous cursor lookup on resume', async () => {
    const h = await started();
    h.controller.disconnect();
    scene().cursor = { file: A, offset: 1 };
    let release = vi.fn<(value: unknown) => void>();
    player().codeAt.mockReturnValue(
      new Promise((resolve) => {
        release = vi.fn(resolve);
      }),
    );
    const resumed = h.controller.start();
    await settle(0);
    h.controller.setNavigatorCommentary('coach');
    release({
      code: { file: A, lines: [{ number: 1, text: 'x' }] },
      sighting: { file: A, text: 'x', lines: [1] },
      cursorLine: { number: 1, text: 'x' },
    });
    expect((await report(resumed)).navigatorCommentary).toBe('coach');
  });

  it('CurrentAtDelivery, RestoreKeepsMode: projects the current mode on start, pending listen and replay', async () => {
    const h = harness();
    expect((await report(h.controller.start())).navigatorCommentary).toBe('helpful');
    h.controller.takeTurn();
    await report(h.controller.listen());
    const listen = h.controller.listen();
    await settle(0);
    h.controller.setNavigatorCommentary('quiet');
    const first = await report(listen);
    expect(first.navigatorCommentary).toBe('quiet');
    h.controller.setNavigatorCommentary('coach');
    h.controller.restore(first);
    const replay = h.controller.listen();
    await settle(CONFIG.maxBlockMs);
    expect((await report(replay)).navigatorCommentary).toBe('coach');
  });
});

it('NoEmptyWake: undo before a report does not wake navigator listen', async () => {
  const h = await started();
  h.controller.takeTurn();
  await report(h.controller.listen());
  const listening = h.controller.listen();
  h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }]);
  h.controller.userEdit(A, 'ab', 'a', [{ offset: 1, deleteLength: 1, text: '' }]);
  await settle(CONFIG.navigatorIdleMs);
  expect(await pending(listening)).toBe(true);
  h.controller.userMessage('done');
  expect((await report(listening)).events).not.toContainEqual(expect.objectContaining({ kind: 'edit' }));
});

it('PlainHandback: keeps queued navigator speech', async () => {
  const h = await started();
  h.controller.takeTurn();
  await report(h.controller.listen());
  const finish = holdPlay();
  await report(h.controller.step(SAY));
  const queued = h.controller.step(SAY);
  await settle();
  h.controller.handBack();
  finish();
  expect((await report(queued)).batches).not.toContainEqual(expect.objectContaining({ status: 'discarded' }));
});

it('NoEmptyWake: a later undone burst stays quiet after an observed pause', async () => {
  const h = await started();
  h.controller.takeTurn();
  await report(h.controller.listen());
  h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }]);
  await settle(CONFIG.navigatorIdleMs);
  expect((await report(h.controller.listen())).navigator?.wakeReason).toBe('typing_pause');
  const listening = h.controller.listen();
  h.controller.userEdit(A, 'ab', 'abc', [{ offset: 2, deleteLength: 0, text: 'c' }]);
  h.controller.userEdit(A, 'abc', 'ab', [{ offset: 2, deleteLength: 1, text: '' }]);
  await settle(CONFIG.navigatorIdleMs);
  expect(await pending(listening)).toBe(true);
  h.controller.userMessage('done');
  await report(listening);
});

it('ObservedBurst: a timeout followed by undo still reports the reversal at a pause', async () => {
  const h = await started();
  h.controller.takeTurn();
  await report(h.controller.listen());
  h.controller.setTimeouts({ navigatorIdleMs: 20, maxBlockMs: 10 });
  const listening = h.controller.listen();
  h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }]);
  await settle(10);
  expect((await report(listening)).events).toContainEqual(expect.objectContaining({ kind: 'edit' }));
  h.controller.userEdit(A, 'ab', 'a', [{ offset: 1, deleteLength: 1, text: '' }]);
  await settle(20);
  const pause = await report(h.controller.listen());
  expect(pause.navigator?.wakeReason).toBe('typing_pause');
  expect(pause.events).toContainEqual(expect.objectContaining({ kind: 'edit' }));
});

it('PlainHandback: queued navigator rehearsal follows edits and uses the current driver turn', async () => {
  const h = await started();
  h.controller.takeTurn();
  await report(h.controller.listen());
  const finish = holdPlay();
  await report(h.controller.step(SAY));
  const changes = [{ offset: 1, deleteLength: 0, text: 'b' }];
  h.controller.userEdit(A, 'a', 'ab', changes);
  expect(followChange).toHaveBeenCalledWith(expect.anything(), A, 'ab', changes);
  h.controller.handBack();
  const next = h.controller.step(SAY);
  await settle();
  expect(vi.mocked(rehearse).mock.calls.at(-1)?.[2].scene.turn).toBe('agent');
  finish();
  await report(next);
});

it('VisibleLinesOnly: restored diff cannot authorize current shifted line IDs', async () => {
  const h = await started();
  h.controller.takeTurn();
  await report(h.controller.listen());
  vi.mocked(numberedDiff).mockReturnValueOnce({ diff: '@@ -1 +1 @@\n+2: shown', lines: [2] });
  sessionLines().of.mockReturnValueOnce([10, 20]).mockReturnValueOnce([10, 20]);
  h.controller.userEdit(A, 'a', 'a\nb', [{ offset: 1, deleteLength: 0, text: '\nb' }]);
  await settle(CONFIG.navigatorIdleMs);
  const first = await report(h.controller.listen());
  h.controller.restore(first);
  await report(h.controller.listen());
  await report(h.controller.step(SAY));
  const knows = vi.mocked(rehearse).mock.calls.at(-1)?.[4];
  expect(knows?.(A, 2, 20)).toBe(true);
  expect(knows?.(A, 2, 30)).toBe(false);
  expect(knows?.(A, 1, 10)).toBe(false);
});

it('VisibleLinesOnly: stale event text does not replace the live line tracker', async () => {
  const h = await started();
  h.controller.takeTurn();
  await report(h.controller.listen());
  vi.mocked(numberedDiff).mockReturnValueOnce({ diff: '+1: old', lines: [1] });
  h.controller.userEdit(A, 'a', 'old', [{ offset: 0, deleteLength: 1, text: 'old' }]);
  sessionLines().matches.mockReturnValueOnce(false);
  sessionLines().of.mockClear();
  await settle(CONFIG.navigatorIdleMs);
  await report(h.controller.listen());
  expect(sessionLines().matches).toHaveBeenCalledWith(A, 'old');
  expect(sessionLines().of).not.toHaveBeenCalled();
});

it('does not follow a programmer edit into an interrupted stale rehearsal', async () => {
  const h = await started();
  const finish = holdPlay();
  await report(h.controller.step(SAY));
  h.controller.takeTurn();
  const changes = [{ offset: 1, deleteLength: 0, text: 'b' }];
  h.controller.userEdit(A, 'a', 'ab', changes);
  expect(followChange).not.toHaveBeenCalled();
  finish();
  await settle();
});

it('reports a truncated diff without granting sightings for omitted lines', async () => {
  const h = await started();
  h.controller.takeTurn();
  await report(h.controller.listen());
  vi.mocked(numberedDiff).mockReturnValueOnce({ diff: '@@ -1,1 +1,201 @@', omitted: 201, lines: [] });
  h.controller.userEdit(A, 'a', 'b', [{ offset: 0, deleteLength: 1, text: 'b' }]);
  await settle(CONFIG.navigatorIdleMs);
  const observed = await report(h.controller.listen());
  expect(observed.events).toContainEqual({
    kind: 'edit',
    file: 'a.ts',
    by: 'programmer',
    diff: '@@ -1,1 +1,201 @@',
    omitted: 201,
  });
  await report(h.controller.step(SAY));
  const knows = vi.mocked(rehearse).mock.calls.at(-1)?.[4];
  expect(knows?.(A, 1, 1)).toBe(false);
});

describe('live navigator commentary notice', () => {
  it('applies inactive and suspended changes on start without a queued notice', async () => {
    const h = harness();
    h.controller.setNavigatorCommentary('quiet');
    expect((await report(h.controller.start())).navigatorCommentary).toBe('quiet');
    h.controller.disconnect();
    h.controller.setNavigatorCommentary('coach');
    expect((await report(h.controller.start())).navigatorCommentary).toBe('coach');
    const listening = h.controller.listen();
    expect(await pending(listening)).toBe(true);
    h.controller.userMessage('continue');
    await report(listening);
  });

  it('wakes ahead of interrupted batch retirement without releasing it', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    h.controller.takeTurn();
    const listening = h.controller.listen();
    expect(await pending(listening)).toBe(true);
    h.controller.setNavigatorCommentary('quiet');
    expect((await report(listening)).commentaryChanged).toBeDefined();
    expect(player().play).toHaveBeenCalledTimes(1);
    finish();
    await settle();
  });

  it('updates status when a settings-only listen returns', async () => {
    const h = await started();
    const listening = h.controller.listen();
    await settle(0);
    expect(statuses(h).at(-1)).toBe('listening');
    h.controller.setNavigatorCommentary('quiet');
    await report(listening);
    expect(statuses(h).at(-1)).toBe('thinking');
    expect(h.traced.at(-1)).toMatch(/^report to listen:/);
  });

  it('reports a manual pause without releasing it on a settings notice', async () => {
    const h = await started();
    h.controller.pause('programmer');
    const listening = h.controller.listen();
    await settle(0);
    h.controller.setNavigatorCommentary('quiet');
    const notice = await report(listening);
    expect(notice.paused).toEqual(['programmer']);
    expect(h.controller.isPaused).toBe(true);
  });

  it('reports an active attention grant in a settings notice', async () => {
    const h = await started();
    h.controller.requestAttention();
    await settle();
    h.controller.setNavigatorCommentary('quiet');
    expect((await report(h.controller.listen())).paused).toEqual(['attention']);
  });

  it('wakes a pending listen without interrupting a playing batch', async () => {
    const h = await started();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    const listening = h.controller.listen();
    expect(await pending(listening)).toBe(true);
    h.controller.setNavigatorCommentary('quiet');
    const notice = await report(listening);
    expect(notice.commentaryChanged).toBeDefined();
    expect(notice.navigatorCommentary).toBe('quiet');
    expect(notice.batches).toEqual([]);
    expect(timeline().interrupt).not.toHaveBeenCalled();
    finish();
    await settle();
  });

  it('delivers changes made while computing and restores only the current notice', async () => {
    const h = await started();
    h.controller.setNavigatorCommentary('quiet');
    const old = await report(h.controller.listen());
    expect(old.commentaryChanged).toBeDefined();
    h.controller.setNavigatorCommentary('coach');
    const latest = await report(h.controller.listen());
    expect(latest.navigatorCommentary).toBe('coach');
    expect(latest.commentaryChanged).toBeDefined();
    h.controller.restore(old);
    const noOldNotice = h.controller.listen();
    expect(await pending(noOldNotice)).toBe(true);
    h.controller.userMessage('continue');
    await report(noOldNotice);
    h.controller.restore(latest);
    expect((await report(h.controller.listen())).commentaryChanged).toBeDefined();
  });

  it('coalesces changes before commit and allows a follow-up after commitment', async () => {
    const h = await started();
    h.controller.setNavigatorCommentary('quiet');
    h.controller.setNavigatorCommentary('coach');
    const first = await report(h.controller.listen());
    expect(first.navigatorCommentary).toBe('coach');
    const listening = h.controller.listen();
    await settle(0);
    h.controller.setNavigatorCommentary('quiet');
    h.controller.setNavigatorCommentary('coach');
    const committed = await report(listening);
    expect(committed.navigatorCommentary).toBe('coach');
    expect((await report(h.controller.listen())).navigatorCommentary).toBe('coach');
    const next = h.controller.listen();
    expect(await pending(next)).toBe(true);
    h.controller.userMessage('continue');
    await report(next);
  });

  it('does not revive a notice in a replacement or resumed session', async () => {
    const h = await started();
    h.controller.setNavigatorCommentary('quiet');
    const old = await report(h.controller.listen());
    h.controller.disconnect();
    await report(h.controller.start());
    h.controller.restore(old);
    const listening = h.controller.listen();
    expect(await pending(listening)).toBe(true);
    h.controller.userMessage('continue');
    await report(listening);
    h.controller.endSession();
    await report(h.controller.listen());
    await report(h.controller.start());
    h.controller.restore(old);
    const next = h.controller.listen();
    expect(await pending(next)).toBe(true);
    h.controller.userMessage('new session');
    await report(next);
  });

  it('does not wake on the same mode and preserves a due typing pause', async () => {
    const h = await started();
    h.controller.takeTurn();
    await report(h.controller.listen());
    const listening = h.controller.listen();
    h.controller.setNavigatorCommentary('helpful');
    expect(await pending(listening)).toBe(true);
    h.controller.userEdit(A, 'a', 'ab', [{ offset: 1, deleteLength: 0, text: 'b' }]);
    h.controller.setNavigatorCommentary('coach');
    expect((await report(listening)).commentaryChanged).toBeDefined();
    await settle(CONFIG.navigatorIdleMs);
    const pause = await report(h.controller.listen());
    expect(pause.navigator?.wakeReason).toBe('typing_pause');
    expect(pause.events).toContainEqual(expect.objectContaining({ kind: 'edit' }));
  });
});

it('reports a command awaiting completion rather than an empty heartbeat', async () => {
  const h = await started();
  player().command = { id: 42, command: 'sleep 2', phase: 'running' };
  const listening = h.controller.listen();
  await settle(CONFIG.maxBlockMs);
  expect((await report(listening)).commands).toEqual([{ id: 42, command: 'sleep 2', phase: 'running' }]);
});

it('delivers background exit evidence once and restores canceled news without staling work', async () => {
  const h = await started();
  stage().commandExited?.({ kind: 'command_exit', id: 42, command: 'sleep 2', output: 'done', exit_code: 0 });
  const first = await report(h.controller.listen());
  expect(first.events).toContainEqual(
    expect.objectContaining({ kind: 'command_exit', id: 42, command: 'sleep 2', output: 'done', exit_code: 0 }),
  );
  h.controller.restore(first);
  expect((await report(h.controller.listen())).events).toEqual(first.events);
  const next = h.controller.listen();
  expect(await pending(next)).toBe(true);
  h.controller.userMessage('continue');
  await report(next);
});

it('retains an observed background exit while suspended and rejects predecessor callbacks', async () => {
  const h = await started();
  const oldStage = stage();
  h.controller.disconnect();
  oldStage.commandExited?.({ kind: 'command_exit', id: 73, command: 'old', output: 'suspended' });
  expect((await report(h.controller.start())).events).toContainEqual(
    expect.objectContaining({ kind: 'command_exit', id: 73, command: 'old', output: 'suspended' }),
  );
  h.controller.endSession();
  await report(h.controller.listen());
  await report(h.controller.start());
  oldStage.commandExited?.({ kind: 'command_exit', id: 74, command: 'old', output: 'stale' });
  const listening = h.controller.listen();
  expect(await pending(listening)).toBe(true);
  h.controller.userMessage('continue');
  expect((await report(listening)).events).not.toContainEqual(expect.objectContaining({ kind: 'command_exit' }));
});

it.each(['listen', 'empty step'] as const)('reports background completion to %s while later work plays', async (kind) => {
  const h = await started();
  const finish = holdPlay();
  await report(h.controller.step(SAY));
  const waiting = kind === 'listen' ? h.controller.listen() : h.controller.step([]);
  expect(await pending(waiting)).toBe(true);
  stage().commandExited?.({ kind: 'command_exit', id: 1, command: 'build', output: 'done', exit_code: 0 });
  expect((await report(waiting)).events).toContainEqual(expect.objectContaining({ kind: 'command_exit', id: 1 }));
  finish();
  await settle();
});

it('restoring completion news does not stale later queued work', async () => {
  const h = await started();
  stage().commandExited?.({ kind: 'command_exit', id: 1, command: 'build', output: 'done', exit_code: 0 });
  const news = await report(h.controller.listen());
  const finish = holdPlay();
  await report(h.controller.step(SAY));
  h.controller.restore(news);
  const queued = h.controller.step(SAY);
  await settle();
  finish();
  const delivered = await report(queued);
  expect(delivered.events).toContainEqual(expect.objectContaining({ kind: 'command_exit', id: 1 }));
  expect(delivered.batches).not.toContainEqual(expect.objectContaining({ status: 'discarded' }));
});

it('reports the current confirmation request on an idle heartbeat', async () => {
  const h = await started();
  const confirmation = stage().confirm(44, 'dangerous command');
  const listening = h.controller.listen();
  await settle(CONFIG.maxBlockMs);
  expect((await report(listening)).commands).toEqual([{ id: 44, command: 'dangerous command', phase: 'confirm' }]);
  h.controller.decideRun(44, false);
  await confirmation;
});

it('reports every pending background command until its own completion', async () => {
  const h = await started();
  player().backgroundCommands = [
    { id: 11, command: 'one', phase: 'running' },
    { id: 12, command: 'two', phase: 'running' },
  ];
  const first = h.controller.listen();
  await settle(CONFIG.maxBlockMs);
  expect((await report(first)).commands?.map((command) => command.id)).toEqual([11, 12]);
  player().backgroundCommands = [{ id: 12, command: 'two', phase: 'running' }];
  stage().commandExited?.({ kind: 'command_exit', id: 11, command: 'one', output: 'done', exit_code: 0 });
  const update = await report(h.controller.listen());
  expect(update.events).toContainEqual(expect.objectContaining({ kind: 'command_exit', id: 11 }));
  expect(update.commands?.map((command) => command.id)).toEqual([12]);
});

it('does not restore a previous session command completion into a replacement session', async () => {
  const h = await started();
  stage().commandExited?.({ kind: 'command_exit', id: 81, command: 'old', output: 'old output', exit_code: 0 });
  // The relay serializes and parses reports; exercise that boundary.
  // oxlint-disable-next-line unicorn/prefer-structured-clone
  const old = REPORT_SCHEMA.parse(JSON.parse(JSON.stringify(await report(h.controller.listen()))));
  h.controller.endSession();
  await report(h.controller.listen());
  await report(h.controller.start());
  h.controller.restore(old);
  const next = h.controller.listen();
  expect(await pending(next)).toBe(true);
  h.controller.userMessage('continue');
  expect((await report(next)).events).not.toContainEqual(expect.objectContaining({ kind: 'command_exit' }));
});

it('retains report origin across saved-session revive and rejects a missing origin', async () => {
  const first = await started();
  stage().commandExited?.({ kind: 'command_exit', id: 85, command: 'build', output: 'done' });
  const observed = await report(first.controller.listen());
  const saved = first.controller.saved;
  if (saved === undefined) throw new Error('missing saved session');
  const second = harness();
  second.controller.revive(saved);
  expect((await report(second.controller.start())).sessionId).toBe(observed.sessionId);
  second.controller.restore({ ...observed, sessionId: undefined });
  const idle = second.controller.listen();
  expect(await pending(idle)).toBe(true);
  second.controller.userMessage('continue');
  await report(idle);
  second.controller.restore(observed);
  expect((await report(second.controller.listen())).events).toContainEqual(expect.objectContaining({ kind: 'command_exit', id: 85 }));
});

describe('worker edit authority', () => {
  it('defaults off and rejects an idle main edit while a worker grant is live', async () => {
    const disabled = harness();
    await disabled.controller.start();
    expect(() => disabled.controller.grantWorker()).toThrow();
    const enabled = harness();
    const controller = new Controller(enabled.editor, enabled.panel, CONFIG, undefined, { workerEnabled: () => true });
    await controller.start();
    const capability = controller.grantWorker();
    expect(capability).toBeTruthy();
    await expect(controller.step([{ move: { file: 'a.ts', line: 1 } }])).rejects.toThrow();
    controller.revokeWorker();
    await expect(controller.workerRead(capability, 'a.ts')).rejects.toThrow();
  });
});

describe('worker playback', () => {
  it('returns its batch without consuming main events and waits for retirement after revoke', async () => {
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    await controller.start();
    const capability = controller.grantWorker();
    let finish: ((value: { result: BatchResult; sightings: Sighting[]; editedFiles: string[] }) => void) | undefined;
    player().play.mockImplementationOnce(
      (id) =>
        new Promise((resolve) => {
          finish = () => {
            resolve({ result: { id, status: 'interrupted' }, sightings: [], editedFiles: [] });
          };
        }),
    );
    const workerCall = controller.workerStep(capability, [{ move: { file: 'a.ts', line: 1 } }]);
    await Promise.resolve();
    await Promise.resolve();
    controller.revokeWorker();
    expect(() => controller.grantWorker()).toThrow();
    await expect(controller.step([{ move: { file: 'a.ts', line: 1 } }])).rejects.toThrow();
    expect(finish).toBeDefined();
    finish?.({ result: { id: 1, status: 'interrupted' }, sightings: [], editedFiles: [] });
    expect((await workerCall).status).toBe('interrupted');
    const listening = controller.listen();
    await vi.advanceTimersByTimeAsync(CONFIG.maxBlockMs);
    const workerReport = await listening;
    expect(workerReport.batches).toEqual([]);
  });

  it('drops a worker submission revoked during rehearsal', async () => {
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    await controller.start();
    const capability = controller.grantWorker();
    let finish: (() => void) | undefined;
    const lines = fakes.fakeLines();
    vi.mocked(rehearse).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => {
            resolve({
              result: { id: 0, status: 'completed' },
              sightings: [],
              after: { scene: scene(), texts: new Map(), lines: asLines(lines), edits: new Set() },
            });
          };
        }),
    );
    const workerCall = controller.workerStep(capability, [{ move: { file: 'a.ts', line: 1 } }]);
    controller.revokeWorker();
    finish?.();
    await expect(workerCall).rejects.toThrow();
    expect(player().play).not.toHaveBeenCalled();
  });
});

describe('worker completion and narration', () => {
  it('wakes a pending listen and leaves main able to continue', async () => {
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    await controller.start();
    const capability = controller.grantWorker();
    const listening = controller.listen();
    await Promise.resolve();
    controller.workerDone(capability, 'finished');
    const workerReport = await listening;
    expect(workerReport.events).toContainEqual({ kind: 'worker_complete', text: 'finished' });
    await expect(controller.workerRead(capability, 'a.ts')).rejects.toThrow();
  });

  it('serializes main speech independently of worker edits', async () => {
    const narration = mock<NarrationPort>();
    let finish: (() => void) | undefined;
    narration.speak.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    narration.speak.mockResolvedValueOnce();
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, narration, { workerEnabled: () => true });
    await controller.start();
    controller.grantWorker();
    const first = controller.workerSay('first');
    const second = controller.workerSay('second');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(narration.speak).toHaveBeenCalledTimes(1);
    finish?.();
    await Promise.all([first, second]);
    expect(narration.speak.mock.calls.map(([text]) => text)).toEqual(['first', 'second']);
  });
});

describe('worker speech authority', () => {
  it('rejects disabled speech and drops queued speech after revocation', async () => {
    const narration = mock<NarrationPort>();
    let finish: (() => void) | undefined;
    narration.speak.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, narration, { workerEnabled: () => true });
    await controller.start();
    expect(() => controller.workerSay('ungranted')).toThrow();
    controller.grantWorker();
    const first = controller.workerSay('first');
    const second = controller.workerSay('late');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    controller.revokeWorker();
    finish?.();
    await Promise.all([first, second]);
    expect(vi.mocked(narration.cancel)).toHaveBeenCalled();
    expect(narration.speak).toHaveBeenCalledTimes(1);
    expect(h.panel.post.mock.calls).not.toContainEqual([{ type: 'say', text: 'late' }]);
  });
});

describe('worker termination notification', () => {
  it('wakes a pending listen once on revocation', async () => {
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    await controller.start();
    controller.grantWorker();
    const listening = controller.listen();
    await Promise.resolve();
    controller.revokeWorker();
    controller.revokeWorker();
    const workerReport = await listening;
    expect(workerReport.events).toEqual([{ kind: 'worker_complete', text: 'Worker editing stopped.' }]);
  });
});

describe('worker admission and failure', () => {
  it('reads files and rejects unsupported, unanchored and cancelled submissions', async () => {
    const h = harness({}, { 'a.ts': 'hello\n' });
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    await controller.start();
    const capability = controller.grantWorker();
    expect((await controller.workerRead(capability, 'a.ts')).lines).toEqual([{ number: 1, text: 'hello' }]);
    await expect(controller.workerStep(capability, [])).rejects.toThrow();
    await expect(controller.workerStep(capability, [{ say: 'hello' }])).rejects.toThrow();
    await expect(controller.workerStep(capability, [{ type: 'hello' }])).rejects.toThrow();
    const abort = new AbortController();
    abort.abort();
    await expect(controller.workerStep(capability, [{ move: { file: 'a.ts', line: 1 } }], abort.signal)).rejects.toThrow();
  });

  it('rejects rehearsal failures and reports playback exceptions to the main agent', async () => {
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    await controller.start();
    const capability = controller.grantWorker();
    rehearsed({}, {}, [], { index: 1, action: { move: { file: 'a.ts', line: 1 } }, error: { kind: 'invalid_action', message: 'bad' } });
    await expect(controller.workerStep(capability, [{ move: { file: 'a.ts', line: 1 } }])).rejects.toThrow('bad');
    player().play.mockRejectedValueOnce(new Error('play failed'));
    await expect(controller.workerStep(capability, [{ move: { file: 'a.ts', line: 1 } }])).rejects.toThrow('play failed');
    const workerReport = await controller.listen();
    expect(workerReport.events).toContainEqual({ kind: 'worker_complete', text: 'Worker editing stopped.' });
  });

  it('revokes on cancellation during rehearsal and rejects a concurrent batch', async () => {
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    await controller.start();
    const capability = controller.grantWorker();
    let finish: (() => void) | undefined;
    const lines = fakes.fakeLines();
    vi.mocked(rehearse).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => {
            resolve({
              result: { id: 0, status: 'completed' },
              sightings: [],
              after: { scene: scene(), texts: new Map(), lines: asLines(lines), edits: new Set() },
            });
          };
        }),
    );
    const abort = new AbortController();
    const workerCall = controller.workerStep(capability, [{ move: { file: 'a.ts', line: 1 } }], abort.signal);
    await expect(controller.workerStep(capability, [{ move: { file: 'a.ts', line: 1 } }])).rejects.toThrow();
    expect(() => {
      controller.workerDone(capability, 'early');
    }).toThrow();
    abort.abort();
    finish?.();
    await expect(workerCall).rejects.toThrow();
  });
});

describe('worker rehearsal races', () => {
  it('rejects an interruption restored while the worker rehearses', async () => {
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    const startReport = await controller.start();
    const capability = controller.grantWorker();
    let finish: (() => void) | undefined;
    const lines = fakes.fakeLines();
    vi.mocked(rehearse).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => {
            resolve({
              result: { id: 0, status: 'completed' },
              sightings: [],
              after: { scene: scene(), texts: new Map(), lines: asLines(lines), edits: new Set() },
            });
          };
        }),
    );
    const workerCall = controller.workerStep(capability, [{ move: { file: 'a.ts', line: 1 } }]);
    controller.restore({ batches: [{ id: 4, status: 'interrupted' }], events: [], turn: 'agent', sessionId: startReport.sessionId });
    finish?.();
    await expect(workerCall).rejects.toThrow('interrupted');
    expect(player().play).not.toHaveBeenCalled();
  });

  it('requires a fresh anchor after an interruption, but permits an action without a cursor', async () => {
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    const startReport = await controller.start();
    controller.restore({ batches: [{ id: 4, status: 'interrupted' }], events: [], turn: 'agent', sessionId: startReport.sessionId });
    await controller.listen();
    const capability = controller.grantWorker();
    await expect(controller.workerStep(capability, [{ move: { line: 1 } }])).rejects.toThrow('anchored');
    const result = await controller.workerStep(capability, [{ point: { file: 'a.ts', line: 1, text: 'x' } }]);
    expect(result.status).toBe('completed');
  });
});

describe('worker activity', () => {
  it('posts a bounded task, progress, batch and completion without exposing authority', async () => {
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    await controller.start();
    expect(controller.activeWorkerId()).toBeUndefined();
    const capability = controller.grantWorker('inspect the test');
    expect(controller.activeWorkerId()).toBe(1);
    controller.workerProgress(capability, 'checking');
    await controller.workerStep(capability, [{ run: 'npm test' }]);
    controller.workerDone(capability, 'done');
    expect(controller.activeWorkerId()).toBeUndefined();
    const activity = h.panel.post.mock.calls.flatMap(([event]) => (event.type === 'workerActivity' ? [event] : []));
    expect(activity.map((event) => event.phase)).toEqual(['started', 'progress', 'editing', 'batchDone', 'completed']);
    expect(activity.map((event) => event.id)).toEqual([1, 1, 1, 1, 1]);
    expect(JSON.stringify(activity)).not.toContain(capability);
    expect(activity[0]?.text).toBe('inspect the test');
    expect(activity.at(-1)?.text).toBe('done');
  });

  it('posts stopped only once on revocation', async () => {
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    await controller.start();
    controller.grantWorker();
    controller.revokeWorker();
    controller.revokeWorker();
    const activity = h.panel.post.mock.calls.flatMap(([event]) => (event.type === 'workerActivity' ? [event] : []));
    expect(activity.map((event) => event.phase)).toEqual(['started', 'stopped']);
  });
});

describe('worker activity bounds', () => {
  it('bounds and redacts worker progress and rejects a stale reporter', async () => {
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    await controller.start();
    const capability = controller.grantWorker();
    controller.workerProgress(capability, `${capability}${'x'.repeat(1000)}`);
    const progress = h.panel.post.mock.calls.flatMap(([event]) =>
      event.type === 'workerActivity' && event.phase === 'progress' ? [event] : [],
    );
    expect(progress[0]?.text).not.toContain(capability);
    expect(progress[0]?.text.length).toBe(500);
    controller.revokeWorker();
    expect(() => {
      controller.workerProgress(capability, 'late');
    }).toThrow();
  });
});

describe('raw worker output', () => {
  it('preserves text, redacts the grant and rejects stale output without conversation effects', async () => {
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    await controller.start();
    const capability = controller.grantWorker();
    const text = `  first\n${capability}\n${'x'.repeat(1000)}`;
    h.panel.post.mockClear();
    const eventsBefore = structuredClone(controller.saved?.events);
    controller.workerOutput(capability, text);
    expect(controller.saved?.events).toEqual(eventsBefore);
    expect(h.panel.post.mock.calls).toEqual([[{ type: 'workerOutput', id: 1, text: text.replaceAll(capability, '[redacted]') }]]);
    const maximum = 'x'.repeat(16_384);
    controller.workerOutput(capability, maximum);
    expect(h.panel.post.mock.calls.at(-1)).toEqual([{ type: 'workerOutput', id: 1, text: maximum }]);
    controller.revokeWorker();
    expect(() => {
      controller.workerOutput(capability, 'late');
    }).toThrow();
  });
});

it('withholds a trailing capability prefix only on unfinished snapshots', async () => {
  const h = harness();
  const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
  await controller.start();
  const capability = controller.grantWorker();
  const prefix = capability.slice(0, 5);
  expect(() => {
    controller.workerOutput(capability, 'text', `id-${capability}`);
  }).toThrow();
  controller.workerOutput(capability, `hello ${prefix}`, 'm1');
  expect(h.panel.post.mock.calls.at(-1)).toEqual([{ type: 'workerOutput', id: 1, message: 'm1', text: 'hello ' }]);
  controller.workerOutput(capability, prefix, 'm1');
  expect(h.panel.post.mock.calls.at(-1)).toEqual([{ type: 'workerOutput', id: 1, message: 'm1', text: '' }]);
  controller.workerOutput(capability, `hello ${prefix}`, 'm1', true);
  expect(h.panel.post.mock.calls.at(-1)).toEqual([{ type: 'workerOutput', id: 1, message: 'm1', text: `hello ${prefix}` }]);
  controller.workerOutput(capability, prefix);
  expect(h.panel.post.mock.calls.at(-1)).toEqual([{ type: 'workerOutput', id: 1, text: prefix }]);
  controller.workerOutput(capability, `before ${capability} after`, 'm1', true);
  expect(h.panel.post.mock.calls.at(-1)).toEqual([{ type: 'workerOutput', id: 1, message: 'm1', text: 'before [redacted] after' }]);
});

describe('worker output identity across reload', () => {
  it('does not reuse an activity ID after saving and reviving a session', async () => {
    const first = harness();
    const original = new Controller(first.editor, first.panel, CONFIG, undefined, { workerEnabled: () => true });
    await original.start();
    const capability = original.grantWorker();
    original.workerOutput(capability, 'before reload');
    const saved = original.saved;
    expect(saved?.nextWorkerActivityId).toBe(2);
    if (saved === undefined) throw new Error('missing session');
    const next = harness();
    const revived = new Controller(next.editor, next.panel, CONFIG, undefined, { workerEnabled: () => true });
    revived.revive(saved);
    await revived.start();
    const nextCapability = revived.grantWorker();
    revived.workerOutput(nextCapability, 'after reload');
    expect(next.panel.post.mock.calls).toContainEqual([{ type: 'workerOutput', id: 2, text: 'after reload' }]);
  });

  it.each([undefined, 0, -1, 1.5, 'bad', Number.MAX_SAFE_INTEGER + 1])('accepts legacy or invalid counter %s', (nextWorkerActivityId) => {
    const h = harness();
    const saved = { scene: { turn: 'agent', allowedCommands: [] }, finished: [], events: [], nextWorkerActivityId };
    if (!isSavedSession(saved)) throw new Error('missing session');
    h.controller.revive(saved);
    expect(h.controller.saved?.nextWorkerActivityId).toBe(1);
  });
});

describe('worker retirement activity', () => {
  it('does not post a batch completion after the grant has stopped', async () => {
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    await controller.start();
    const capability = controller.grantWorker();
    let finish: (() => void) | undefined;
    player().play.mockImplementationOnce(
      (id) =>
        new Promise((resolve) => {
          finish = () => {
            resolve({ result: { id, status: 'completed' }, sightings: [], editedFiles: [] });
          };
        }),
    );
    const workerCall = controller.workerStep(capability, [{ move: { file: 'a.ts', line: 1 } }]);
    await Promise.resolve();
    await Promise.resolve();
    controller.revokeWorker();
    finish?.();
    await workerCall;
    const activity = h.panel.post.mock.calls.flatMap(([event]) => (event.type === 'workerActivity' ? [event.phase] : []));
    expect(activity).toEqual(['started', 'editing', 'stopped']);
  });
});

describe('worker notices', () => {
  it('wakes a pending listen with a coalesced question without ending the grant', async () => {
    const h = await started();
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    await controller.start();
    const capability = controller.grantWorker();
    controller.workerNotice(capability, 'question', 'first');
    controller.workerNotice(capability, 'blocked', 'latest');
    const result = await controller.listen();
    expect(result.events).toContainEqual(expect.objectContaining({ kind: 'worker_notice', notice: 'blocked', text: 'latest' }));
    expect(result.events.filter((event) => event.kind === 'worker_notice')).toHaveLength(1);
    controller.workerNotice(capability, 'question', 'newer');
    controller.restore(result);
    const restored = await controller.listen();
    expect(restored.events.filter((event) => event.kind === 'worker_notice')).toEqual([
      expect.objectContaining({ kind: 'worker_notice', text: 'newer' }),
    ]);
    const pendingNotice = controller.listen();
    expect(await pending(pendingNotice)).toBe(true);
    controller.workerNotice(capability, 'question', 'Need input');
    expect((await pendingNotice).events).toContainEqual(expect.objectContaining({ kind: 'worker_notice', text: 'Need input' }));
    controller.workerDone(capability, 'done');
  });
});

describe('worker capability redaction', () => {
  it('redacts completion in reports and activity and clears the active ID', async () => {
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    await controller.start();
    expect(controller.activeWorkerId()).toBeUndefined();
    const capability = controller.grantWorker();
    expect(controller.activeWorkerId()).toBe(1);
    controller.workerDone(capability, `finished ${capability}`);
    expect(controller.activeWorkerId()).toBeUndefined();
    const result = await controller.listen();
    expect(JSON.stringify(result)).not.toContain(capability);
    expect(JSON.stringify(h.panel.post.mock.calls)).not.toContain(capability);
    expect(result.events).toContainEqual({ kind: 'worker_complete', text: 'finished [redacted]' });
  });

  it('redacts narration before displaying or speaking it', async () => {
    const narration = mock<NarrationPort>();
    narration.speak.mockResolvedValue();
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, narration, { workerEnabled: () => true });
    await controller.start();
    const capability = controller.grantWorker();
    await controller.workerSay(`spoken ${capability}`);
    expect(narration.speak.mock.calls).toEqual([['spoken [redacted]']]);
    expect(h.panel.post.mock.calls).toContainEqual([{ type: 'say', text: 'spoken [redacted]' }]);
  });
});

describe('worker notice lifecycle', () => {
  it('restores a notice for its current grant and clears pending notices on revoke', async () => {
    const h = harness();
    const controller = new Controller(h.editor, h.panel, CONFIG, undefined, { workerEnabled: () => true });
    await controller.start();
    expect(controller.workerStatus()).toEqual({ active: false, busy: false });
    const capability = controller.grantWorker();
    expect(controller.workerStatus()).toEqual({ active: true, busy: false });
    controller.workerNotice(capability, 'question', 'Need an answer');
    const noticeReport = await controller.listen();
    controller.restore(noticeReport);
    const restored = await controller.listen();
    expect(restored.events).toContainEqual({ kind: 'worker_notice', id: 1, notice: 'question', text: 'Need an answer' });
    controller.workerNotice(capability, 'blocked', 'blocked');
    controller.revokeWorker();
    const revoked = await controller.listen();
    expect(revoked.events.some((event) => event.kind === 'worker_notice')).toBe(false);
  });
});

/** Placeholder for a `resolve` not yet armed with a real `Promise` resolver. */
function notArmed(): never {
  throw new Error('not armed');
}

/** A Facepalm cue, Facepalm's read of one beat, for the tests below. */
function cue(overrides: Partial<FacepalmCue> = {}): FacepalmCue {
  return {
    id: 1,
    feeling: 'agreement',
    feelings: ['agreement', 'disagreement', 'engagement', 'annoyance', 'confused', 'unknown'],
    ...overrides,
  };
}

describe('facepalm beats', () => {
  it('marks a question beat for a say ending in a question mark, and attaches the read to the batch and the panel', async () => {
    const facepalm = mock<FacepalmPort>();
    const read = cue();
    facepalm.markBeat.mockResolvedValueOnce(read);
    const h = harness({}, {}, undefined, facepalm);
    await h.controller.start();
    await report(h.controller.step([{ say: 'Shall I rename this?' }]));
    await settle();
    const result = await report(h.controller.listen());
    expect(facepalm.markBeat).toHaveBeenCalledWith('question', 1500);
    expect(result.batches[0]?.facepalm).toEqual(read);
    expect(posted(h)).toContainEqual({ type: 'facepalmCue', id: read.id, feeling: read.feeling, feelings: read.feelings });
  });

  it('marks a proposal beat for a batch that edits code with no question', async () => {
    const facepalm = mock<FacepalmPort>();
    facepalm.markBeat.mockResolvedValueOnce(cue({ feeling: 'confused' }));
    const h = harness({}, {}, undefined, facepalm);
    await h.controller.start();
    await report(h.controller.step([ANCHORED, { type: 'x' }]));
    expect(facepalm.markBeat).toHaveBeenCalledWith('proposal', 1500);
  });

  it('marks a beat from only the actions a batch actually played, not an interrupted suffix', async () => {
    const facepalm = mock<FacepalmPort>();
    facepalm.markBeat.mockResolvedValueOnce(cue());
    const h = harness({}, {}, undefined, facepalm);
    await h.controller.start();
    player().play.mockResolvedValueOnce({
      result: { id: 1, status: 'interrupted', unplayed: [{ type: 'x' }] },
      sightings: [],
      editedFiles: [],
    });
    await report(h.controller.step([ANCHORED, { say: 'Shall I rename this?' }, { type: 'x' }]));
    await settle();
    await report(h.controller.listen());
    expect(facepalm.markBeat).toHaveBeenCalledWith('question', 1500);
  });

  it('marks no beat, and never calls Facepalm, for a batch that neither asks nor edits', async () => {
    const facepalm = mock<FacepalmPort>();
    const h = harness({}, {}, undefined, facepalm);
    await h.controller.start();
    await report(h.controller.step([ANCHORED]));
    await settle();
    const result = await report(h.controller.listen());
    expect(facepalm.markBeat).not.toHaveBeenCalled();
    expect(result.batches[0]?.facepalm).toBeUndefined();
  });

  it('changes nothing with no FacepalmPort configured', async () => {
    const h = harness();
    await h.controller.start();
    await report(h.controller.step([{ say: 'Shall I rename this?' }]));
    await settle();
    const result = await report(h.controller.listen());
    expect(result.batches[0]?.facepalm).toBeUndefined();
    expect(posted(h).some((event) => event.type === 'facepalmCue')).toBe(false);
  });

  it('attaches nothing when Facepalm is unavailable, unapproved, or gave no read', async () => {
    const facepalm = mock<FacepalmPort>();
    facepalm.markBeat.mockResolvedValueOnce(undefined);
    const h = harness({}, {}, undefined, facepalm);
    await h.controller.start();
    await report(h.controller.step([{ say: 'Shall I rename this?' }]));
    await settle();
    const result = await report(h.controller.listen());
    expect(result.batches[0]?.facepalm).toBeUndefined();
    expect(posted(h).some((event) => event.type === 'facepalmCue')).toBe(false);
  });

  it('discards the read Facepalm sent if the programmer ends the session before the beat answers', async () => {
    const facepalm = mock<FacepalmPort>();
    let resolve: (read: FacepalmCue | undefined) => void = notArmed;
    facepalm.markBeat.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const h = harness({}, {}, undefined, facepalm);
    await h.controller.start();
    const stepPromise = h.controller.step([{ say: 'Shall I rename this?' }]);
    await settle(10);
    h.controller.endSession();
    resolve(cue());
    const result = await report(stepPromise);
    expect(result.batches[0]?.facepalm).toBeUndefined();
    expect(posted(h).some((event) => event.type === 'facepalmCue')).toBe(false);
  });

  it('discards the read Facepalm sent if the session is replaced before the beat answers', async () => {
    const facepalm = mock<FacepalmPort>();
    let resolve: (read: FacepalmCue | undefined) => void = notArmed;
    facepalm.markBeat.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    const h = harness({}, {}, undefined, facepalm);
    await h.controller.start();
    void h.controller.step([{ say: 'Shall I rename this?' }]).catch(() => undefined);
    await settle(10);
    expect(facepalm.markBeat).toHaveBeenCalledTimes(1);
    h.controller.disconnect();
    await h.controller.start(undefined, path.join(ROOT, 'other'));
    resolve(cue());
    await settle(10);
    expect(posted(h).some((event) => event.type === 'facepalmCue')).toBe(false);
  });

  it('tells Facepalm how the programmer felt, through the controller, during a live session', async () => {
    const facepalm = mock<FacepalmPort>();
    facepalm.feel.mockResolvedValueOnce();
    const h = harness({}, {}, undefined, facepalm);
    await h.controller.start();
    await h.controller.feelFacepalm(7, 'engagement');
    expect(facepalm.feel).toHaveBeenCalledWith(7, 'engagement');
  });

  // #140: the panel should already have disabled a card left over from an ended session, but a
  // stale click still must not reconnect Facepalm's camera for a feeling it refuses.
  it('does nothing, and never calls Facepalm, once the session that posted the card has ended', async () => {
    const facepalm = mock<FacepalmPort>();
    const h = harness({}, {}, undefined, facepalm);
    await h.controller.start();
    h.controller.endSession();
    await report(h.controller.listen());
    expect(facepalm.retire).toHaveBeenCalledTimes(1);
    await expect(h.controller.feelFacepalm(7, 'engagement')).resolves.toBeUndefined();
    expect(facepalm.feel).not.toHaveBeenCalled();
  });

  it('does nothing, and never calls Facepalm, with no session ever started', async () => {
    const facepalm = mock<FacepalmPort>();
    const h = harness({}, {}, undefined, facepalm);
    await expect(h.controller.feelFacepalm(7, 'engagement')).resolves.toBeUndefined();
    expect(facepalm.feel).not.toHaveBeenCalled();
  });
});

describe('retiring Facepalm', () => {
  // specs/FacepalmSubscription.tla, `Retire`: ending the session, the agent's own end, or a session
  // replacement all close through the controller's one session-teardown point (#138), so the camera
  // does not stay on past any of them.
  it('retires Facepalm once the programmer ends an active session', async () => {
    const facepalm = mock<FacepalmPort>();
    const h = harness({}, {}, undefined, facepalm);
    await h.controller.start();
    h.controller.endSession();
    expect(facepalm.retire).not.toHaveBeenCalled();
    await report(h.controller.listen());
    expect(facepalm.retire).toHaveBeenCalledTimes(1);
  });

  it('retires Facepalm at once when the programmer ends a suspended session', async () => {
    const facepalm = mock<FacepalmPort>();
    const h = harness({}, {}, undefined, facepalm);
    await h.controller.start('Kept.', ROOT);
    h.controller.disconnect();
    h.controller.endSession();
    expect(facepalm.retire).toHaveBeenCalledTimes(1);
  });

  it('retires Facepalm once the agent ends the session and its batches have played', async () => {
    const facepalm = mock<FacepalmPort>();
    const h = harness({}, {}, undefined, facepalm);
    await h.controller.start();
    const finish = holdPlay();
    await report(h.controller.step(SAY));
    const end = h.controller.end();
    expect(await pending(end)).toBe(true);
    expect(facepalm.retire).not.toHaveBeenCalled();
    finish();
    await report(end);
    expect(facepalm.retire).toHaveBeenCalledTimes(1);
  });

  it('retires Facepalm when a session is replaced by one from another directory', async () => {
    const facepalm = mock<FacepalmPort>();
    const h = harness({}, {}, undefined, facepalm);
    await h.controller.start(undefined, ROOT);
    h.controller.disconnect();
    expect(facepalm.retire).not.toHaveBeenCalled();
    await h.controller.start(undefined, path.join(ROOT, 'other'));
    expect(facepalm.retire).toHaveBeenCalledTimes(1);
  });

  it('does nothing, and never throws, with no FacepalmPort configured', async () => {
    const h = await started();
    expect(() => {
      h.controller.endSession();
    }).not.toThrow();
  });
});

describe('hosted conversation admission', () => {
  it('refuses an external start while a hosted session is suspended after reload', async () => {
    const first = harness();
    const conversation = {
      ref: 'opaque-ref',
      send: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
    };
    first.controller.startHosted(conversation, ROOT, 'codex');
    const saved = first.controller.saved;
    expect(saved?.host).toEqual({ provider: 'codex', ref: 'opaque-ref' });
    const restored = harness();
    ok(saved);
    restored.controller.revive(saved);
    await expect(restored.controller.start()).rejects.toMatchObject({ code: 'session_active' });
  });

  it('routes replies and stop to the hosted conversation and retires before release', async () => {
    const h = harness();
    const { promise: closed, resolve: release } = Promise.withResolvers<void>();
    const conversation = {
      ref: 'opaque-ref',
      send: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      close: vi.fn(() => closed),
    };
    h.controller.startHosted(conversation, ROOT, 'codex');
    h.controller.userMessage('hello');
    expect(conversation.send).toHaveBeenCalledWith('hello');
    await h.controller.stopHosted();
    expect(conversation.stop).toHaveBeenCalledOnce();
    const ending = h.controller.endHosted();
    await expect(h.controller.start()).rejects.toMatchObject({ code: 'session_active' });
    release();
    await ending;
    await expect(h.controller.start()).resolves.toBeDefined();
  });
});

describe('hosted ownership failure cases', () => {
  it('keeps ownership if retirement fails', async () => {
    const h = harness();
    const conversation = {
      ref: 'opaque',
      send: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockRejectedValue(new Error('unconfirmed')),
    };
    h.controller.startHosted(conversation, ROOT, 'codex');
    await expect(h.controller.endHosted()).rejects.toThrow('unconfirmed');
    await expect(h.controller.start()).rejects.toMatchObject({ code: 'session_active' });
    expect(h.controller.saved?.host).toEqual({ provider: 'codex', ref: 'opaque' });
  });

  it('keeps the saved opaque reference while awaiting lazy resume', () => {
    const first = harness();
    first.controller.startHosted({ ref: 'opaque', send: vi.fn(), stop: vi.fn(), close: vi.fn() }, ROOT, 'codex');
    const restored = harness();
    const saved = first.controller.saved;
    ok(saved);
    restored.controller.revive(saved);
    expect(restored.controller.saved?.host).toEqual({ provider: 'codex', ref: 'opaque' });
  });

  it('does not interrupt the provider when playback is interrupted or the turn is taken', () => {
    const h = harness();
    const conversation = { ref: 'opaque', send: vi.fn(), stop: vi.fn(), close: vi.fn() };
    h.controller.startHosted(conversation, ROOT, 'codex');
    h.controller.userInterrupt();
    h.controller.takeTurn();
    expect(conversation.stop).not.toHaveBeenCalled();
    expect(conversation.send).not.toHaveBeenCalled();
  });
});

it('fails closed when a hosted reload has no reference or resumes a different reference', () => {
  const original = harness();
  original.controller.startHosted({ ref: 'same', send: vi.fn(), stop: vi.fn(), close: vi.fn() }, ROOT, 'codex');
  const saved = original.controller.saved;
  ok(saved);
  const restored = harness();
  restored.controller.revive(saved);
  expect(() => {
    restored.controller.resumeHosted({ ref: 'other', send: vi.fn(), stop: vi.fn(), close: vi.fn() }, ROOT, 'codex');
  }).toThrow();
  const missing = harness();
  missing.controller.revive({ ...saved, host: {} });
  expect(() => {
    missing.controller.resumeHosted({ ref: undefined, send: vi.fn(), stop: vi.fn(), close: vi.fn() }, ROOT, 'codex');
  }).toThrow();
});

it('refuses external tool calls throughout a hosted session', async () => {
  const h = harness();
  h.controller.startHosted({ ref: 'opaque', send: vi.fn(), stop: vi.fn(), close: vi.fn() }, ROOT, 'codex');
  await expect(h.controller.step([])).rejects.toMatchObject({ code: 'session_active' });
  await expect(h.controller.listen()).rejects.toMatchObject({ code: 'session_active' });
  await expect(h.controller.end()).rejects.toMatchObject({ code: 'session_active' });
  await expect(h.controller.read('file')).rejects.toMatchObject({ code: 'session_active' });
});

it('ignores a stale external disconnect or report restoration during a hosted session', async () => {
  const h = harness();
  const oldReport = await h.controller.start();
  h.controller.endSession();
  await h.controller.end();
  h.controller.startHosted({ ref: 'hosted', send: vi.fn(), stop: vi.fn(), close: vi.fn() }, ROOT, 'codex');
  const hosted = h.controller.saved;
  h.controller.disconnect();
  h.controller.restore(oldReport);
  expect(h.controller.saved?.sessionId).toBe(hosted?.sessionId);
  expect(h.controller.saved?.host).toEqual({ provider: 'codex', ref: 'hosted' });
  expect(h.panel.post.mock.calls).not.toContainEqual([expect.objectContaining({ type: 'session', suspended: true })]);
});

it('binds a hosted resume to its provider and workspace', () => {
  const first = harness();
  const conversation = { ref: 'opaque', send: vi.fn(), stop: vi.fn(), close: vi.fn() };
  first.controller.startHosted(conversation, ROOT, 'codex');
  const saved = first.controller.saved;
  ok(saved);
  expect(saved.host).toEqual({ provider: 'codex', ref: 'opaque' });
  expect(saved.scene.root).toBe(ROOT);
  const restored = harness();
  restored.controller.revive(saved);
  expect(() => {
    restored.controller.resumeHosted(conversation, '/different', 'codex');
  }).toThrow();
  const wrongProvider = harness();
  wrongProvider.controller.revive({ ...saved, host: { provider: 'other', ref: 'opaque' } });
  expect(() => {
    wrongProvider.controller.resumeHosted(conversation, ROOT, 'codex');
  }).toThrow();
});

it('refuses an external start queued before hosted admission without marking the hosted agent absent', async () => {
  const h = harness();
  const external = h.controller.start();
  h.controller.startHosted({ ref: 'hosted', send: vi.fn(), stop: vi.fn(), close: vi.fn() }, ROOT, 'codex');
  await expect(external).rejects.toMatchObject({ code: 'session_active' });
  await settle(CONFIG.absentMs);
  expect(h.panel.post.mock.calls).not.toContainEqual([expect.objectContaining({ type: 'state', state: 'absent' })]);
});

it('ignores hosted stop on an external session', async () => {
  const h = await started();
  const currentPlayer = player();
  await h.controller.stopHosted();
  expect(h.panel.post.mock.calls).not.toContainEqual([{ type: 'interrupt' }]);
  expect(currentPlayer.play).not.toHaveBeenCalled();
});

it('releases hosted ownership after a previously unconfirmed retirement is later confirmed', async () => {
  const h = harness();
  const close = vi.fn().mockRejectedValueOnce(new Error('unconfirmed')).mockResolvedValueOnce(undefined);
  h.controller.startHosted({ ref: 'opaque', send: vi.fn(), stop: vi.fn(), close }, ROOT, 'codex');
  await expect(h.controller.endHosted()).rejects.toThrow('unconfirmed');
  await expect(h.controller.start()).rejects.toMatchObject({ code: 'session_active' });
  await h.controller.endHosted();
  await expect(h.controller.start()).resolves.toBeDefined();
});

it.each([
  [new HostedProviderError('cli_missing'), 'The agent CLI was not found. Install it on the workspace host and try again.'],
  [new HostedProviderError('unavailable'), 'The agent could not be started. Check its CLI on the workspace host.'],
  [
    new HostedProviderError('unsupported_version'),
    'This agent CLI version is unsupported. Install a supported version on the workspace host.',
  ],
  [new HostedProviderError('resume_unavailable'), 'The saved conversation could not be resumed. End it to start a new conversation.'],
  [
    new HostedProviderError('safety_check_failed'),
    'Agent tool safety checks failed. Review the workspace host configuration before trying again.',
  ],
  [
    new HostedProviderError('sign_in_required'),
    'Agent sign-in is required on the workspace host. Sign in with the agent CLI, then try again.',
  ],
  [
    new HostedDeliveryUnknownError(),
    'The reply may have reached the agent. Its delivery is unknown; it will not be sent again automatically.',
  ],
  [new Error('secret provider details'), 'The hosted reply could not be sent. Its delivery may be unknown.'],
])('shows a fixed hosted failure notice without provider details', async (error, notice) => {
  const h = harness();
  h.controller.startHosted({ ref: 'opaque', send: vi.fn().mockRejectedValue(error), stop: vi.fn(), close: vi.fn() }, ROOT, 'codex');
  h.controller.userMessage('hello');
  await Promise.resolve();
  expect(h.panel.post.mock.calls).toContainEqual([{ type: 'say', text: notice }]);
  expect(JSON.stringify(h.panel.post.mock.calls)).not.toContain('secret provider details');
});

it('retires a hosted process on shutdown while keeping the session and resume reference', async () => {
  const h = harness();
  const conversation = { ref: 'thread', send: vi.fn(), stop: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
  h.controller.startHosted(conversation, ROOT, 'codex');
  const sessionId = h.controller.saved?.sessionId;
  await h.controller.suspendHosted();
  expect(conversation.close).toHaveBeenCalledOnce();
  expect(h.controller.saved).toMatchObject({ sessionId, host: { provider: 'codex', ref: 'thread' } });
  expect(h.controller.isSuspended).toBe(true);
  await expect(h.controller.start()).rejects.toMatchObject({ code: 'session_active' });
});

it('holds a hosted session suspended while process retirement is pending', async () => {
  const h = harness();
  const closing = Promise.withResolvers<void>();
  const conversation = { ref: 'thread', send: vi.fn().mockResolvedValue(undefined), stop: vi.fn(), close: vi.fn(() => closing.promise) };
  h.controller.startHosted(conversation, ROOT, 'codex');
  const suspended = h.controller.suspendHosted();
  h.controller.userMessage('not delivered');
  expect(conversation.send).not.toHaveBeenCalled();
  await expect(h.controller.start()).rejects.toMatchObject({ code: 'session_active' });
  closing.resolve();
  await suspended;
  h.controller.resumeHosted({ ref: 'thread', send: vi.fn(), stop: vi.fn(), close: vi.fn() }, ROOT, 'codex');
  expect(h.controller.isSuspended).toBe(false);
});

it('keeps a reference established while suspension waits for retirement', async () => {
  const h = harness();
  const closing = Promise.withResolvers<void>();
  let reference: string | undefined;
  const conversation = {
    get ref() {
      return reference;
    },
    send: vi.fn(),
    stop: vi.fn(),
    close: vi.fn(() => closing.promise),
  };
  h.controller.startHosted(conversation, ROOT, 'codex');
  const suspended = h.controller.suspendHosted();
  reference = 'late-thread';
  closing.resolve();
  await suspended;
  expect(h.controller.saved?.host).toEqual({ provider: 'codex', ref: 'late-thread' });
});

it('lets End win a race with pending hosted suspension without releasing ownership early', async () => {
  const h = harness();
  const closing = Promise.withResolvers<void>();
  const conversation = { ref: 'thread', send: vi.fn(), stop: vi.fn(), close: vi.fn(() => closing.promise) };
  h.controller.startHosted(conversation, ROOT, 'codex');
  const suspension = h.controller.suspendHosted();
  const ending = h.controller.endHosted();
  await expect(h.controller.start()).rejects.toMatchObject({ code: 'session_active' });
  closing.resolve();
  await Promise.all([suspension, ending]);
  expect(h.controller.saved).toBeUndefined();
  await expect(h.controller.start()).resolves.toBeDefined();
});

it('ignores turn and attention shortcuts in hosted conversations', () => {
  const h = harness();
  h.controller.startHosted({ ref: 'thread', send: vi.fn(), stop: vi.fn(), close: vi.fn() }, ROOT, 'codex');
  h.controller.takeTurn();
  h.controller.requestAttention();
  expect(h.controller.turn).toBe('agent');
  expect(h.panel.post.mock.calls).not.toContainEqual([{ type: 'turn', to: 'programmer' }]);
  expect(h.panel.post.mock.calls).not.toContainEqual([{ type: 'attention', state: 'requested' }]);
});

it('refuses hosted admission over an external session and resume without a suspended host', async () => {
  const h = await started();
  const conversation = { ref: 'thread', send: vi.fn(), stop: vi.fn(), close: vi.fn() };
  expect(() => {
    h.controller.startHosted(conversation, ROOT, 'codex');
  }).toThrow();
  expect(() => {
    h.controller.resumeHosted(conversation, ROOT, 'codex');
  }).toThrow();
  await h.controller.suspendHosted();
  await h.controller.endHosted();
});

it('saves a hosted session before the first provider reference exists', () => {
  const h = harness();
  h.controller.startHosted({ ref: undefined, send: vi.fn(), stop: vi.fn(), close: vi.fn() }, ROOT, 'codex');
  expect(h.controller.saved?.host).toEqual({ provider: 'codex' });
});

it('handles concurrent End calls without affecting the next session', async () => {
  const h = harness();
  const closed = Promise.withResolvers<void>();
  h.controller.startHosted({ ref: 'thread', send: vi.fn(), stop: vi.fn(), close: vi.fn(() => closed.promise) }, ROOT, 'codex');
  const first = h.controller.endHosted();
  const second = h.controller.endHosted();
  closed.resolve();
  await Promise.all([first, second]);
  await expect(h.controller.start()).resolves.toBeDefined();
});

it('reports an unconfirmed hosted end and keeps ownership', async () => {
  const h = harness();
  h.controller.startHosted(
    { ref: 'thread', send: vi.fn(), stop: vi.fn(), close: vi.fn().mockRejectedValue(new Error('private')) },
    ROOT,
    'codex',
  );
  h.controller.endSession();
  await Promise.resolve();
  await Promise.resolve();
  expect(h.panel.post.mock.calls).toContainEqual([{ type: 'say', text: 'The hosted conversation could not be stopped.' }]);
  expect(h.controller.saved?.host?.ref).toBe('thread');
});

it('drops a late hosted send failure after the conversation ends', async () => {
  const h = harness();
  const sent = Promise.withResolvers<void>();
  h.controller.startHosted(
    { ref: 'thread', send: vi.fn(() => sent.promise), stop: vi.fn(), close: vi.fn().mockResolvedValue(undefined) },
    ROOT,
    'codex',
  );
  h.controller.userMessage('hello', undefined, false, { resume: true });
  await h.controller.endHosted();
  sent.reject(new Error('private'));
  await Promise.resolve();
  expect(JSON.stringify(h.panel.post.mock.calls)).not.toContain('delivery may be unknown');
});

it('preserves a missing reference when a hosted session suspends before first send', async () => {
  const h = harness();
  h.controller.startHosted({ ref: undefined, send: vi.fn(), stop: vi.fn(), close: vi.fn().mockResolvedValue(undefined) }, ROOT, 'codex');
  await h.controller.suspendHosted();
  expect(h.controller.saved?.host).toEqual({ provider: 'codex' });
});

it('drops an old End failure after a later retirement completes', async () => {
  const h = harness();
  const firstClose = Promise.withResolvers<void>();
  const close = vi.fn().mockReturnValueOnce(firstClose.promise).mockResolvedValueOnce(undefined);
  h.controller.startHosted({ ref: 'thread', send: vi.fn(), stop: vi.fn(), close }, ROOT, 'codex');
  h.controller.endSession();
  await h.controller.endHosted();
  firstClose.reject(new Error('old failure'));
  await Promise.resolve();
  await Promise.resolve();
  expect(h.panel.post.mock.calls).not.toContainEqual([{ type: 'say', text: 'The hosted conversation could not be stopped.' }]);
});

it('binds hosted sessions to the caller-selected provider without assuming Codex', () => {
  const h = harness();
  const conversation = { ref: 'thread', send: vi.fn(), stop: vi.fn(), close: vi.fn() };
  h.controller.startHosted(conversation, ROOT, 'other-provider');
  const saved = h.controller.saved;
  ok(saved);
  expect(saved.host).toEqual({ provider: 'other-provider', ref: 'thread' });
  const restored = harness();
  restored.controller.revive(saved);
  expect(() => {
    restored.controller.resumeHosted(conversation, ROOT, 'codex');
  }).toThrow();
  restored.controller.resumeHosted(conversation, ROOT, 'other-provider');
  expect(restored.controller.isSuspended).toBe(false);
});

it('does not accumulate edit or interrupt reports during hosted text chat', async () => {
  const h = harness();
  const conversation = { ref: 'thread', send: vi.fn(), stop: vi.fn().mockResolvedValue(undefined), close: vi.fn() };
  h.controller.startHosted(conversation, ROOT, 'codex');
  const changes = [{ offset: 0, deleteLength: 1, text: 'b' }];
  const playerBefore = player();
  vi.mocked(lineChanges).mockClear();
  for (let index = 0; index < 3; index++) {
    h.controller.userEdit('/project/a', 'a', 'b', changes);
    h.controller.otherEdit('/project/a', 'a', 'b', changes);
    await h.controller.stopHosted();
  }
  expect(conversation.stop).toHaveBeenCalledTimes(3);
  expect(h.controller.saved?.events).toEqual([]);
  expect(playerBefore.transform).not.toHaveBeenCalled();
  expect(vi.mocked(lineChanges)).not.toHaveBeenCalled();
});

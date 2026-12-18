import { z } from 'zod';
import {
  NAVIGATOR_COMMENTARY_SCHEMA,
  WORKER_MESSAGE_ID_LIMIT,
  WORKER_MODEL_LIMIT,
  WORKER_PROVIDER_SCHEMA,
  WORKER_TEXT_LIMIT,
} from './schemas';
import { extensionVersion, localAudioStatus } from './local_audio_status';

/** The panel retains up to 400 recent events and one preceding session event. */
const MAX_REPLAY_EVENTS = 401;
/** The most message receipts one report can carry to the page: far more than a person types between two reports (#117). */
const MAX_RECEIPTS = 10_000;
const text = z.string();
const number = z.number();
const reference = z.strictObject({ file: text, line: number, endLine: number.optional() });
const turn = z.enum(['agent', 'programmer']);
const panelEvent = z.union([
  z.strictObject({
    type: z.literal('session'),
    active: z.literal(true),
    task: text.optional(),
    rules: z.array(text).optional(),
    suspended: z.literal(true).optional(),
    resumed: z.literal(true).optional(),
    costSessionGeneration: z.int().positive().optional(),
  }),
  z.strictObject({
    type: z.literal('session'),
    active: z.literal(false),
    reason: z.enum(['agent', 'programmer', 'disconnected']),
    summary: text.optional(),
    costSessionGeneration: z.int().positive().optional(),
  }),
  z.strictObject({ type: z.literal('say'), text }),
  z.strictObject({
    type: z.literal('hostedText'),
    turn: z.string().min(1).max(WORKER_MESSAGE_ID_LIMIT),
    item: z.string().min(1).max(WORKER_MESSAGE_ID_LIMIT),
    text: z.string().max(WORKER_TEXT_LIMIT),
  }),
  z.strictObject({
    type: z.literal('workerOutput'),
    id: z.int().positive(),
    text: z.string().max(WORKER_TEXT_LIMIT),
    message: z.string().min(1).max(WORKER_MESSAGE_ID_LIMIT).optional(),
  }),
  z.strictObject({
    type: z.literal('workerActivity'),
    id: z.int().positive(),
    phase: z.enum(['started', 'editing', 'batchDone', 'completed', 'stopped', 'progress']),
    text: z.string().max(WORKER_TEXT_LIMIT),
  }),
  z.strictObject({ type: z.literal('attention'), state: z.enum(['none', 'requested', 'granted']) }),
  z.strictObject({ type: z.literal('reading'), ms: number, id: number.optional(), owner: z.literal('code').optional() }),
  z.strictObject({
    type: z.literal('state'),
    state: z.enum(['typing', 'read', 'running', 'thinking', 'absent', 'paused', 'listening', 'navigator']),
    turn,
    paused: z.boolean(),
    speechPaused: z.boolean().optional(),
    ready: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({ type: z.literal('programmer'), text, ref: reference.optional(), receipt: number.optional() }),
  z.strictObject({ type: z.literal('turn'), to: turn, message: text.optional(), ref: reference.optional(), receipt: number.optional() }),
  // The messages a report carried to the agent, or that wait again after it was put back unseen (#117).
  z.strictObject({ type: z.literal('receipt'), ids: z.array(number).max(MAX_RECEIPTS), received: z.boolean() }),
  z.strictObject({ type: z.literal('interrupt') }),
  z.strictObject({ type: z.literal('point'), file: text, line: number }),
  z.strictObject({ type: z.literal('outside'), files: z.array(text) }),
  z.strictObject({
    type: z.literal('run'),
    id: number,
    command: text,
    phase: z.enum(['confirm', 'running', 'done', 'declined', 'background', 'exited']),
    exitCode: number.optional(),
  }),
]);
const calibration = z.union([
  z.strictObject({ phase: z.literal('idle') }),
  z.strictObject({ phase: z.literal('armed'), title: text }),
  z.strictObject({ phase: z.literal('reading'), title: text, text, notice: text.optional() }),
  z.strictObject({ phase: z.literal('done'), msPerChar: number, wordsPerMinute: number }),
]);

/** Validates a Facepalm owner's bounded status snapshot. */
export const facepalmSnapshot = z.strictObject({
  enabled: z.boolean(),
  status: z.enum(['off', 'unchecked', 'idle', 'connected', 'notRunning', 'approvalNeeded', 'unavailableSsh']),
  available: z.boolean(),
  canOpenSettings: z.boolean(),
});

/** The Facepalm status shown by the panel. */
export type FacepalmSnapshot = z.infer<typeof facepalmSnapshot>;

/** Validates visible workspace updates, excluding speech settings, secrets, and audio. */
export const localPanelUpdate = z.union([
  ...panelEvent.options,
  facepalmSnapshot.extend({ type: z.literal('facepalmStatus') }),
  z
    .strictObject({
      type: z.literal('replay'),
      events: z.array(panelEvent).max(MAX_REPLAY_EVENTS),
      costSessionGeneration: z.int().positive().optional(),
      costSessionActive: z.boolean().optional(),
    })
    .refine((value) => (value.costSessionGeneration === undefined) === (value.costSessionActive === undefined)),
  z.strictObject({ type: z.literal('selection'), ref: reference.optional() }),
  z.strictObject({ type: z.literal('focusReply') }),
  z.strictObject({ type: z.literal('replyBehavior'), value: z.enum(['interrupt', 'finishAction']) }),
  z.strictObject({ type: z.literal('navigatorCommentary'), value: NAVIGATOR_COMMENTARY_SCHEMA }),
  z.strictObject({ type: z.literal('workerEnabled'), value: z.boolean() }),
  z.strictObject({ type: z.literal('workerModel'), provider: WORKER_PROVIDER_SCHEMA, value: z.string().max(WORKER_MODEL_LIMIT) }),
  z.strictObject({ type: z.literal('workerVisibility'), value: z.enum(['milestones', 'everything', 'off']) }),
  z.strictObject({ type: z.literal('workerActive'), id: z.int().positive().optional() }),
  z.strictObject({ type: z.literal('chatOrder'), value: z.enum(['newestFirst', 'oldestFirst']) }),
  z.strictObject({ type: z.literal('showTerminals'), value: z.boolean() }),
  z.strictObject({ type: z.literal('pauseOnScroll'), value: z.boolean() }),
  z.strictObject({ type: z.literal('autoTakeTurnOnEdit'), value: z.boolean() }),
  z.strictObject({ type: z.literal('hostedEnabled'), value: z.boolean() }),
  z.strictObject({ type: z.literal('commandApprovalSound'), value: z.boolean() }),
  z.strictObject({
    type: z.literal('commandApprovals'),
    all: z.boolean(),
    count: z.int().nonnegative(),
    confirmationRequired: z.boolean(),
  }),
  z.strictObject({ type: z.literal('speed'), value: number }),
  z.strictObject({ type: z.literal('readingSpeed'), value: number }),
  z.strictObject({ type: z.literal('codePlayback'), value: z.enum(['typing', 'lines', 'blocks']) }),
  z.strictObject({ type: z.literal('calibration'), view: calibration }),
  z.strictObject({ type: z.literal('canStart'), value: z.boolean() }),
  z.strictObject({ type: z.literal('canStartHosted'), value: z.boolean() }),
  z.strictObject({ type: z.literal('hostedActive'), value: z.boolean() }),
  z.strictObject({ type: z.literal('startEnded') }),
  z.strictObject({ type: z.literal('timings'), tipDelayMs: number, tipWarmMs: number }),
  // The workspace extension's identity and its companion's status, for the settings footer (#115).
  z.strictObject({
    type: z.literal('localAudio'),
    version: extensionVersion,
    build: extensionVersion,
    status: localAudioStatus,
  }),
]);

/** A validated visible update for the UI-local panel. */
export type LocalPanelUpdate = z.infer<typeof localPanelUpdate>;

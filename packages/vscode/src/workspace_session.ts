import { CommandChannel, LOCAL_AUDIO_VERSION, type ChannelLoss, type LocalAudioFrame, type LocalPanelAction } from '@ai-pair/protocol';
import { PanelUpdateSender } from './panel_update_sender';
import { RemoteNarration } from './remote_narration';
import { RemoteFacepalm } from './remote_facepalm';
import { WorkspacePanelBridge } from './workspace_panel_bridge';
import { SPEECH_TEMPO_TIMEOUT_MS } from './speech_tempo_client';
import { SPEECH_PLAYBACK_START_TIMEOUT_MS } from './speech_types';

/** Interval between connection lease heartbeats. */
const HEARTBEAT_MS = 3000;
/**
 * Maximum time to wait for one command acknowledgement. A remote window's extension host can stall for
 * seconds while another extension works: 3 s dropped a sandbox's connection on a 6.8 s stall (#115), and 10 s
 * on an 11.7 s one (#127). A loss past this bound reconnects rather than ending for good.
 */
const COMMAND_TIMEOUT_MS = 30_000;
/** An acknowledgement this slow is logged, to find what delays the companion (#115). */
const SLOW_FRAME_MS = 1000;
/** Maximum queued commands before failing the connection closed. */
const MAX_PENDING_COMMANDS = 128;
/** Unpaused admission deadline in SpeechService. */
const ADMISSION_MS = 25_000;
/** Worker load and each inference deadline. */
const STAGE_MS = 20_000;
/** Maximum number of Kokoro parts in one admitted unit. */
const MAX_PARTS = 4;
/** The aggregate waveform limit, including the final thinking tail. */
const MAX_AUDIO_MS = 40_600;
/** Playback grace allowed for each part. */
const PART_GRACE_MS = 5000;
/** Allows bounded transport and scheduling overhead. */
const TRANSPORT_MARGIN_MS = 25_000;
/**
 * Unpaused upper backstop for admission, load, every inference and start,
 * aggregate audio, each tempo transform, each playback grace and transport. RemoteNarration retains
 * ownership after this timer settles the caller until terminal acknowledgement.
 */
const NARRATION_TIMEOUT_MS =
  ADMISSION_MS +
  STAGE_MS +
  MAX_PARTS * (STAGE_MS + SPEECH_PLAYBACK_START_TIMEOUT_MS) +
  MAX_PARTS * SPEECH_TEMPO_TIMEOUT_MS +
  MAX_AUDIO_MS +
  MAX_PARTS * PART_GRACE_MS +
  TRANSPORT_MARGIN_MS;

/** Workspace panel operations needed by the companion connection. */
export interface WorkspaceSessionPanel {
  attachRemote(page: number, send: (message: unknown) => void): void;
  receiveRemote(page: number, action: LocalPanelAction): void;
  closeRemote(page: number): void;
}

/** Dependencies for the workspace half of an attached companion session. */
export interface WorkspaceSessionOptions {
  epoch: string;
  panel: WorkspaceSessionPanel;
  send: (frame: LocalAudioFrame) => Promise<void>;
  /** Reports why the connection closed, and the kind of frame that was waiting for an answer, if any. */
  lost: (reason: ChannelLoss, waiting?: LocalAudioFrame['type']) => void;
  /** Reports a frame the companion took at least `SLOW_FRAME_MS` to accept, a lost one included once it settles (#115). */
  slow?: (type: LocalAudioFrame['type'], ms: number) => void;
  unavailable?: () => void;
}

/** Connects workspace panel events and narration to the selected local companion. */
export class WorkspaceSession {
  readonly narration: RemoteNarration;
  readonly facepalm: RemoteFacepalm;
  private readonly channel: CommandChannel<LocalAudioFrame>;
  private readonly bridge: WorkspacePanelBridge;
  private readonly updates: PanelUpdateSender;
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private sequence = 1;
  private closed = false;
  /** The kind of the frame sent last, which a timeout leaves unanswered. */
  private waiting?: LocalAudioFrame['type'];

  constructor(private readonly options: WorkspaceSessionOptions) {
    const nextSequence = (): number => ++this.sequence;
    this.channel = new CommandChannel({
      send: async (frame) => {
        // The channel is serial, so the frame sent last is the one a timeout leaves waiting.
        this.waiting = frame.type;
        const started = Date.now();
        try {
          await options.send(frame);
        } finally {
          const ms = Date.now() - started;
          if (ms >= SLOW_FRAME_MS) options.slow?.(frame.type, ms);
        }
      },
      timeoutMs: COMMAND_TIMEOUT_MS,
      maxPending: MAX_PENDING_COMMANDS,
      lost: (reason) => {
        this.stop(reason);
      },
    });
    this.facepalm = new RemoteFacepalm({
      epoch: options.epoch,
      page: () => this.bridge.page(),
      nextSequence,
      send: (frame) => this.channel.send(frame),
    });
    this.narration = new RemoteNarration({
      epoch: options.epoch,
      page: () => this.bridge.page(),
      timeoutMs: NARRATION_TIMEOUT_MS,
      nextSequence,
      send: (frame) => {
        void this.channel.send(frame);
      },
    });
    this.updates = new PanelUpdateSender({
      epoch: options.epoch,
      page: () => this.bridge.page(),
      nextSequence,
      send: (frame) => this.channel.send(frame),
      unavailable: () => {
        options.unavailable?.();
      },
    });
    this.bridge = new WorkspacePanelBridge({
      epoch: options.epoch,
      action: (action) => {
        const page = this.bridge.page();
        if (page === undefined) return;
        if (action.type === 'ready') {
          options.panel.attachRemote(page, (message) => {
            void this.updates.post(message);
          });
        }
        options.panel.receiveRemote(page, action);
      },
      terminal: (frame) => {
        this.narration.ack(frame);
      },
      facepalm: (frame) => {
        this.facepalm.accept(frame);
      },
      pageChanged: () => {
        this.facepalm.pageChanged();
        this.facepalm.retire();
        this.narration.cancel();
      },
    });
    this.heartbeat = setInterval(() => {
      void this.channel.send({ version: LOCAL_AUDIO_VERSION, connectionEpoch: options.epoch, sequence: nextSequence(), type: 'heartbeat' });
    }, HEARTBEAT_MS);
  }

  /** Reports whether the current companion page has completed its ready handshake. */
  pageReady(): boolean {
    return this.bridge.page() !== undefined;
  }

  /** Dispatches an ordered companion action or terminal acknowledgement. */
  accept(value: unknown): boolean {
    return this.bridge.accept(value);
  }

  /** Disposes the selected connection without switching back to a legacy owner. */
  dispose(): void {
    this.stop();
  }

  /** Stops the session, preserving the selected owner after connection failure, which it reports with its reason. */
  private stop(lost?: ChannelLoss): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    const page = this.bridge.page();
    this.facepalm.dispose();
    this.narration.dispose();
    this.bridge.dispose();
    if (page !== undefined) this.options.panel.closeRemote(page);
    this.channel.dispose();
    if (lost !== undefined) this.options.lost(lost, lost === 'timeout' ? this.waiting : undefined);
  }
}

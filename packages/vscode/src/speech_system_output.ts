import { createLocalAudioAdapter } from '../../audio-native/src/factory';
import type { AudioAdapter, AudioEvent, AudioLease, AudioOwner } from '../../audio-native/src';
import type { NativeDriver } from './speech_output_router';

type Outcome = 'started' | 'ended' | 'failed';
interface Job {
  owner: AudioOwner;
  callback(event: Outcome): void;
  stopped: boolean;
  terminal: boolean;
  admitting: boolean;
  paused: boolean;
  lease?: AudioLease;
  wav?: Uint8Array;
  playing: boolean;
}

/**
 * Plays the system default output natively, so speech needs no gesture in the
 * panel page: the packaged CoreAudio helper on macOS (#82), PipeWire's default
 * sink on Linux (#84). One job stays owned until the helper has stopped,
 * including after a stop or a failure.
 */
export class SystemOutputDriver implements NativeDriver {
  private job?: Job;
  private count = 0;

  constructor(private readonly adapter: AudioAdapter) {
    adapter.onEvent((event) => {
      this.onEvent(event);
    });
  }

  /**
   * Resolves true only when the helper reports a default output now. The router
   * asks before each line, since a PipeWire default sink can come and go.
   */
  async supported(): Promise<boolean> {
    try {
      return (await this.adapter.capabilities()).defaultOutput;
    } catch {
      return false;
    }
  }

  /** True only after every earlier job has been retired by the helper. */
  available(): boolean {
    return this.job === undefined;
  }

  /** Reserves the default output and returns the concrete route captured by admission. */
  async prepare(callback: Job['callback']): Promise<string | undefined> {
    if (this.job !== undefined) return undefined;
    this.count++;
    const job: Job = {
      owner: { connectionEpoch: 'legacy', jobId: String(this.count), pageEpoch: 0 },
      callback,
      stopped: false,
      terminal: false,
      admitting: true,
      paused: false,
      playing: false,
    };
    this.job = job;
    try {
      // specs/AudioOutput.tla, Reserve("sys"): admission captures one default route.
      const lease = await this.adapter.admit(job.owner, { kind: 'default' });
      job.admitting = false;
      if (job.stopped) {
        this.retire(job);
        return undefined;
      }
      const route = this.adapter.route(lease);
      if (route === undefined) {
        this.finish(job, 'failed');
        return undefined;
      }
      job.lease = lease;
      return route;
    } catch {
      job.admitting = false;
      if (job.stopped) this.retire(job);
      else this.finish(job, 'failed');
      return undefined;
    }
  }

  /** Starts playback on the exact route reserved by prepare. */
  playPrepared(wav: Uint8Array): boolean {
    const job = this.job;
    if (job === undefined || job.stopped || job.terminal || job.lease === undefined || job.wav !== undefined) return false;
    job.wav = wav;
    if (!job.paused) this.start(job);
    return true;
  }

  private start(job: Job): void {
    if (job.playing || job.stopped || job.terminal || job.lease === undefined || job.wav === undefined) return;
    job.playing = true;
    // specs/AudioOutput.tla, Start: use the lease admitted for this job.
    void this.adapter.play(job.lease, job.wav).catch(() => {
      this.finish(job, 'failed');
    });
  }

  /** Starts one job on the system default; its name is unused. */
  play(name: string, wav: Uint8Array, callback: Job['callback']): boolean {
    void name;
    if (this.job !== undefined) return false;
    const preparing = this.prepare(callback);
    const job = this.job;
    void preparing.then((route) => {
      if (route !== undefined && this.job === job) this.playPrepared(wav);
    });
    return true;
  }

  /** Pauses, resumes or stops the current job; a stop keeps ownership until retirement. */
  control(action: 'pause' | 'resume' | 'stop'): void {
    const job = this.job;
    if (job === undefined || job.stopped) return;
    if (action === 'stop') {
      job.stopped = true;
      if (job.admitting) void this.adapter.stop(job.owner).catch(() => {});
      else if (!job.terminal) this.retire(job);
    } else if (action === 'pause') {
      job.paused = true;
      if (job.playing) void this.adapter.pause(job.owner).catch(() => {});
    } else {
      job.paused = false;
      if (job.playing) void this.adapter.resume(job.owner).catch(() => {});
      else this.start(job);
    }
  }

  private onEvent(event: AudioEvent): void {
    const job = this.job;
    if (job === undefined || event.owner.jobId !== job.owner.jobId || job.stopped || job.terminal) return;
    if (event.type === 'started') job.callback('started');
    else this.finish(job, event.type === 'ended' ? 'ended' : 'failed');
  }

  private finish(job: Job, outcome: Exclude<Outcome, 'started'>): void {
    if (this.job !== job || job.terminal) return;
    job.terminal = true;
    this.retire(job, outcome);
  }

  /** Releases the job only after the helper has stopped (`RetirementCompletes`). */
  private retire(job: Job, outcome?: Exclude<Outcome, 'started'>): void {
    void this.adapter
      .stop(job.owner)
      .then(() => {
        if (this.job === job) this.job = undefined;
        if (outcome !== undefined && !job.stopped) job.callback(outcome);
      })
      .catch(() => {});
  }
}

/** Platforms whose default output can play natively: a packaged helper, or PipeWire. */
const SYSTEM_PLATFORMS: ReadonlySet<string> = new Set(['darwin', 'linux']);

/**
 * Returns the system-output driver on a local macOS or Linux desktop; elsewhere
 * none. Over a remote connection the extension runs on the remote host, whose
 * speakers are not the programmer's (#84).
 */
export function systemOutputDriver(
  extensionRoot: string,
  localDesktop: boolean,
  platform: string = process.platform,
): SystemOutputDriver | undefined {
  return localDesktop && SYSTEM_PLATFORMS.has(platform) ? new SystemOutputDriver(createLocalAudioAdapter(extensionRoot)) : undefined;
}

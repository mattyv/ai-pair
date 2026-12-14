import type { SpeechAudioEvent, SpeechOutput } from './speech_service';
import type { OutputChoice, OutputDevice, OutputUnavailableReason } from './speech_output_types';

export interface OutputDiscovery {
  supported: boolean;
  devices: OutputDevice[];
  reason?: OutputUnavailableReason;
}

export interface NativeDriver {
  available(): boolean;
  play(name: string, wav: Uint8Array, event: (kind: SpeechAudioEvent['event']) => void): boolean;
  control(action: 'pause' | 'resume' | 'stop'): void;
}

/** A native driver for the system default output (macOS #82, Linux #84). */
export interface SystemDriver extends NativeDriver {
  supported(): Promise<boolean>;
  prepare(event: (kind: SpeechAudioEvent['event']) => void): Promise<string | undefined>;
  playPrepared(wav: Uint8Array): boolean;
}

type Route = OutputChoice | { kind: 'system'; driver: SystemDriver };

interface RouterOptions {
  driver: NativeDriver;
  /** Plays the default choice natively when its helper is supported; the browser is the fallback. */
  system?: SystemDriver;
  discover(): Promise<OutputDiscovery>;
  monitor?(route: string | undefined, id: number): Promise<void>;
  monitorFinished?(id: number): void;
  choice(): OutputChoice;
  defaultOutput: SpeechOutput;
  currentPage(): number | undefined;
  audioEvent(event: SpeechAudioEvent): void;
}

/** Reserves one selected route per generation; native failure never falls back. */
export class SpeechOutputRouter implements SpeechOutput {
  private epoch = 0;
  private request = 0;
  private monitorOwner?: { id: number };
  private preparing?: { id: number; request: number };
  private reservation?: { id: number; choice: Route; epoch: number };
  private pendingSystem?: { id: number; epoch: number; driver: SystemDriver; stopped: boolean; pageId: number | undefined };
  private active?: { id: number; pageId: number; epoch: number; driver: NativeDriver; token?: object };
  private browser?: { id: number; pageId: number; retiring: boolean };

  constructor(private readonly options: RouterOptions) {}

  async prepare(id: number): Promise<boolean> {
    const epoch = this.epoch;
    // specs/OutputAdmission.tla, Check: only the latest request may reserve.
    const request = ++this.request;
    this.preparing = { id, request };
    if (this.pendingSystem !== undefined || this.reservation !== undefined) this.finishMonitor();
    const selected = this.options.choice();
    let choice: Route = selected;
    if (this.pendingSystem !== undefined && !this.pendingSystem.stopped) {
      this.pendingSystem.stopped = true;
      this.pendingSystem.driver.control('stop');
    }
    this.pendingSystem = undefined;
    this.reservation = undefined;
    // specs/AudioOutput.tla, Reserve: no route starts while a child is owned.
    if (!this.idle()) return false;
    const system = this.options.system;
    if (selected.kind === 'default' && system !== undefined && (await system.supported())) {
      // specs/AudioOutput.tla, Reserve("sys"): a verified helper plays the default, never the browser.
      if (epoch !== this.epoch || request !== this.request || !this.idle()) return false;
      choice = { kind: 'system', driver: system };
      const pending = { id, epoch, driver: system, stopped: false, pageId: this.options.currentPage() };
      this.pendingSystem = pending;
      const route = await system.prepare((event) => {
        queueMicrotask(() => {
          const active = this.active;
          if (active === undefined || active.id !== id || active.epoch !== epoch || active.driver !== system || active.token !== pending) {
            return;
          }
          if (event !== 'started') {
            this.active = undefined;
            this.finishMonitor(id);
          }
          this.options.audioEvent({ id, pageId: active.pageId, event });
        });
      });
      if (this.pendingSystem !== pending || pending.stopped || epoch !== this.epoch || request !== this.request) return false;
      if (route === undefined) {
        this.pendingSystem = undefined;
        return false;
      }
      try {
        await this.startMonitor(route, id);
      } catch {
        if (this.pendingSystem === pending) {
          this.finishMonitor(id);
          pending.stopped = true;
          this.pendingSystem = undefined;
          system.control('stop');
        }
        return false;
      }
      if (this.pendingSystem !== pending || pending.stopped || epoch !== this.epoch || request !== this.request) return false;
    } else if (selected.kind === 'native') {
      let catalog: OutputDiscovery;
      try {
        catalog = await this.options.discover();
      } catch {
        return false;
      }
      if (
        epoch !== this.epoch ||
        request !== this.request ||
        !this.idle() ||
        !catalog.supported ||
        !catalog.devices.some(
          (device) => device.available && device.choice.backend === selected.backend && device.choice.name === selected.name,
        )
      ) {
        return false;
      }
      try {
        await this.startMonitor(selected.name, id);
      } catch {
        if (this.preparing?.request === request) this.finishMonitor(id);
        return false;
      }
      if (epoch !== this.epoch || request !== this.request || !this.idle()) return false;
    } else {
      try {
        await this.startMonitor(undefined, id);
      } catch {
        if (this.preparing?.request === request) this.finishMonitor(id);
        return false;
      }
      if (epoch !== this.epoch || request !== this.request || !this.idle()) return false;
    }
    this.preparing = undefined;
    this.reservation = { id, choice, epoch };
    return true;
  }

  play(id: number, wav: Uint8Array, durationMs: number): number | undefined {
    const reservation = this.reservation;
    // specs/OutputAdmission.tla, Play: an old generation cannot consume a new reservation.
    if (reservation === undefined || reservation.id !== id || reservation.epoch !== this.epoch) return undefined;
    this.reservation = undefined;
    const system = reservation.choice.kind === 'system' ? reservation.choice.driver : undefined;
    if (system === undefined ? !this.idle() : !this.options.driver.available() || this.browser !== undefined) {
      this.finishMonitor(id);
      if (system !== undefined) {
        this.pendingSystem = undefined;
        system.control('stop');
      }
      return undefined;
    }
    if (reservation.choice.kind === 'default') {
      const pageId = this.options.defaultOutput.play(id, wav, durationMs);
      if (pageId !== undefined) this.browser = { id, pageId, retiring: false };
      else this.finishMonitor(id);
      return pageId;
    }
    const pageId = this.options.currentPage();
    if (pageId === undefined) {
      this.finishMonitor(id);
      if (system !== undefined) {
        this.pendingSystem = undefined;
        system.control('stop');
      }
      return undefined;
    }
    const driver = reservation.choice.kind === 'system' ? reservation.choice.driver : this.options.driver;
    const name = reservation.choice.kind === 'system' ? '' : reservation.choice.name;
    const active = { id, pageId, epoch: this.epoch, driver, token: system === undefined ? undefined : this.pendingSystem };
    this.active = active;
    const accepted =
      system !== undefined
        ? system.playPrepared(wav)
        : driver.play(name, wav, (event) => {
            queueMicrotask(() => {
              if (this.active !== active || active.epoch !== this.epoch) return;
              if (event !== 'started') {
                this.active = undefined;
                this.finishMonitor(id);
              }
              this.options.audioEvent({ id, pageId, event });
            });
          });
    if (system !== undefined) this.pendingSystem = undefined;
    if (!accepted) {
      this.finishMonitor(id);
      if (system !== undefined) system.control('stop');
      this.active = undefined;
      return undefined;
    }
    return pageId;
  }

  /** Cancels a matching admission before a page is assigned. */
  cancel(id: number): void {
    const pending = this.pendingSystem;
    if (this.preparing?.id !== id && this.reservation?.id !== id && pending?.id !== id) return;
    this.request++;
    this.finishMonitor(id);
    this.preparing = undefined;
    if (this.reservation?.id === id) this.reservation = undefined;
    if (pending?.id === id && !pending.stopped) {
      pending.stopped = true;
      this.pendingSystem = undefined;
      pending.driver.control('stop');
    }
  }

  control(id: number, pageId: number, action: 'pause' | 'resume' | 'stop'): void {
    const active = this.active;
    const pending = this.pendingSystem;
    if (pending?.id === id && this.options.currentPage() === pageId && !pending.stopped) {
      if (action === 'stop') {
        this.finishMonitor(id);
        pending.stopped = true;
        this.pendingSystem = undefined;
        this.reservation = undefined;
        this.request++;
      }
      pending.driver.control(action);
    } else if (active?.id === id && active.pageId === pageId) {
      if (action === 'stop') {
        this.active = undefined;
        this.finishMonitor(id);
      }
      active.driver.control(action);
    } else {
      if (action === 'stop' && this.browser?.id === id && this.browser.pageId === pageId) {
        this.browser.retiring = true;
        this.finishMonitor(id);
      }
      this.options.defaultOutput.control(id, pageId, action);
    }
  }

  status(id: number, state: 'preparing' | 'speaking' | 'paused' | 'unavailable' | 'idle', message?: string): void {
    this.options.defaultOutput.status(id, state, message);
  }

  localDiagnostic: SpeechOutput['localDiagnostic'] = (phase, reason) => {
    this.options.defaultOutput.localDiagnostic?.(phase, reason);
  };

  /** Accepts a retirement acknowledgement only for the requested stop. */
  browserRetired(id: number, pageId: number): void {
    // specs/OutputHandoff.tla, Ack: stale pages and units cannot release ownership.
    if (this.browser?.retiring === true && this.browser.id === id && this.browser.pageId === pageId) this.browser = undefined;
  }

  /** Releases browser ownership when the page has stopped or been disposed. */
  pageClosed(pageId: number): void {
    if (this.pendingSystem?.pageId === pageId) this.cancel(this.pendingSystem.id);
    if (this.browser?.pageId === pageId) {
      this.finishMonitor(this.browser.id);
      this.browser = undefined;
    }
    if (this.active?.pageId === pageId) {
      this.finishMonitor(this.active.id);
      this.active.driver.control('stop');
      this.active = undefined;
    }
  }

  invalidate(): void {
    this.epoch++;
    this.finishMonitor();
    this.preparing = undefined;
    if (this.pendingSystem !== undefined && !this.pendingSystem.stopped) {
      this.pendingSystem.stopped = true;
      this.pendingSystem.driver.control('stop');
    }
    this.pendingSystem = undefined;
    this.reservation = undefined;
    if (this.active !== undefined) this.active.driver.control('stop');
    this.active = undefined;
  }

  private async startMonitor(route: string | undefined, id: number): Promise<void> {
    if (this.options.monitor === undefined) return;
    this.monitorOwner = { id };
    await this.options.monitor(route, id);
  }

  private finishMonitor(id?: number): void {
    const owner = this.monitorOwner;
    if (owner === undefined || (id !== undefined && owner.id !== id)) return;
    this.monitorOwner = undefined;
    try {
      this.options.monitorFinished?.(owner.id);
    } catch {
      /* Cleanup cannot be interrupted by an observer. */
    }
  }

  /** True when no native process of either driver nor a browser clip is owned. */
  idle(): boolean {
    return this.options.driver.available() && (this.options.system?.available() ?? true) && this.browser === undefined;
  }
}

/** A serialized monitor owned by one speech host. */
export interface MuteMonitorPort {
  select(route: string): Promise<boolean | undefined>;
  clear(): Promise<void>;
  dispose(): Promise<void>;
}

/** Applies output mute independently of the host's other speech pauses. */
export class OutputMuteControl {
  private enabled = true;
  private generation = 0;
  private revision = 0;
  private route?: string;
  private active = false;
  constructor(
    private readonly monitor: MuteMonitorPort,
    private readonly changed: (muted: boolean) => void,
  ) {}

  /** Selects the route captured by admission and waits for initial evidence. */
  async select(route: string): Promise<void> {
    // specs/OutputMute.tla, Select: bind evidence to the selected route generation.
    const sameRoute = this.route === route;
    this.route = route;
    this.active = true;
    if (!this.enabled) return;
    const generation = ++this.generation;
    const revision = this.revision;
    const muted = await this.monitor.select(route);
    // specs/OutputMuteInitial.tla, Deliver: a later event wins over the initial result.
    if (generation === this.generation && this.enabled && revision === this.revision && (muted !== undefined || !sameRoute)) {
      this.notify(muted ?? false);
    }
  }

  /** Receives subsequent valid observations from the selected monitor. */
  observe(muted: boolean): void {
    // specs/OutputMute.tla, Event: apply only the current watcher's observation.
    if (this.enabled) {
      this.revision++;
      this.notify(muted);
    }
  }

  /** Clears evidence and the hold when the next route cannot be observed. */
  async clear(): Promise<void> {
    this.generation++;
    this.route = undefined;
    this.active = false;
    this.notify(false);
    await this.monitor.clear();
  }

  /** Retires idle observation while keeping the last state for this route. */
  async suspend(): Promise<void> {
    // specs/OutputMute.tla, Suspend: invalidate callbacks before retiring the watcher.
    this.generation++;
    this.active = false;
    await this.monitor.clear();
  }

  /** Enables monitoring or clears just its own hold when disabled. */
  setEnabled(enabled: boolean): void {
    // specs/OutputMute.tla, Toggle: disabling clears only this owner's hold.
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    this.generation++;
    if (!enabled) {
      this.notify(false);
      void this.monitor.clear();
    } else if (this.active && this.route !== undefined) {
      void this.select(this.route);
    }
  }

  /** Retires the monitor with its owning host. */
  async dispose(): Promise<void> {
    // specs/OutputMute.tla, Dispose: invalidate observations before retirement.
    this.enabled = false;
    this.generation++;
    await this.monitor.dispose();
  }

  private notify(muted: boolean): void {
    try {
      this.changed(muted);
    } catch {
      // Observers cannot prevent the monitor's retirement.
    }
  }
}

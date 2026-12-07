/** A watcher owns its child until the operating system reports close. */
export interface MuteWatcher {
  closed: Promise<void>;
  stop(): void;
}

/** Starts a watcher for one exact output. */
export type StartMuteWatcher = (route: string, observe: (muted: boolean | undefined) => void) => MuteWatcher;

interface Request {
  generation: number;
  ready: PromiseWithResolvers<MuteWatcher | undefined>;
  result: PromiseWithResolvers<boolean | undefined>;
  timer?: ReturnType<typeof setTimeout>;
  initial: boolean;
  last?: boolean;
}

const INITIAL_TIMEOUT_MS = 1000;
const RETRY_MS = 1000;

/** Serializes route watchers and accepts only the current generation's observations. */
export class OutputMuteMonitor {
  private generation = 0;
  private tail: Promise<void> = Promise.resolve();
  private current?: Request;
  private disposed = false;
  private retry?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly start: StartMuteWatcher,
    private readonly changed: (muted: boolean) => void,
  ) {}

  /** Selects an exact route and waits for its first observation or a bounded unknown. */
  select(route: string): Promise<boolean | undefined> {
    // specs/OutputMute.tla, Request and Close: keep replacement behind physical close.
    if (this.retry !== undefined) clearTimeout(this.retry);
    this.retry = undefined;
    const previous = this.current;
    const request: Request = {
      generation: ++this.generation,
      ready: Promise.withResolvers(),
      result: Promise.withResolvers(),
      initial: true,
    };
    this.current = request;
    request.timer = setTimeout(() => {
      this.finishInitial(request, undefined);
    }, INITIAL_TIMEOUT_MS);
    if (previous !== undefined) this.finishInitial(previous, undefined);
    this.tail = this.tail.then(async () => {
      if (previous !== undefined) {
        const watcher = await previous.ready.promise;
        try {
          watcher?.stop();
        } catch {
          /* The close promise still owns physical retirement. */
        }
        await watcher?.closed;
      }
      if (this.disposed || request.generation !== this.generation) {
        request.ready.resolve(undefined);
        this.finishInitial(request, undefined);
        return;
      }
      try {
        const watcher = this.start(route, (muted) => {
          if (this.disposed || request.generation !== this.generation) return;
          this.finishInitial(request, muted);
          if (muted !== undefined && muted !== request.last) {
            request.last = muted;
            try {
              this.changed(muted);
            } catch {
              // An observer cannot prevent watcher ownership and retirement.
            }
          }
        });
        request.ready.resolve(watcher);
        void watcher.closed.then(() => {
          this.scheduleRetry(request, route);
        });
      } catch {
        request.ready.resolve(undefined);
        this.finishInitial(request, undefined);
        this.scheduleRetry(request, route);
      }
    });
    return request.result.promise;
  }

  /** Stops the watcher and waits for physical retirement. */
  async clear(): Promise<void> {
    this.generation++;
    if (this.retry !== undefined) clearTimeout(this.retry);
    const current = this.current;
    this.current = undefined;
    if (current !== undefined) this.finishInitial(current, undefined);
    this.tail = this.tail.then(async () => {
      if (current !== undefined) {
        const watcher = await current.ready.promise;
        try {
          watcher?.stop();
        } catch {
          /* Keep waiting for physical retirement. */
        }
        await watcher?.closed;
      }
    });
    await this.tail;
  }

  /** Disposes this owner after its current watcher has physically retired. */
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.clear();
  }

  private finishInitial(request: Request, muted: boolean | undefined): void {
    if (!request.initial) return;
    request.initial = false;
    if (request.timer !== undefined) clearTimeout(request.timer);
    request.result.resolve(muted);
  }

  private scheduleRetry(request: Request, route: string): void {
    if (this.disposed || request.generation !== this.generation) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (!this.disposed && request.generation === this.generation) void this.select(route);
    }, RETRY_MS);
  }
}

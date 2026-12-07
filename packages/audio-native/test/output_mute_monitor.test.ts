import { expect, it, vi } from 'vitest';
import { OutputMuteMonitor } from '../src/output_mute_monitor';

it('CurrentOnly, RetirementOwned: keeps an established mute on unknown and ignores callbacks after route replacement', async () => {
  const listeners: Array<(muted: boolean | undefined) => void> = [];
  const closes: Array<() => void> = [];
  const monitor = new OutputMuteMonitor((_, listener) => {
    listeners.push(listener);
    const closed = new Promise<void>((resolve) => {
      closes.push(resolve);
    });
    return { closed, stop: vi.fn<() => void>() };
  }, vi.fn<(muted: boolean) => void>());
  const first = monitor.select('first');
  await Promise.resolve();
  listeners[0]?.(true);
  await expect(first).resolves.toBe(true);
  listeners[0]?.(undefined);
  const second = monitor.select('second');
  listeners[0]?.(false);
  expect(listeners).toHaveLength(1);
  closes[0]?.();
  await vi.waitFor(() => {
    expect(listeners).toHaveLength(2);
  });
  listeners[1]?.(false);
  await expect(second).resolves.toBe(false);
  const dispose = monitor.dispose();
  closes[1]?.();
  await dispose;
});

it('MuteProgress: restarts a failed watcher only after it closes and retains the last mute', async () => {
  vi.useFakeTimers();
  try {
    const closes: Array<() => void> = [];
    const listeners: Array<(muted: boolean | undefined) => void> = [];
    const changed = vi.fn<(muted: boolean) => void>();
    const monitor = new OutputMuteMonitor((_, listener) => {
      listeners.push(listener);
      return {
        closed: new Promise<void>((resolve) => {
          closes.push(resolve);
        }),
        stop: vi.fn<() => void>(),
      };
    }, changed);
    const initial = monitor.select('speaker');
    await Promise.resolve();
    listeners[0]?.(true);
    await initial;
    closes[0]?.();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1000);
    expect(listeners).toHaveLength(2);
    listeners[1]?.(undefined);
    expect(changed.mock.calls).toEqual([[true]]);
    const disposal = monitor.dispose();
    closes[1]?.();
    await disposal;
  } finally {
    vi.useRealTimers();
  }
});

it('retries a watcher that cannot be spawned without overlapping a successor', async () => {
  vi.useFakeTimers();
  try {
    const close = Promise.withResolvers<void>();
    const start = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('spawn');
      })
      .mockReturnValue({ closed: close.promise, stop: vi.fn<() => void>() });
    const monitor = new OutputMuteMonitor(start, vi.fn<(muted: boolean) => void>());
    await expect(monitor.select('speaker')).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(1000);
    expect(start).toHaveBeenCalledTimes(2);
    const disposal = monitor.dispose();
    close.resolve();
    await disposal;
  } finally {
    vi.useRealTimers();
  }
});

it('InitialObservation: returns unknown after one second even when a predecessor cannot retire', async () => {
  vi.useFakeTimers();
  try {
    const close = Promise.withResolvers<void>();
    const listeners: Array<(muted: boolean | undefined) => void> = [];
    const start = vi.fn((route: string, listener: (muted: boolean | undefined) => void) => {
      void route;
      listeners.push(listener);
      return { closed: close.promise, stop: vi.fn<() => void>() };
    });
    const monitor = new OutputMuteMonitor(start, vi.fn<(muted: boolean) => void>());
    const first = monitor.select('speaker');
    await Promise.resolve();
    listeners[0]?.(true);
    await first;
    const next = monitor.select('headset');
    await vi.advanceTimersByTimeAsync(1000);
    await expect(next).resolves.toBeUndefined();
    expect(start).toHaveBeenCalledOnce();
    close.resolve();
    const disposal = monitor.dispose();
    await disposal;
  } finally {
    vi.useRealTimers();
  }
});

it('keeps physical ownership when stop and an observer throw', async () => {
  const firstClosed = Promise.withResolvers<void>();
  const secondClosed = Promise.withResolvers<void>();
  const listeners: Array<(muted: boolean | undefined) => void> = [];
  const start = vi.fn((route: string, listener: (muted: boolean | undefined) => void) => {
    listeners.push(listener);
    return route === 'first'
      ? {
          closed: firstClosed.promise,
          stop: () => {
            throw new Error('stop');
          },
        }
      : { closed: secondClosed.promise, stop: vi.fn<() => void>() };
  });
  const monitor = new OutputMuteMonitor(start, () => {
    throw new Error('observer');
  });
  const first = monitor.select('first');
  await Promise.resolve();
  listeners[0]?.(true);
  await first;
  const second = monitor.select('second');
  await Promise.resolve();
  expect(start).toHaveBeenCalledOnce();
  firstClosed.resolve();
  await vi.waitFor(() => {
    expect(start).toHaveBeenCalledTimes(2);
  });
  listeners[1]?.(false);
  await second;
  const dispose = monitor.dispose();
  secondClosed.resolve();
  await dispose;
});

it('clears idle owners and cancels a pending restart on route change', async () => {
  vi.useFakeTimers();
  try {
    const firstClosed = Promise.withResolvers<void>();
    const secondClosed = Promise.withResolvers<void>();
    const start = vi.fn((route: string, observe: (muted: boolean | undefined) => void) => {
      observe(false);
      return { closed: route === 'first' ? firstClosed.promise : secondClosed.promise, stop: vi.fn<() => void>() };
    });
    const monitor = new OutputMuteMonitor(start, vi.fn<(muted: boolean) => void>());
    await monitor.clear();
    await monitor.select('first');
    firstClosed.resolve();
    await Promise.resolve();
    const next = monitor.select('second');
    await next;
    await vi.advanceTimersByTimeAsync(1000);
    expect(start).toHaveBeenCalledTimes(2);
    secondClosed.resolve();
    await Promise.resolve();
    await monitor.clear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(start).toHaveBeenCalledTimes(2);
    await monitor.dispose();
  } finally {
    vi.useRealTimers();
  }
});

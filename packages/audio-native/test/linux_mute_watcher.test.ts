/* oxlint-disable unicorn/prefer-event-target, unicorn/no-null -- Node child process events and callbacks use EventEmitter and null. */
import { afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { startLinuxMuteWatcher } from '../src/linux_mute_watcher';

const fake = vi.hoisted(() => ({ execFile: vi.fn(), parse: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile: fake.execFile }));
vi.mock('../src/linux_output_mute', () => ({ outputMuteFromDump: fake.parse }));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('waits for child retirement before polling again or completing stop', async () => {
  vi.useFakeTimers();
  const callbacks: Array<(error: Error | null, data: string) => void> = [];
  const children: EventEmitter[] = [];
  const kill = vi.fn();
  fake.execFile.mockImplementation(
    (file: unknown, args: unknown, options: unknown, callback: (error: Error | null, data: string) => void) => {
      void file;
      void args;
      void options;
      callbacks.push(callback);
      const child = new EventEmitter();
      children.push(child);
      return Object.assign(child, { kill });
    },
  );
  fake.parse.mockReturnValue(true);
  const observed = vi.fn<(muted: boolean | undefined) => void>();
  const watcher = startLinuxMuteWatcher('speaker', observed);
  expect(callbacks).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(3000);
  expect(callbacks).toHaveLength(1);
  callbacks[0]?.(null, 'dump');
  expect(observed).not.toHaveBeenCalled();
  children[0]?.emit('close');
  expect(observed).toHaveBeenCalledWith(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(callbacks).toHaveLength(2);
  watcher.stop();
  expect(kill).toHaveBeenCalledOnce();
  let closed = false;
  void watcher.closed.then(() => {
    closed = true;
  });
  await Promise.resolve();
  expect(closed).toBe(false);
  callbacks[1]?.(new Error('stopped'), '');
  children[1]?.emit('close');
  await watcher.closed;
  expect(observed).toHaveBeenCalledOnce();
});

it('retries a failed spawn and cancels the pending retry on stop', async () => {
  vi.useFakeTimers();
  fake.execFile.mockImplementation(() => {
    throw new Error('spawn failed');
  });
  const observe = vi.fn<(muted: boolean | undefined) => void>();
  const watcher = startLinuxMuteWatcher('speaker', observe);
  expect(observe).toHaveBeenCalledWith(undefined);
  await vi.advanceTimersByTimeAsync(1000);
  expect(observe).toHaveBeenCalledTimes(2);
  watcher.stop();
  watcher.stop();
  await watcher.closed;
  await vi.advanceTimersByTimeAsync(1000);
  expect(observe).toHaveBeenCalledTimes(2);
});

it('does not schedule another poll when observation synchronously stops it', async () => {
  vi.useFakeTimers();
  let callback: ((error: Error | null, data: string) => void) | undefined;
  const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
  fake.execFile.mockImplementation(
    (file: unknown, args: unknown, options: unknown, result: (error: Error | null, data: string) => void) => {
      void file;
      void args;
      void options;
      callback = result;
      return child;
    },
  );
  fake.parse.mockReturnValue(true);
  const watcher = startLinuxMuteWatcher('speaker', () => {
    watcher.stop();
  });
  callback?.(null, 'dump');
  child.emit('close');
  await watcher.closed;
  expect(vi.getTimerCount()).toBe(0);
});

it('does not retry a spawn failure when the observer stops the watcher', async () => {
  vi.useFakeTimers();
  fake.execFile.mockImplementation(() => {
    throw new Error('spawn failed');
  });
  let calls = 0;
  const watcher = startLinuxMuteWatcher('speaker', () => {
    calls++;
    if (calls === 2) watcher.stop();
  });
  await vi.advanceTimersByTimeAsync(1000);
  await watcher.closed;
  expect(vi.getTimerCount()).toBe(0);
});

// Node child streams use EventEmitter.
/* oxlint-disable unicorn/prefer-event-target */
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { startMacMuteWatcher } from '../src/macos_mute_watcher';

const fake = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: fake.spawn }));

it('accepts sequenced mute observations and retains ownership until close', async () => {
  const child = new EventEmitter();
  const stdout = new EventEmitter();
  const write = vi.fn<(value: string) => boolean>(() => true);
  const kill = vi.fn();
  const stdin = Object.assign(new EventEmitter(), { write });
  Object.assign(child, { stdout, stdin, kill });
  fake.spawn.mockReturnValue(child);
  const observe = vi.fn<(muted: boolean | undefined) => void>();
  const watcher = startMacMuteWatcher('/verified/helper', 'speaker', observe);
  expect(write.mock.calls[0]?.[0].endsWith(String.fromCodePoint(10))).toBe(true);
  stdout.emit('data', Buffer.from('{"version":1,"sequence":0,"type":"state","muted":true}\n'));
  expect(observe).toHaveBeenCalledWith(true);
  watcher.stop();
  let closed = false;
  void watcher.closed.then(() => {
    closed = true;
  });
  await Promise.resolve();
  expect(closed).toBe(false);
  child.emit('close');
  await watcher.closed;
  expect(kill).not.toHaveBeenCalled();
});

it('contains a broken stdin and ignores frames after invalid input until close', async () => {
  const child = new EventEmitter();
  const stdout = new EventEmitter();
  const stdin = Object.assign(new EventEmitter(), { write: vi.fn() });
  const kill = vi.fn();
  Object.assign(child, { stdout, stdin, kill });
  fake.spawn.mockReturnValue(child);
  const observe = vi.fn<(muted: boolean | undefined) => void>();
  const watcher = startMacMuteWatcher('/verified/helper', 'speaker', observe);
  stdin.emit('error', new Error('closed'));
  stdout.emit('data', Buffer.from('{"version":1,"sequence":0,"type":"state","muted":false}\n'));
  expect(observe.mock.calls).toEqual([[undefined]]);
  expect(kill).toHaveBeenCalledOnce();
  child.emit('close');
  await watcher.closed;
});

it('does not write or arm a deadline after an already closed helper', async () => {
  vi.useFakeTimers();
  try {
    const child = new EventEmitter();
    const stdout = new EventEmitter();
    const write = vi.fn<(value: string) => boolean>(() => true);
    const stdin = Object.assign(new EventEmitter(), { write });
    Object.assign(child, { stdout, stdin, kill: vi.fn() });
    fake.spawn.mockReturnValue(child);
    const watcher = startMacMuteWatcher('/verified/helper', 'speaker', vi.fn<(muted: boolean | undefined) => void>());
    child.emit('close');
    await watcher.closed;
    watcher.stop();
    expect(write).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  Buffer.from('{"version":1,"sequence":0,"type":"state","muted":true,"extra":1}\n'),
  Buffer.from('{"version":1,"sequence":0,"type":"retired"}\n{"version":1,"sequence":1,"type":"state","muted":true}\n'),
  Buffer.from('{"version":1,"sequence":0.5,"type":"state","muted":true}\n'),
  Buffer.from([0xff, 10]),
  Buffer.alloc(4097, 97),
  Buffer.from('[]\n'),
])('rejects malformed, oversized, and out-of-order frames', async (input) => {
  const child = new EventEmitter();
  const stdout = new EventEmitter();
  const stdin = Object.assign(new EventEmitter(), { write: vi.fn() });
  const kill = vi.fn();
  Object.assign(child, { stdout, stdin, kill });
  fake.spawn.mockReturnValue(child);
  const observe = vi.fn<(muted: boolean | undefined) => void>();
  const watcher = startMacMuteWatcher('/verified/helper', 'speaker', observe);
  stdout.emit('data', input);
  expect(kill).toHaveBeenCalledOnce();
  expect(observe).toHaveBeenLastCalledWith(undefined);
  child.emit('close');
  await watcher.closed;
});

it('suppresses late events and bounds an unresponsive stop', async () => {
  vi.useFakeTimers();
  try {
    const child = new EventEmitter();
    const stdout = new EventEmitter();
    const stdin = Object.assign(new EventEmitter(), { write: vi.fn() });
    const kill = vi.fn();
    Object.assign(child, { stdout, stdin, kill });
    fake.spawn.mockReturnValue(child);
    const observe = vi.fn<(muted: boolean | undefined) => void>();
    const watcher = startMacMuteWatcher('/verified/helper', 'speaker', observe);
    stdout.emit('data', Buffer.from('{"version":1,"sequence":0,"type":"state","muted":null}\n'));
    expect(observe).toHaveBeenCalledWith(undefined);
    watcher.stop();
    stdout.emit('data', Buffer.from('{"version":1,"sequence":1,"type":"state","muted":true}\n'));
    stdout.emit('end');
    expect(observe).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5000);
    expect(kill).toHaveBeenCalledOnce();
    child.emit('close');
    await watcher.closed;
    child.emit('error', new Error('late'));
    expect(kill).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it('rejects a partial frame at EOF and rejects overlong UIDs before spawn', async () => {
  const child = new EventEmitter();
  const stdout = new EventEmitter();
  const stdin = Object.assign(new EventEmitter(), { write: vi.fn() });
  const kill = vi.fn();
  Object.assign(child, { stdout, stdin, kill });
  fake.spawn.mockReturnValue(child);
  const observe = vi.fn<(muted: boolean | undefined) => void>();
  const watcher = startMacMuteWatcher('/verified/helper', 'speaker', observe);
  stdout.emit('data', Buffer.from('{"version":1'));
  stdout.emit('end');
  expect(kill).toHaveBeenCalledOnce();
  expect(observe).toHaveBeenCalledWith(undefined);
  child.emit('close');
  await watcher.closed;
  expect(() => startMacMuteWatcher('/verified/helper', 'x'.repeat(513), observe)).toThrow();
});

it('accepts split UTF-8 frames and a failed then retired lifecycle', async () => {
  const child = new EventEmitter();
  const stdout = new EventEmitter();
  const stdin = Object.assign(new EventEmitter(), { write: vi.fn() });
  const kill = vi.fn();
  Object.assign(child, { stdout, stdin, kill });
  fake.spawn.mockReturnValue(child);
  const observe = vi.fn<(muted: boolean | undefined) => void>();
  const watcher = startMacMuteWatcher('/verified/helper', 'speaker', observe);
  const data = Buffer.from(
    '{"version":1,"sequence":0,"type":"state","muted":false}\n{"version":1,"sequence":1,"type":"failed"}\n{"version":1,"sequence":2,"type":"retired"}\n',
  );
  stdout.emit('data', data.subarray(0, 15));
  stdout.emit('data', data.subarray(15));
  expect(observe.mock.calls).toEqual([[false], [undefined]]);
  expect(kill).not.toHaveBeenCalled();
  child.emit('close');
  await watcher.closed;
});

it('contains synchronous write errors and waits for physical close', async () => {
  const child = new EventEmitter();
  const stdout = new EventEmitter();
  const stdin = Object.assign(new EventEmitter(), {
    write: vi.fn(() => {
      throw new Error('EPIPE');
    }),
  });
  const kill = vi.fn();
  Object.assign(child, { stdout, stdin, kill });
  fake.spawn.mockReturnValue(child);
  const observe = vi.fn<(muted: boolean | undefined) => void>();
  const watcher = startMacMuteWatcher('/verified/helper', 'speaker', observe);
  expect(kill).toHaveBeenCalledOnce();
  expect(observe).toHaveBeenCalledWith(undefined);
  child.emit('close');
  await watcher.closed;
});

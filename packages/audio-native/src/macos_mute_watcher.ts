import { spawn } from 'node:child_process';
import type { MuteWatcher } from './output_mute_monitor';

const MAX_LINE = 4096;
const MAX_UID = 512;
const STOP_TIMEOUT_MS = 5000;
const NEWLINE = 10;
const STATE_FIELDS = 4;
const TERMINAL_FIELDS = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Watches an exact CoreAudio UID through the verified bundled helper. */
export function startMacMuteWatcher(binary: string, route: string, observe: (muted: boolean | undefined) => void): MuteWatcher {
  if (route.length === 0 || Buffer.byteLength(route, 'utf8') > MAX_UID) throw new Error('Invalid output route');
  const child = spawn(binary, ['--monitor'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const done = Promise.withResolvers<void>();
  let buffer = Buffer.alloc(0);
  let sequence = 0;
  let stopped = false;
  let closed = false;
  let failed = false;
  let helperFailed = false;
  let retired = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;

  function report(muted: boolean | undefined): void {
    if (stopped) return;
    try {
      observe(muted);
    } catch {
      /* An observer cannot prevent retirement. */
    }
  }
  function fail(): void {
    if (failed || closed) return;
    failed = true;
    report(undefined);
    child.kill();
  }
  function send(type: 'monitor' | 'stop'): void {
    try {
      const frame = type === 'monitor' ? { version: 1, sequence: 0, type, id: route } : { version: 1, sequence: 1, type };
      child.stdin.write(`${JSON.stringify(frame)}\n`);
    } catch {
      fail();
    }
  }
  function receive(line: Buffer): boolean {
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
    } catch {
      return false;
    }
    if (!isRecord(value)) return false;
    const frame = value;
    if (
      retired ||
      frame.version !== 1 ||
      typeof frame.sequence !== 'number' ||
      !Number.isSafeInteger(frame.sequence) ||
      frame.sequence !== sequence
    ) {
      return false;
    }
    if (
      frame.type === 'state' &&
      !helperFailed &&
      Object.keys(frame).length === STATE_FIELDS &&
      (typeof frame.muted === 'boolean' || frame.muted === null)
    ) {
      sequence++;
      report(frame.muted ?? undefined);
      return true;
    }
    if (frame.type === 'failed' && !helperFailed && Object.keys(frame).length === TERMINAL_FIELDS) {
      sequence++;
      helperFailed = true;
      report(undefined);
      return true;
    }
    if (frame.type === 'retired' && Object.keys(frame).length === TERMINAL_FIELDS) {
      sequence++;
      retired = true;
      return true;
    }
    return false;
  }
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.stdout.on('data', (data: Buffer) => {
    if (failed || closed) return;
    let start = 0;
    while (start < data.length) {
      const end = data.indexOf(NEWLINE, start);
      const part = data.subarray(start, end < 0 ? data.length : end);
      if (buffer.length + part.length > MAX_LINE) {
        fail();
        return;
      }
      buffer = Buffer.concat([buffer, part]);
      if (end < 0) break;
      const line = buffer;
      buffer = Buffer.alloc(0);
      if (!receive(line)) {
        fail();
        return;
      }
      start = end + 1;
    }
  });
  child.stdout.on('end', () => {
    if (buffer.length !== 0) fail();
  });
  child.on('error', fail);
  child.on('close', () => {
    if (!failed && (buffer.length !== 0 || (!retired && !stopped))) report(undefined);
    closed = true;
    if (deadline !== undefined) clearTimeout(deadline);
    done.resolve();
  });
  send('monitor');
  return {
    closed: done.promise,
    stop: () => {
      if (stopped || closed) return;
      stopped = true;
      send('stop');
      deadline = setTimeout(() => {
        child.kill();
      }, STOP_TIMEOUT_MS);
    },
  };
}

import { execFile, type ChildProcess } from 'node:child_process';
import type { MuteWatcher } from './output_mute_monitor';
import { outputMuteFromDump } from './linux_output_mute';

const POLL_MS = 1000;
const TIMEOUT_MS = 5000;
const MAX_DUMP = 1_048_576;

/** Polls the exact PipeWire output, retaining each process until its close callback. */
export function startLinuxMuteWatcher(route: string, observe: (muted: boolean | undefined) => void): MuteWatcher {
  const done = Promise.withResolvers<void>();
  let child: ChildProcess | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function poll(): void {
    if (stopped) return;
    try {
      let result: boolean | undefined;
      const subprocess = execFile(
        'pw-dump',
        [],
        { timeout: TIMEOUT_MS, maxBuffer: MAX_DUMP, env: { ...process.env, LC_ALL: 'C' } },
        (error, output) => {
          result = error === null ? outputMuteFromDump(output, route) : undefined;
        },
      );
      child = subprocess;
      subprocess.on('close', () => {
        child = undefined;
        if (stopped) {
          done.resolve();
          return;
        }
        observe(result);
        if (!stopped) timer = setTimeout(poll, POLL_MS);
      });
    } catch {
      observe(undefined);
      if (!stopped) timer = setTimeout(poll, POLL_MS);
    }
  }
  poll();
  return {
    closed: done.promise,
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      if (child === undefined) done.resolve();
      else child.kill();
    },
  };
}

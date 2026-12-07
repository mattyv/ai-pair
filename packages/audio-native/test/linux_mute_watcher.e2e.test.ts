import { access, chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { startLinuxMuteWatcher } from '../src/linux_mute_watcher';

it('reaps a real pending pw-dump process before its watcher closes', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ai-pair-mute-'));
  const previousPath = process.env.PATH;
  let watcher: ReturnType<typeof startLinuxMuteWatcher> | undefined;
  try {
    const binary = path.join(directory, 'pw-dump');
    await writeFile(binary, '#!/bin/sh\nprintf started > "$0.started"\nexec /bin/sleep 30\n');
    await chmod(binary, 0o755);
    process.env.PATH = directory;
    const observed = vi.fn<(muted: boolean | undefined) => void>();
    watcher = startLinuxMuteWatcher('speaker', observed);
    await vi.waitFor(async () => {
      await access(`${binary}.started`);
    });
    watcher.stop();
    await watcher.closed;
    expect(observed).not.toHaveBeenCalled();
  } finally {
    watcher?.stop();
    await watcher?.closed;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(directory, { recursive: true, force: true });
  }
});

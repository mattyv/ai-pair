import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeOutputDriver } from '../src/speech_native_output';
import { openSpeechLock } from '../src/speech_lock';

/** Waits for a real child-process state change. */
async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  throw new Error('Timed out waiting for child process');
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.skipIf(process.platform !== 'linux')('native speech lock across processes', () => {
  it('rejects real symlinks and does not truncate an existing lock record', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-pair-lock-files-'));
    const dir = path.join(temp, 'mcp-tts');
    const lock = path.join(dir, 'speech.lock');
    vi.stubEnv('XDG_CACHE_HOME', temp);
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      const target = path.join(temp, 'target');
      fs.writeFileSync(target, 'existing record', { mode: 0o600 });
      fs.symlinkSync(target, lock);
      expect(() => openSpeechLock()).toThrow();
      expect(fs.readFileSync(target, 'utf8')).toBe('existing record');
      fs.unlinkSync(lock);
      fs.writeFileSync(lock, 'existing record', { mode: 0o600 });
      const fd = openSpeechLock();
      fs.closeSync(fd);
      expect(fs.readFileSync(lock, 'utf8')).toBe('existing record');
      fs.chmodSync(dir, 0o755);
      expect(() => openSpeechLock()).toThrow();
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it('waits for the shared lock, retains it while paused, and releases it on stop', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-pair-speech-lock-'));
    const bin = path.join(temp, 'bin');
    const dir = path.join(temp, 'mcp-tts');
    const lock = path.join(dir, 'speech.lock');
    fs.mkdirSync(bin);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(lock, '', { mode: 0o600 });
    fs.writeFileSync(
      path.join(bin, 'pw-play'),
      '#!/bin/sh\nprintf "stream state changed paused -> streaming\\n" >&2\ncat >/dev/null\nexec sleep 60\n',
      { mode: 0o755 },
    );
    vi.stubEnv('XDG_CACHE_HOME', temp);
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH ?? ''}`);
    const holder = spawn('flock', ['--exclusive', '--no-fork', lock, 'sleep', '60'], { stdio: 'ignore' });
    const driver = new NativeOutputDriver();
    const events: string[] = [];
    try {
      await until(() => spawnSync('flock', ['--exclusive', '--nonblock', lock, 'true']).status !== 0);
      expect(
        driver.play('sink', new Uint8Array(44), (event) => {
          events.push(event);
        }),
      ).toBe(true);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 150);
      });
      expect(events).toEqual([]);
      holder.kill('SIGKILL');
      await until(() => events.includes('started'));
      driver.control('pause');
      expect(spawnSync('flock', ['--exclusive', '--nonblock', lock, 'true']).status).not.toBe(0);
      driver.control('stop');
      await until(() => driver.available());
      expect(spawnSync('flock', ['--exclusive', '--nonblock', lock, 'true']).status).toBe(0);
    } finally {
      holder.kill('SIGKILL');
      driver.control('stop');
      await until(() => driver.available());
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
  it('retires a canceled waiter without a late player, and releases the lock on normal completion', async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-pair-speech-cancel-'));
    const bin = path.join(temp, 'bin');
    const dir = path.join(temp, 'mcp-tts');
    const lock = path.join(dir, 'speech.lock');
    const marker = path.join(temp, 'player-started');
    fs.mkdirSync(bin);
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(lock, '', { mode: 0o600 });
    fs.writeFileSync(
      path.join(bin, 'pw-play'),
      '#!/bin/sh\nprintf "started" > "$AI_PAIR_TEST_PLAYER_MARKER"\nprintf "stream state changed paused -> streaming\\n" >&2\ncat >/dev/null\n',
      { mode: 0o755 },
    );
    vi.stubEnv('XDG_CACHE_HOME', temp);
    vi.stubEnv('AI_PAIR_TEST_PLAYER_MARKER', marker);
    vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH ?? ''}`);
    const holder = spawn('flock', ['--exclusive', '--no-fork', lock, 'sleep', '60'], { stdio: 'ignore' });
    const driver = new NativeOutputDriver();
    const events: string[] = [];
    try {
      await until(() => spawnSync('flock', ['--exclusive', '--nonblock', lock, 'true']).status !== 0);
      expect(
        driver.play('sink', new Uint8Array(44), (event) => {
          events.push(event);
        }),
      ).toBe(true);
      driver.control('stop');
      await until(() => driver.available());
      holder.kill('SIGKILL');
      await until(() => spawnSync('flock', ['--exclusive', '--nonblock', lock, 'true']).status === 0);
      expect(fs.existsSync(marker)).toBe(false);
      expect(events).toEqual([]);
      expect(
        driver.play('sink', new Uint8Array(44), (event) => {
          events.push(event);
        }),
      ).toBe(true);
      await until(() => driver.available());
      expect(events).toEqual(['started', 'ended']);
      expect(spawnSync('flock', ['--exclusive', '--nonblock', lock, 'true']).status).toBe(0);
    } finally {
      holder.kill('SIGKILL');
      driver.control('stop');
      await until(() => driver.available());
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});

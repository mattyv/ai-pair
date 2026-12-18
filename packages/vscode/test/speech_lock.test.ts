import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { openSpeechLock } from '../src/speech_lock';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, mkdirSync: vi.fn(), lstatSync: vi.fn(), openSync: vi.fn(), fstatSync: vi.fn(), closeSync: vi.fn() };
});

beforeEach(() => {
  vi.stubEnv('XDG_CACHE_HOME', '');
  vi.stubEnv('HOME', '/home/test');
  vi.stubEnv('SNAP', '');
  vi.spyOn(process, 'getuid').mockReturnValue(123);
  vi.mocked(fs.lstatSync).mockReturnValue(mock<fs.Stats>({ isDirectory: () => true, uid: 123, mode: 0o700 }));
  vi.mocked(fs.fstatSync).mockReturnValue(mock<fs.Stats>({ isFile: () => true, uid: 123, mode: 0o600 }));
  vi.mocked(fs.openSync).mockReturnValue(17);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('opens the shared cache lock without truncation or symlink following', () => {
  expect(openSpeechLock()).toBe(17);
  const dir = path.join('/home/test', '.cache', 'mcp-tts');
  expect(fs.mkdirSync).toHaveBeenCalledWith(dir, { recursive: true, mode: 0o700 });
  expect(fs.openSync).toHaveBeenCalledWith(
    path.join(dir, 'speech.lock'),
    fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW,
    0o600,
  );
});

it('uses the configured cache root', () => {
  vi.stubEnv('XDG_CACHE_HOME', '/custom/cache');
  expect(openSpeechLock()).toBe(17);
  expect(fs.openSync).toHaveBeenCalledWith('/custom/cache/mcp-tts/speech.lock', expect.any(Number), 0o600);
});

it('rejects unsafe directory or file metadata and closes an unsafe descriptor', () => {
  vi.mocked(fs.lstatSync).mockReturnValueOnce(mock<fs.Stats>({ isDirectory: () => false, uid: 123, mode: 0o700 }));
  expect(() => openSpeechLock()).toThrow();
  vi.mocked(fs.fstatSync).mockReturnValueOnce(mock<fs.Stats>({ isFile: () => true, uid: 123, mode: 0o666 }));
  expect(() => openSpeechLock()).toThrow();
  expect(fs.closeSync).toHaveBeenCalledWith(17);
});

it('rejects a host that cannot verify the current user', () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'getuid');
  Object.defineProperty(process, 'getuid', { value: undefined, configurable: true });
  try {
    expect(() => openSpeechLock()).toThrow();
  } finally {
    if (descriptor !== undefined) Object.defineProperty(process, 'getuid', descriptor);
  }
});

it('rejects directories and files owned by another user or accessible to others', () => {
  for (const directory of [
    mock<fs.Stats>({ isDirectory: () => true, uid: 124, mode: 0o700 }),
    mock<fs.Stats>({ isDirectory: () => true, uid: 123, mode: 0o755 }),
  ]) {
    vi.mocked(fs.lstatSync).mockReturnValueOnce(directory);
    expect(() => openSpeechLock()).toThrow();
  }
  for (const file of [
    mock<fs.Stats>({ isFile: () => false, uid: 123, mode: 0o600 }),
    mock<fs.Stats>({ isFile: () => true, uid: 124, mode: 0o600 }),
  ]) {
    vi.mocked(fs.fstatSync).mockReturnValueOnce(file);
    expect(() => openSpeechLock()).toThrow();
  }
});

it('closes the descriptor if inspection fails', () => {
  vi.mocked(fs.fstatSync).mockImplementationOnce(() => {
    throw new Error('inspection failed');
  });
  expect(() => openSpeechLock()).toThrow('inspection failed');
  expect(fs.closeSync).toHaveBeenCalledWith(17);
});

it('rejects a missing home when no cache root is configured', () => {
  vi.stubEnv('HOME', '');
  expect(() => openSpeechLock()).toThrow();
});

import { expect, it, vi } from 'vitest';
import { createOutputMuteControl } from '../src/output_mute_factory';

const fake = vi.hoisted(() => ({ resolve: vi.fn(), linux: vi.fn(), mac: vi.fn() }));
vi.mock('../src/helper_manifest', () => ({ resolveBundledHelper: fake.resolve }));
vi.mock('../src/linux_mute_watcher', () => ({ startLinuxMuteWatcher: fake.linux }));
vi.mock('../src/macos_mute_watcher', () => ({ startMacMuteWatcher: fake.mac }));

it('selects a local Linux watcher', async () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' });
  try {
    const closed = Promise.withResolvers<void>();
    fake.linux.mockImplementation((route: string, observe: (muted: boolean) => void) => {
      expect(route).toBe('speaker');
      observe(false);
      return { closed: closed.promise, stop: vi.fn<() => void>() };
    });
    const changed = vi.fn<(muted: boolean) => void>();
    const control = await createOutputMuteControl('/extension', changed);
    expect(control).toBeDefined();
    await control?.select('speaker');
    expect(changed).toHaveBeenCalledWith(false);
    closed.resolve();
    await control?.dispose();
  } finally {
    if (original !== undefined) Object.defineProperty(process, 'platform', original);
  }
});

it('uses only a verified macOS helper and forwards its observations', async () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' });
  try {
    fake.resolve.mockResolvedValueOnce(undefined).mockResolvedValueOnce('/verified/helper');
    expect(await createOutputMuteControl('/extension', vi.fn<(muted: boolean) => void>())).toBeUndefined();
    const closed = Promise.withResolvers<void>();
    fake.mac.mockImplementation((binary: string, route: string, observe: (muted: boolean) => void) => {
      expect(binary).toBe('/verified/helper');
      expect(route).toBe('device');
      observe(true);
      return { closed: closed.promise, stop: vi.fn<() => void>() };
    });
    const changed = vi.fn<(muted: boolean) => void>();
    const control = await createOutputMuteControl('/extension', changed);
    await control?.select('device');
    expect(changed).toHaveBeenCalledWith(true);
    closed.resolve();
    await control?.dispose();
  } finally {
    if (original !== undefined) Object.defineProperty(process, 'platform', original);
    vi.clearAllMocks();
  }
});

it('does not create a monitor on unsupported platforms', async () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
  try {
    expect(await createOutputMuteControl('/extension', vi.fn<(muted: boolean) => void>())).toBeUndefined();
  } finally {
    if (original !== undefined) Object.defineProperty(process, 'platform', original);
  }
});

import { describe, expect, it, vi } from 'vitest';
import { SpeechOutputRouter } from '../src/speech_output_router';
import type { OutputChoice } from '../src/speech_output_types';

const native: OutputChoice = { kind: 'native', backend: 'pipewire', name: 'sink_a' };

describe('SpeechOutputRouter', () => {
  it('refuses an unavailable saved device before synthesis without falling back', async () => {
    const browser = { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() };
    const driver = { available: vi.fn(() => true), play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>() };
    const router = new SpeechOutputRouter({
      driver,
      discover: () => Promise.resolve({ supported: false, devices: [] }),
      choice: () => native,
      defaultOutput: browser,
      currentPage: () => 7,
      audioEvent: vi.fn<(...args: unknown[]) => void>(),
    });
    expect(await router.prepare(1)).toBe(false);
    expect(router.play(1, new Uint8Array(44), 1000)).toBeUndefined();
    expect(browser.play).not.toHaveBeenCalled();
    expect(driver.play).not.toHaveBeenCalled();
  });

  it('invalidates pending discovery even if the same device is reselected', async () => {
    let resolve!: (value: { supported: boolean; devices: never[] }) => void;
    function discover(): Promise<{ supported: boolean; devices: never[] }> {
      return new Promise((done) => {
        resolve = done;
      });
    }
    const router = new SpeechOutputRouter({
      driver: { available: vi.fn(() => true), play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>() },
      discover,
      choice: () => native,
      defaultOutput: { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
      currentPage: () => 7,
      audioEvent: vi.fn<(...args: unknown[]) => void>(),
    });
    const pending = router.prepare(1);
    router.invalidate();
    resolve({ supported: true, devices: [] });
    expect(await pending).toBe(false);
  });
});

it('does not let an older prepare replace a newer reservation', async () => {
  const first = Promise.withResolvers<{
    supported: boolean;
    devices: Array<{ choice: Extract<OutputChoice, { kind: 'native' }>; label: string; available: boolean }>;
  }>();
  const second = Promise.withResolvers<typeof first.promise extends Promise<infer T> ? T : never>();
  const discover = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const driver = { available: vi.fn(() => true), play: vi.fn(() => true), control: vi.fn<(...args: unknown[]) => void>() };
  const browser = { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() };
  const router = new SpeechOutputRouter({
    driver,
    discover,
    choice: () => native,
    defaultOutput: browser,
    currentPage: () => 7,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  const a = router.prepare(1);
  const b = router.prepare(2);
  const catalog = { supported: true, devices: [{ choice: native, label: 'A', available: true }] };
  second.resolve(catalog);
  expect(await b).toBe(true);
  first.resolve(catalog);
  expect(await a).toBe(false);
  expect(router.play(2, new Uint8Array(44), 1000)).toBe(7);
  expect(browser.play).not.toHaveBeenCalled();
});

it('a stale play cannot consume a newer reserved route', async () => {
  const driver = { available: vi.fn(() => true), play: vi.fn(() => true), control: vi.fn<(...args: unknown[]) => void>() };
  const router = new SpeechOutputRouter({
    driver,
    discover: () => Promise.resolve({ supported: true, devices: [{ choice: native, label: 'A', available: true }] }),
    choice: () => native,
    defaultOutput: { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
    currentPage: () => 7,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  expect(await router.prepare(2)).toBe(true);
  expect(router.play(1, new Uint8Array(44), 1000)).toBeUndefined();
  expect(router.play(2, new Uint8Array(44), 1000)).toBe(7);
});

it('uses the browser only for an explicitly reserved default route', async () => {
  const browser = {
    play: vi.fn(() => 3),
    control: vi.fn<(...args: unknown[]) => void>(),
    status: vi.fn<(...args: unknown[]) => void>(),
    localDiagnostic: vi.fn<(...args: unknown[]) => void>(),
  };
  const driver = { available: vi.fn(() => true), play: vi.fn(() => true), control: vi.fn<(...args: unknown[]) => void>() };
  const discover = vi.fn();
  const router = new SpeechOutputRouter({
    driver,
    discover,
    choice: () => ({ kind: 'default' }),
    defaultOutput: browser,
    currentPage: () => 3,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  expect(await router.prepare(9)).toBe(true);
  expect(discover).not.toHaveBeenCalled();
  expect(router.play(9, new Uint8Array(44), 1000)).toBe(3);
  router.control(9, 3, 'pause');
  router.status(9, 'speaking');
  router.localDiagnostic?.('ready');
  expect(browser.control).toHaveBeenCalledWith(9, 3, 'pause');
  expect(browser.status).toHaveBeenCalledWith(9, 'speaking', undefined);
  expect(browser.localDiagnostic).toHaveBeenCalledWith('ready', undefined);
  expect(driver.play).not.toHaveBeenCalled();
});

it('rejects failed discovery, a missing or unavailable device, and a changed epoch', async () => {
  const pending = Promise.withResolvers<{
    supported: boolean;
    devices: Array<{ choice: Extract<OutputChoice, { kind: 'native' }>; label: string; available: boolean }>;
  }>();
  const discover = vi
    .fn()
    .mockRejectedValueOnce(new Error('private'))
    .mockResolvedValueOnce({ supported: true, devices: [] })
    .mockResolvedValueOnce({ supported: true, devices: [{ choice: native, label: 'A', available: false }] })
    .mockReturnValueOnce(pending.promise);
  const browser = { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() };
  const driver = { available: vi.fn(() => true), play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>() };
  const router = new SpeechOutputRouter({
    driver,
    discover,
    choice: () => native,
    defaultOutput: browser,
    currentPage: () => 7,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  expect(await router.prepare(1)).toBe(false);
  expect(await router.prepare(2)).toBe(false);
  expect(await router.prepare(3)).toBe(false);
  const last = router.prepare(4);
  router.invalidate();
  pending.resolve({ supported: true, devices: [{ choice: native, label: 'A', available: true }] });
  expect(await last).toBe(false);
  expect(browser.play).not.toHaveBeenCalled();
  expect(driver.play).not.toHaveBeenCalled();
});

it('requires a ready page and an accepted native process, without browser fallback', async () => {
  const browser = { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() };
  const driver = { available: vi.fn(() => true), play: vi.fn(() => false), control: vi.fn<(...args: unknown[]) => void>() };
  const currentPage = vi.fn<() => number | undefined>().mockReturnValueOnce(undefined).mockReturnValue(7);
  const router = new SpeechOutputRouter({
    driver,
    discover: () => Promise.resolve({ supported: true, devices: [{ choice: native, label: 'A', available: true }] }),
    choice: () => native,
    defaultOutput: browser,
    currentPage,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  expect(await router.prepare(1)).toBe(true);
  expect(router.play(1, new Uint8Array(44), 1000)).toBeUndefined();
  expect(driver.play).not.toHaveBeenCalled();
  expect(await router.prepare(2)).toBe(true);
  expect(router.play(2, new Uint8Array(44), 1000)).toBeUndefined();
  expect(browser.play).not.toHaveBeenCalled();
});

it('routes native control and defers owned events; stop rejects late callbacks', async () => {
  const browser = { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() };
  const driver = {
    available: vi.fn(() => true),
    play: vi.fn<(name: string, wav: Uint8Array, event: (kind: 'started' | 'ended' | 'failed') => void) => boolean>(() => true),
    control: vi.fn<(...args: unknown[]) => void>(),
  };
  const audioEvent = vi.fn<(...args: unknown[]) => void>();
  const router = new SpeechOutputRouter({
    driver,
    discover: () => Promise.resolve({ supported: true, devices: [{ choice: native, label: 'A', available: true }] }),
    choice: () => native,
    defaultOutput: browser,
    currentPage: () => 7,
    audioEvent,
  });
  expect(await router.prepare(1)).toBe(true);
  expect(router.play(1, new Uint8Array(44), 1000)).toBe(7);
  const callback = driver.play.mock.calls[0]?.[2];
  if (callback === undefined) throw new Error('Missing native callback');
  callback('started');
  expect(audioEvent).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(audioEvent).toHaveBeenCalledWith({ id: 1, pageId: 7, event: 'started' });
  router.control(1, 7, 'pause');
  router.control(1, 7, 'resume');
  router.control(1, 7, 'stop');
  expect(driver.control.mock.calls).toEqual([['pause'], ['resume'], ['stop']]);
  callback('ended');
  await Promise.resolve();
  expect(audioEvent).toHaveBeenCalledTimes(1);
});

it('forwards natural native completion once and invalidates an active route', async () => {
  const driver = {
    available: vi.fn(() => true),
    play: vi.fn<(name: string, wav: Uint8Array, event: (kind: 'started' | 'ended' | 'failed') => void) => boolean>(() => true),
    control: vi.fn<(...args: unknown[]) => void>(),
  };
  const audioEvent = vi.fn<(...args: unknown[]) => void>();
  const router = new SpeechOutputRouter({
    driver,
    discover: () => Promise.resolve({ supported: true, devices: [{ choice: native, label: 'A', available: true }] }),
    choice: () => native,
    defaultOutput: { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
    currentPage: () => 7,
    audioEvent,
  });
  expect(await router.prepare(1)).toBe(true);
  expect(router.play(1, new Uint8Array(44), 1000)).toBe(7);
  const first = driver.play.mock.calls[0]?.[2];
  if (first === undefined) throw new Error('Missing callback');
  first('ended');
  await Promise.resolve();
  first('failed');
  await Promise.resolve();
  expect(audioEvent.mock.calls).toEqual([[{ id: 1, pageId: 7, event: 'ended' }]]);
  expect(await router.prepare(2)).toBe(true);
  expect(router.play(2, new Uint8Array(44), 1000)).toBe(7);
  const second = driver.play.mock.calls[1]?.[2];
  if (second === undefined) throw new Error('Missing callback');
  router.invalidate();
  expect(driver.control).toHaveBeenCalledWith('stop');
  second('ended');
  await Promise.resolve();
  expect(audioEvent).toHaveBeenCalledTimes(1);
});

it('blocks default synthesis and playback while a canceled native child is retiring', async () => {
  const browser = { play: vi.fn(() => 3), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() };
  const driver = { available: vi.fn(() => true), play: vi.fn(() => true), control: vi.fn<(...args: unknown[]) => void>() };
  let choice: OutputChoice = native;
  const router = new SpeechOutputRouter({
    driver,
    discover: () => Promise.resolve({ supported: true, devices: [{ choice: native, label: 'A', available: true }] }),
    choice: () => choice,
    defaultOutput: browser,
    currentPage: () => 3,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  expect(await router.prepare(1)).toBe(true);
  expect(router.play(1, new Uint8Array(44), 1000)).toBe(3);
  driver.available.mockReturnValue(false);
  router.invalidate();
  choice = { kind: 'default' };
  expect(await router.prepare(2)).toBe(false);
  expect(router.play(2, new Uint8Array(44), 1000)).toBeUndefined();
  expect(browser.play).not.toHaveBeenCalled();
  driver.available.mockReturnValue(true);
  expect(await router.prepare(3)).toBe(true);
  expect(router.play(3, new Uint8Array(44), 1000)).toBe(3);
});

it('rechecks native ownership before playing a prepared default route', async () => {
  const browser = { play: vi.fn(() => 3), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() };
  const driver = { available: vi.fn(() => true), play: vi.fn(() => true), control: vi.fn<(...args: unknown[]) => void>() };
  const router = new SpeechOutputRouter({
    driver,
    discover: () => Promise.resolve({ supported: false, devices: [] }),
    choice: () => ({ kind: 'default' }),
    defaultOutput: browser,
    currentPage: () => 3,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  expect(await router.prepare(1)).toBe(true);
  driver.available.mockReturnValue(false);
  expect(router.play(1, new Uint8Array(44), 1000)).toBeUndefined();
  expect(browser.play).not.toHaveBeenCalled();
});

it('rejects admission if a native child becomes owned during discovery', async () => {
  const pending = Promise.withResolvers<{
    supported: boolean;
    devices: Array<{ choice: Extract<OutputChoice, { kind: 'native' }>; label: string; available: boolean }>;
  }>();
  const driver = { available: vi.fn(() => true), play: vi.fn(() => true), control: vi.fn<(...args: unknown[]) => void>() };
  const browser = { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() };
  const router = new SpeechOutputRouter({
    driver,
    discover: () => pending.promise,
    choice: () => native,
    defaultOutput: browser,
    currentPage: () => 3,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  const result = router.prepare(1);
  driver.available.mockReturnValue(false);
  pending.resolve({ supported: true, devices: [{ choice: native, label: 'A', available: true }] });
  expect(await result).toBe(false);
  expect(router.play(1, new Uint8Array(44), 1000)).toBeUndefined();
  expect(browser.play).not.toHaveBeenCalled();
  expect(driver.play).not.toHaveBeenCalled();
});

it('blocks native admission until the matching browser stop is acknowledged', async () => {
  const browser = { play: vi.fn(() => 3), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() };
  const driver = { available: vi.fn(() => true), play: vi.fn(() => true), control: vi.fn<(...args: unknown[]) => void>() };
  const discover = vi.fn(() => Promise.resolve({ supported: true, devices: [{ choice: native, label: 'A', available: true }] }));
  let choice: OutputChoice = { kind: 'default' };
  const router = new SpeechOutputRouter({
    driver,
    discover,
    choice: () => choice,
    defaultOutput: browser,
    currentPage: () => 3,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  expect(await router.prepare(1)).toBe(true);
  expect(router.play(1, new Uint8Array(44), 1000)).toBe(3);
  router.control(1, 3, 'stop');
  router.invalidate();
  choice = native;
  expect(await router.prepare(2)).toBe(false);
  expect(discover).not.toHaveBeenCalled();
  router.browserRetired(2, 3);
  router.browserRetired(1, 4);
  expect(await router.prepare(3)).toBe(false);
  router.browserRetired(1, 3);
  expect(await router.prepare(4)).toBe(true);
  expect(router.play(4, new Uint8Array(44), 1000)).toBe(3);
});

it('only a requested stop or closure of the same page retires browser ownership', async () => {
  const browser = { play: vi.fn(() => 3), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() };
  const driver = { available: vi.fn(() => true), play: vi.fn(() => true), control: vi.fn<(...args: unknown[]) => void>() };
  let choice: OutputChoice = { kind: 'default' };
  const router = new SpeechOutputRouter({
    driver,
    discover: () => Promise.resolve({ supported: true, devices: [{ choice: native, label: 'A', available: true }] }),
    choice: () => choice,
    defaultOutput: browser,
    currentPage: () => 3,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  expect(await router.prepare(1)).toBe(true);
  expect(router.play(1, new Uint8Array(44), 1000)).toBe(3);
  choice = native;
  router.browserRetired(1, 3);
  router.pageClosed(4);
  expect(await router.prepare(2)).toBe(false);
  router.pageClosed(3);
  expect(await router.prepare(3)).toBe(true);
});

it('does not retain browser ownership when a page rejects playback', async () => {
  const browser = {
    play: vi.fn(() => undefined),
    control: vi.fn<(...args: unknown[]) => void>(),
    status: vi.fn<(...args: unknown[]) => void>(),
  };
  const driver = { available: vi.fn(() => true), play: vi.fn(() => true), control: vi.fn<(...args: unknown[]) => void>() };
  const router = new SpeechOutputRouter({
    driver,
    discover: () => Promise.resolve({ supported: false, devices: [] }),
    choice: () => ({ kind: 'default' }),
    defaultOutput: browser,
    currentPage: () => undefined,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  expect(await router.prepare(1)).toBe(true);
  expect(router.play(1, new Uint8Array(44), 1000)).toBeUndefined();
  expect(await router.prepare(2)).toBe(true);
});

/** Builds a router whose default choice can play through a system driver. */
function systemHarness(supported: boolean | Promise<boolean>) {
  const browser = { play: vi.fn(() => 3), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() };
  const driver = { available: vi.fn(() => true), play: vi.fn(() => true), control: vi.fn<(...args: unknown[]) => void>() };
  const system = {
    supported: vi.fn(() => Promise.resolve(supported)),
    prepare: vi.fn<(event: (kind: 'started' | 'ended' | 'failed') => void) => Promise<string | undefined>>(() =>
      Promise.resolve('default-uid'),
    ),
    playPrepared: vi.fn(() => true),
    available: vi.fn(() => true),
    play: vi.fn<(name: string, wav: Uint8Array, event: (kind: 'started' | 'ended' | 'failed') => void) => boolean>(() => true),
    control: vi.fn<(action: 'pause' | 'resume' | 'stop') => void>(),
  };
  const audioEvent = vi.fn<(...args: unknown[]) => void>();
  const router = new SpeechOutputRouter({
    driver,
    system,
    discover: vi.fn(),
    choice: () => ({ kind: 'default' }),
    defaultOutput: browser,
    currentPage: () => 7,
    audioEvent,
  });
  return { browser, driver, system, audioEvent, router };
}

describe('the system default through a verified helper (#82)', () => {
  it('NativeDefault: plays the default through the helper, never the browser, and controls only that job', async () => {
    const h = systemHarness(true);
    expect(await h.router.prepare(1)).toBe(true);
    expect(h.router.play(1, new Uint8Array(44), 1000)).toBe(7);
    expect(h.browser.play).not.toHaveBeenCalled();
    expect(h.driver.play).not.toHaveBeenCalled();
    expect(h.system.playPrepared).toHaveBeenCalledWith(expect.any(Uint8Array));
    const event = h.system.prepare.mock.calls[0]?.[0];
    event?.('started');
    await Promise.resolve();
    expect(h.audioEvent).toHaveBeenCalledWith({ id: 1, pageId: 7, event: 'started' });
    h.router.control(1, 7, 'pause');
    expect(h.system.control).toHaveBeenCalledWith('pause');
    h.router.invalidate();
    expect(h.system.control).toHaveBeenCalledWith('stop');
    expect(h.driver.control).not.toHaveBeenCalled();
  });

  it('HelperRoute: falls back to the browser only when the helper is not supported', async () => {
    const h = systemHarness(false);
    expect(await h.router.prepare(1)).toBe(true);
    expect(h.router.play(1, new Uint8Array(44), 1000)).toBe(3);
    expect(h.system.play).not.toHaveBeenCalled();
  });

  it('HelperRoute and NativeDefault: decides each line at admission, so a lost PipeWire default sink sends the next line to the browser (#84)', async () => {
    const h = systemHarness(true);
    expect(await h.router.prepare(1)).toBe(true);
    expect(h.router.play(1, new Uint8Array(44), 1000)).toBe(7);
    h.system.prepare.mock.calls[0]?.[0]('ended');
    await Promise.resolve();
    h.system.supported.mockResolvedValue(false);
    expect(await h.router.prepare(2)).toBe(true);
    expect(h.router.play(2, new Uint8Array(44), 1000)).toBe(3);
    expect(h.system.playPrepared).toHaveBeenCalledOnce();
    expect(h.browser.play).toHaveBeenCalledOnce();
    expect(h.system.supported).toHaveBeenCalledTimes(2);
  });

  it('NoOverlap: refuses any route while the helper still owns a job', async () => {
    const h = systemHarness(true);
    h.system.available.mockReturnValue(false);
    expect(await h.router.prepare(1)).toBe(false);
    expect(h.router.idle()).toBe(false);
  });

  it('drops a reservation when a newer request or a busy driver appears while support is checked', async () => {
    const support = Promise.withResolvers<boolean>();
    const h = systemHarness(support.promise);
    const first = h.router.prepare(1);
    h.router.invalidate();
    support.resolve(true);
    expect(await first).toBe(false);
    const late = systemHarness(true);
    const pending = late.router.prepare(2);
    late.system.available.mockReturnValue(false);
    expect(await pending).toBe(false);
  });

  it('refuses playback when the system driver rejects the job', async () => {
    const h = systemHarness(true);
    h.system.playPrepared.mockReturnValue(false);
    expect(await h.router.prepare(1)).toBe(true);
    expect(h.router.play(1, new Uint8Array(44), 1000)).toBeUndefined();
  });
});

it('monitors the admitted system route before playing the same reservation', async () => {
  const monitor = vi.fn(() => Promise.resolve());
  const system = {
    supported: vi.fn(() => Promise.resolve(true)),
    available: vi.fn(() => false),
    prepare: vi.fn(() => Promise.resolve('captured-output')),
    playPrepared: vi.fn(() => true),
    play: vi.fn(() => true),
    control: vi.fn<(...args: unknown[]) => void>(),
  };
  system.available.mockReturnValueOnce(true).mockReturnValueOnce(true);
  const router = new SpeechOutputRouter({
    driver: { available: () => true, play: () => true, control: vi.fn<(...args: unknown[]) => void>() },
    system,
    monitor,
    discover: vi.fn(),
    choice: () => ({ kind: 'default' }),
    defaultOutput: { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
    currentPage: () => 7,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  expect(await router.prepare(1)).toBe(true);
  expect(monitor).toHaveBeenCalledWith('captured-output', 1);
  expect(router.play(1, new Uint8Array(44), 1000)).toBe(7);
  expect(system.playPrepared).toHaveBeenCalledOnce();
  expect(system.play).not.toHaveBeenCalled();
});

it('cancels a system reservation while admission is pending and rejects its late result', async () => {
  const admitted = Promise.withResolvers<string | undefined>();
  const system = {
    supported: vi.fn(() => Promise.resolve(true)),
    available: vi.fn(() => true),
    prepare: vi.fn(() => admitted.promise),
    playPrepared: vi.fn(() => true),
    play: vi.fn(() => true),
    control: vi.fn<(...args: unknown[]) => void>(),
  };
  const monitor = vi.fn(() => Promise.resolve());
  const router = new SpeechOutputRouter({
    driver: { available: () => true, play: () => true, control: vi.fn<(...args: unknown[]) => void>() },
    system,
    monitor,
    discover: vi.fn(),
    choice: () => ({ kind: 'default' }),
    defaultOutput: { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
    currentPage: () => 7,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  const pending = router.prepare(1);
  await Promise.resolve();
  router.invalidate();
  expect(system.control).toHaveBeenCalledWith('stop');
  admitted.resolve('old-output');
  expect(await pending).toBe(false);
  expect(monitor).not.toHaveBeenCalled();
});

it('rejects a late monitor completion after cancellation and forwards pause during admission', async () => {
  const waiting = Promise.withResolvers<void>();
  const system = {
    supported: vi.fn(() => Promise.resolve(true)),
    available: vi.fn(() => true),
    prepare: vi.fn(() => Promise.resolve('captured-output')),
    playPrepared: vi.fn(() => true),
    play: vi.fn(() => true),
    control: vi.fn<(...args: unknown[]) => void>(),
  };
  const monitor = vi.fn(() => waiting.promise);
  const router = new SpeechOutputRouter({
    driver: { available: () => true, play: () => true, control: vi.fn<(...args: unknown[]) => void>() },
    system,
    monitor,
    discover: vi.fn(),
    choice: () => ({ kind: 'default' }),
    defaultOutput: { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
    currentPage: () => 7,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  const pending = router.prepare(1);
  await vi.waitFor(() => {
    expect(monitor).toHaveBeenCalledOnce();
  });
  router.control(1, 7, 'pause');
  expect(system.control).toHaveBeenCalledWith('pause');
  router.invalidate();
  waiting.resolve();
  expect(await pending).toBe(false);
  expect(system.control).toHaveBeenCalledWith('stop');
  expect(router.play(1, new Uint8Array(44), 1000)).toBeUndefined();
});

it('cancels the matching monitored admission without a page and ignores late completion', async () => {
  const waiting = Promise.withResolvers<void>();
  const system = {
    supported: vi.fn(() => Promise.resolve(true)),
    available: vi.fn(() => true),
    prepare: vi.fn(() => Promise.resolve('captured-output')),
    playPrepared: vi.fn(() => true),
    play: vi.fn(() => true),
    control: vi.fn<(...args: unknown[]) => void>(),
  };
  const monitor = vi.fn(() => waiting.promise);
  const router = new SpeechOutputRouter({
    driver: { available: () => true, play: () => true, control: vi.fn<(...args: unknown[]) => void>() },
    system,
    monitor,
    discover: vi.fn(),
    choice: () => ({ kind: 'default' }),
    defaultOutput: { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
    currentPage: () => undefined,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  const pending = router.prepare(1);
  await vi.waitFor(() => {
    expect(monitor).toHaveBeenCalledOnce();
  });
  router.cancel(2);
  expect(system.control).not.toHaveBeenCalled();
  router.cancel(1);
  expect(system.control).toHaveBeenCalledOnce();
  expect(system.control).toHaveBeenCalledWith('stop');
  waiting.resolve();
  expect(await pending).toBe(false);
  expect(router.play(1, new Uint8Array(44), 1000)).toBeUndefined();
});

it('retires a prepared system route when superseded, canceled, or unable to play', async () => {
  const h = systemHarness(true);
  expect(await h.router.prepare(1)).toBe(true);
  h.router.cancel(1);
  expect(h.system.control).toHaveBeenCalledWith('stop');
  expect(h.router.play(1, new Uint8Array(44), 1)).toBeUndefined();
  expect(await h.router.prepare(2)).toBe(true);
  h.router.control(2, 7, 'stop');
  expect(h.router.play(2, new Uint8Array(44), 1)).toBeUndefined();
  expect(await h.router.prepare(3)).toBe(true);
  h.driver.available.mockReturnValue(false);
  expect(h.router.play(3, new Uint8Array(44), 1)).toBeUndefined();
  expect(h.system.control).toHaveBeenCalledTimes(3);
  h.driver.available.mockReturnValue(true);
  expect(await h.router.prepare(4)).toBe(true);
  expect(await h.router.prepare(5)).toBe(true);
  expect(h.system.control).toHaveBeenCalledTimes(4);
});

it('rejects failed system admission and ignores events from an obsolete reservation', async () => {
  const h = systemHarness(true);
  h.system.prepare.mockResolvedValueOnce(undefined);
  expect(await h.router.prepare(1)).toBe(false);
  expect(await h.router.prepare(2)).toBe(true);
  const stale = h.system.prepare.mock.calls[1]?.[0];
  h.router.cancel(2);
  expect(await h.router.prepare(2)).toBe(true);
  expect(h.router.play(2, new Uint8Array(44), 1)).toBe(7);
  stale?.('ended');
  await Promise.resolve();
  expect(h.audioEvent).not.toHaveBeenCalled();
});

it('stops an admitted system route when no page is available', async () => {
  const system = {
    supported: vi.fn(() => Promise.resolve(true)),
    available: vi.fn(() => true),
    prepare: vi.fn(() => Promise.resolve('output')),
    playPrepared: vi.fn(() => true),
    play: vi.fn(() => true),
    control: vi.fn<(...args: unknown[]) => void>(),
  };
  const router = new SpeechOutputRouter({
    driver: { available: () => true, play: () => true, control: vi.fn<(...args: unknown[]) => void>() },
    system,
    discover: vi.fn(),
    choice: () => ({ kind: 'default' }),
    defaultOutput: { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
    currentPage: () => undefined,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  expect(await router.prepare(1)).toBe(true);
  expect(router.play(1, new Uint8Array(44), 1)).toBeUndefined();
  expect(system.control).toHaveBeenCalledWith('stop');
});

it('rejects a monitor failure for either system or explicit routes', async () => {
  const system = {
    supported: vi.fn(() => Promise.resolve(true)),
    available: vi.fn(() => true),
    prepare: vi.fn(() => Promise.resolve('output')),
    playPrepared: vi.fn(() => true),
    play: vi.fn(() => true),
    control: vi.fn<(...args: unknown[]) => void>(),
  };
  let selected: OutputChoice = { kind: 'default' };
  const router = new SpeechOutputRouter({
    driver: { available: () => true, play: () => true, control: vi.fn<(...args: unknown[]) => void>() },
    system,
    monitor: vi.fn(() => Promise.reject(new Error('monitor unavailable'))),
    discover: () => Promise.resolve({ supported: true, devices: [{ choice: native, label: 'A', available: true }] }),
    choice: () => selected,
    defaultOutput: { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
    currentPage: () => 7,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  expect(await router.prepare(1)).toBe(false);
  expect(system.control).toHaveBeenCalledWith('stop');
  selected = native;
  expect(await router.prepare(2)).toBe(false);
});

it('rejects a canceled explicit route after its monitor settles', async () => {
  const waiting = Promise.withResolvers<void>();
  const monitor = vi.fn(() => waiting.promise);
  const router = new SpeechOutputRouter({
    driver: { available: () => true, play: () => true, control: vi.fn<(...args: unknown[]) => void>() },
    monitor,
    discover: () => Promise.resolve({ supported: true, devices: [{ choice: native, label: 'A', available: true }] }),
    choice: () => native,
    defaultOutput: { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
    currentPage: () => 7,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  const pending = router.prepare(1);
  await vi.waitFor(() => {
    expect(monitor).toHaveBeenCalledWith('sink_a', 1);
  });
  router.cancel(1);
  waiting.resolve();
  expect(await pending).toBe(false);
});

it('does not stop a successor when an invalidated monitor rejects late', async () => {
  const waiting = Promise.withResolvers<void>();
  const system = {
    supported: vi.fn(() => Promise.resolve(true)),
    available: vi.fn(() => true),
    prepare: vi.fn(() => Promise.resolve('output')),
    playPrepared: vi.fn(() => true),
    play: vi.fn(() => true),
    control: vi.fn<(...args: unknown[]) => void>(),
  };
  const monitor = vi.fn().mockReturnValueOnce(waiting.promise).mockResolvedValue(undefined);
  const router = new SpeechOutputRouter({
    driver: { available: () => true, play: () => true, control: vi.fn<(...args: unknown[]) => void>() },
    system,
    monitor,
    discover: vi.fn(),
    choice: () => ({ kind: 'default' }),
    defaultOutput: { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
    currentPage: () => 7,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  const old = router.prepare(1);
  await vi.waitFor(() => {
    expect(monitor).toHaveBeenCalledOnce();
  });
  router.cancel(1);
  expect(await router.prepare(2)).toBe(true);
  waiting.reject(new Error('stale monitor failed'));
  expect(await old).toBe(false);
  expect(system.control).toHaveBeenCalledTimes(1);
  expect(router.play(2, new Uint8Array(44), 1)).toBe(7);
});

it('clears the native monitor for browser fallback before reserving playback', async () => {
  const monitor = vi.fn(() => Promise.resolve());
  const router = new SpeechOutputRouter({
    driver: { available: () => true, play: () => true, control: vi.fn<(...args: unknown[]) => void>() },
    monitor,
    discover: vi.fn(),
    choice: () => ({ kind: 'default' }),
    defaultOutput: { play: vi.fn(() => 7), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
    currentPage: () => 7,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  expect(await router.prepare(1)).toBe(true);
  expect(monitor).toHaveBeenCalledWith(undefined, 1);
  expect(router.play(1, new Uint8Array(44), 1)).toBe(7);
});

it('rejects canceled or failed browser monitor clearing', async () => {
  const waiting = Promise.withResolvers<void>();
  const monitor = vi.fn().mockReturnValueOnce(waiting.promise).mockRejectedValueOnce(new Error('clear failed'));
  const router = new SpeechOutputRouter({
    driver: { available: () => true, play: () => true, control: vi.fn<(...args: unknown[]) => void>() },
    monitor,
    discover: vi.fn(),
    choice: () => ({ kind: 'default' }),
    defaultOutput: { play: vi.fn(() => 7), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
    currentPage: () => 7,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  const pending = router.prepare(1);
  router.cancel(1);
  waiting.resolve();
  expect(await pending).toBe(false);
  expect(await router.prepare(2)).toBe(false);
});

it('finishes the matching monitor once on cancellation, without suspending a successor', async () => {
  const finished = vi.fn<(id: number) => void>();
  const router = new SpeechOutputRouter({
    driver: { available: () => true, play: () => true, control: vi.fn<(...args: unknown[]) => void>() },
    discover: () => Promise.resolve({ supported: true, devices: [{ choice: native, label: 'A', available: true }] }),
    choice: () => native,
    defaultOutput: { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
    monitor: () => Promise.resolve(),
    monitorFinished: finished,
    currentPage: () => 7,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  expect(await router.prepare(1)).toBe(true);
  router.cancel(1);
  expect(await router.prepare(2)).toBe(true);
  router.cancel(1);
  expect(finished.mock.calls).toEqual([[1]]);
  router.cancel(2);
  expect(finished.mock.calls).toEqual([[1], [2]]);
});

it('finishes and stops a prepared system reservation when its page closes', async () => {
  const finished = vi.fn<(id: number) => void>();
  const system = {
    supported: vi.fn(() => Promise.resolve(true)),
    available: vi.fn(() => true),
    prepare: vi.fn(() => Promise.resolve('output')),
    playPrepared: vi.fn(() => true),
    play: vi.fn(() => true),
    control: vi.fn<(...args: unknown[]) => void>(),
  };
  const router = new SpeechOutputRouter({
    driver: { available: () => true, play: () => true, control: vi.fn<(...args: unknown[]) => void>() },
    system,
    monitor: () => Promise.resolve(),
    monitorFinished: finished,
    discover: vi.fn(),
    choice: () => ({ kind: 'default' }),
    defaultOutput: { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
    currentPage: () => 7,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  expect(await router.prepare(1)).toBe(true);
  router.pageClosed(7);
  expect(finished).toHaveBeenCalledWith(1);
  expect(system.control).toHaveBeenCalledWith('stop');
  expect(router.play(1, new Uint8Array(44), 1)).toBeUndefined();
});

it('stops active native playback and finishes its monitor only when its page closes', async () => {
  const finished = vi.fn<(id: number) => void>();
  const driver = { available: () => true, play: () => true, control: vi.fn<(...args: unknown[]) => void>() };
  const router = new SpeechOutputRouter({
    driver,
    discover: () => Promise.resolve({ supported: true, devices: [{ choice: native, label: 'A', available: true }] }),
    choice: () => native,
    defaultOutput: { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
    monitor: () => Promise.resolve(),
    monitorFinished: finished,
    currentPage: () => 7,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  expect(await router.prepare(1)).toBe(true);
  expect(router.play(1, new Uint8Array(44), 1)).toBe(7);
  router.pageClosed(8);
  expect(driver.control).not.toHaveBeenCalled();
  expect(finished).not.toHaveBeenCalled();
  router.pageClosed(7);
  expect(driver.control).toHaveBeenCalledWith('stop');
  expect(finished).toHaveBeenCalledWith(1);
});

it.each([native, { kind: 'default' } as const])('ignores a canceled route monitor rejection for $kind', async (choice) => {
  const pendingMonitor = Promise.withResolvers<void>();
  const monitor = vi.fn(() => pendingMonitor.promise);
  const finished = vi.fn<(id: number) => void>();
  const router = new SpeechOutputRouter({
    driver: { available: () => true, play: () => true, control: vi.fn<(...args: unknown[]) => void>() },
    discover: () => Promise.resolve({ supported: true, devices: [{ choice: native, label: 'A', available: true }] }),
    choice: () => choice,
    defaultOutput: { play: vi.fn(), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
    monitor,
    monitorFinished: finished,
    currentPage: () => 7,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
  });
  const preparing = router.prepare(1);
  await vi.waitFor(() => {
    expect(monitor).toHaveBeenCalledOnce();
  });
  router.cancel(1);
  pendingMonitor.reject(new Error('stale monitor'));
  expect(await preparing).toBe(false);
  expect(finished.mock.calls).toEqual([[1]]);
});

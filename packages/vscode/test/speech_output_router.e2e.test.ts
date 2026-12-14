import { expect, it, vi } from 'vitest';
import { OutputMuteControl } from '../../audio-native/src/output_mute_control';
import { OutputMuteMonitor } from '../../audio-native/src/output_mute_monitor';
import { SpeechOutputRouter } from '../src/speech_output_router';
import type { OutputChoice } from '../src/speech_output_types';

it('clears native mute and admits browser playback before the old watcher closes', async () => {
  const closed = Promise.withResolvers<void>();
  const stopped = vi.fn<() => void>();
  let muted = false;
  let control: OutputMuteControl;
  const watcher = new OutputMuteMonitor(
    (route, observe) => {
      void route;
      observe(true);
      return { stop: stopped, closed: closed.promise };
    },
    (value) => {
      control.observe(value);
    },
  );
  control = new OutputMuteControl(watcher, (value) => {
    muted = value;
  });
  const native: OutputChoice = { kind: 'native', backend: 'pipewire', name: 'sink-a' };
  let choice: OutputChoice = native;
  const browser = { play: vi.fn(() => 7), control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() };
  const router = new SpeechOutputRouter({
    driver: { available: () => true, play: () => true, control: vi.fn<(...args: unknown[]) => void>() },
    discover: () => Promise.resolve({ supported: true, devices: [{ choice: native, label: 'A', available: true }] }),
    choice: () => choice,
    defaultOutput: browser,
    currentPage: () => 7,
    audioEvent: vi.fn<(...args: unknown[]) => void>(),
    monitor: async (route) => {
      if (route === undefined) {
        void control.clear();
        return;
      }
      await control.select(route);
    },
  });
  expect(await router.prepare(1)).toBe(true);
  expect(muted).toBe(true);
  router.cancel(1);
  choice = { kind: 'default' };
  expect(await router.prepare(2)).toBe(true);
  expect(muted).toBe(false);
  expect(router.play(2, new Uint8Array(44), 1)).toBe(7);
  expect(browser.play).toHaveBeenCalledOnce();
  await vi.waitFor(() => {
    expect(stopped).toHaveBeenCalledOnce();
  });
  closed.resolve();
  await control.dispose();
});

it('admits a native route after an initial observation times out', async () => {
  vi.useFakeTimers();
  try {
    const closed = Promise.withResolvers<void>();
    let control: OutputMuteControl;
    const watcher = new OutputMuteMonitor(
      () => ({ closed: closed.promise, stop: vi.fn<() => void>() }),
      (value) => {
        control.observe(value);
      },
    );
    const changed = vi.fn<(muted: boolean) => void>();
    control = new OutputMuteControl(watcher, changed);
    const native: OutputChoice = { kind: 'native', backend: 'pipewire', name: 'sink-a' };
    const router = new SpeechOutputRouter({
      driver: { available: () => true, play: () => true, control: vi.fn<(...args: unknown[]) => void>() },
      discover: () => Promise.resolve({ supported: true, devices: [{ choice: native, label: 'A', available: true }] }),
      choice: () => native,
      defaultOutput: { play: () => 7, control: vi.fn<(...args: unknown[]) => void>(), status: vi.fn<(...args: unknown[]) => void>() },
      currentPage: () => 7,
      audioEvent: vi.fn<(...args: unknown[]) => void>(),
      monitor: async (route) => {
        if (route !== undefined) await control.select(route);
      },
    });
    const ready = router.prepare(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await ready).toBe(true);
    expect(changed).toHaveBeenCalledWith(false);
    router.cancel(1);
    closed.resolve();
    await control.dispose();
  } finally {
    vi.useRealTimers();
  }
});

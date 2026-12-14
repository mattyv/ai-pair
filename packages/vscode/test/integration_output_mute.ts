// Composes production speech, router, and mute owners in the VS Code host.
// Watcher, output process, and provider are controlled; activation wiring and hardware are outside this fixture.
import * as assert from 'node:assert/strict';
import { OutputMuteControl } from '../../audio-native/src/output_mute_control';
import { OutputMuteMonitor } from '../../audio-native/src/output_mute_monitor';
import { SpeechOutputRouter } from '../src/speech_output_router';
import { SpeechService, type SpeechAudioEvent } from '../src/speech_service';

/** Waits for an observable asynchronous transition. */
async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, 'mute fixture timed out');
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

/** Exercises mute admission and cancellation without touching physical audio. */
export async function outputMutePaths(): Promise<void> {
  let observed: ((muted: boolean | undefined) => void) | undefined;
  const observations: Array<(muted: boolean | undefined) => void> = [];
  let synthesis = 0;
  let plays = 0;
  const actions: Array<'pause' | 'resume' | 'stop'> = [];
  let callback: ((event: SpeechAudioEvent['event']) => void) | undefined;
  let service: SpeechService;
  let control: OutputMuteControl;
  const monitor = new OutputMuteMonitor(
    (route, observe) => {
      assert.equal(route, 'fixture-output');
      observed = observe;
      observations.push(observe);
      const closed = Promise.withResolvers<void>();
      observe(true);
      return {
        closed: closed.promise,
        stop: () => {
          closed.resolve();
        },
      };
    },
    (muted) => {
      control.observe(muted);
    },
  );
  control = new OutputMuteControl(monitor, (muted) => {
    service.setOutputMuted(muted);
  });
  const choice = { kind: 'native' as const, backend: 'pipewire' as const, name: 'fixture-output' };
  let owner: number | undefined;
  const output = new SpeechOutputRouter({
    driver: {
      available: () => true,
      play: (name, wav, event) => {
        void name;
        void wav;
        plays++;
        callback = event;
        return true;
      },
      control: (action) => {
        actions.push(action);
      },
    },
    discover: () => Promise.resolve({ supported: true, devices: [{ choice, label: 'Fixture', available: true }] }),
    choice: () => choice,
    defaultOutput: { play: () => undefined, control: () => {}, status: () => {} },
    currentPage: () => 7,
    audioEvent: (event) => {
      service.audioEvent(event);
    },
    monitor: async (route, id) => {
      owner = id;
      if (route === undefined) void control.clear();
      else await control.select(route);
    },
    monitorFinished: (id) => {
      if (owner === id) {
        owner = undefined;
        void control.suspend();
      }
    },
  });
  service = new SpeechService({
    runtimeDirectory: '',
    storageDirectory: '',
    localDesktop: true,
    output,
    cloud: {
      synthesize: () => {
        synthesis++;
        return Promise.resolve({ wav: new Uint8Array(44), durationMs: 1000 });
      },
      voices: () => Promise.resolve({ voices: [] }),
    },
    settings: () => ({ enabled: true, provider: 'elevenlabs', elevenLabsVoice: 'fixture', elevenLabsSpeed: 1, voice: '', speed: 1 }),
  });
  try {
    const first = service.speak('Initially muted.');
    await until(() => observed !== undefined);
    assert.equal(synthesis, 0, 'mute must hold synthesis at admission');
    service.pause();
    observed?.(false);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
    assert.equal(plays, 0, 'unmute must retain the manual pause');
    service.resume();
    await until(() => plays === 1);
    callback?.('started');
    await Promise.resolve();
    observed?.(true);
    assert.ok(actions.includes('pause'), 'mute during playback must pause output');
    observed?.(false);
    assert.ok(actions.includes('resume'), 'unmute must resume output');
    callback?.('ended');
    await first;

    observed = undefined;
    const second = service.speak('Cancel while muted.');
    await until(() => observed !== undefined);
    const stale = observations.at(-1);
    assert.ok(stale);
    service.cancel();
    await second;
    stale(true);
    control.setEnabled(false);
    observed = undefined;
    const third = service.speak('Monitoring disabled.');
    await until(() => plays === 2);
    assert.equal(synthesis, 2, 'disabled monitoring must not block synthesis');
    callback?.('started');
    callback?.('ended');
    await third;
    console.log('OutputMute: composed speech honors mute, manual pause, cancellation and opt-out');
  } finally {
    service.cancel();
    await service.dispose();
    await control.dispose();
  }
}

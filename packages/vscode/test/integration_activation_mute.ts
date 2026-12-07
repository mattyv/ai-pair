// Exercises activated Linux host wiring using fixed fake PipeWire commands and a mocked cloud boundary.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Api } from '../src/extension';

/** Waits for the activated host to expose a bounded observable transition. */
async function until(condition: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 8000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 20);
    });
  }
}

/** Verifies mute admission through the activated extension without audio or network. */
export async function activationMutePaths(api: Api, requests: () => number, setSuccess: (value: boolean) => void): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-pair-mute-activation-'));
  const graph = path.join(directory, 'graph.json');
  const release = path.join(directory, 'release');
  const previousPath = process.env.PATH;
  const previousRemote = process.env.PIPEWIRE_REMOTE;
  const previousGraph = process.env.AI_PAIR_MUTE_TEST_GRAPH;
  const previousRelease = process.env.AI_PAIR_MUTE_TEST_RELEASE;
  const configuration = vscode.workspace.getConfiguration('aiPair');
  const previousSetting = configuration.inspect('speech.pauseOnOutputMute')?.globalValue;
  function writeGraph(muted: boolean, volume = 1): void {
    fs.writeFileSync(
      graph,
      JSON.stringify([
        {
          type: 'PipeWire:Interface:Metadata',
          props: { 'metadata.name': 'default' },
          metadata: [{ subject: 0, key: 'default.audio.sink', value: { name: 'fixture-output' } }],
        },
        {
          type: 'PipeWire:Interface:Node',
          info: {
            props: { 'media.class': 'Audio/Sink', 'node.name': 'fixture-output', 'node.description': 'Fixture' },
            params: { Props: [{ mute: muted, channelVolumes: [volume, volume] }] },
          },
        },
      ]),
    );
  }
  function fakeCommand(name: string, body: string): void {
    fs.writeFileSync(path.join(directory, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  }
  try {
    fakeCommand('pw-dump', 'exec /bin/cat "$AI_PAIR_MUTE_TEST_GRAPH"');
    fakeCommand(
      'pw-play',
      'if [ "$1" = "--version" ]; then echo fixture; exit 0; fi; /bin/cat >/dev/null; echo "stream state changed paused -> streaming" >&2; while [ ! -e "$AI_PAIR_MUTE_TEST_RELEASE" ]; do /bin/sleep 0.05; done',
    );
    fakeCommand('setpriv', 'if [ "$1" = "--help" ]; then echo --pdeathsig; exit 0; fi; shift 2; exec "$@"');
    writeGraph(true);
    process.env.PATH = `${directory}${path.delimiter}${previousPath ?? ''}`;
    process.env.PIPEWIRE_REMOTE = '';
    process.env.AI_PAIR_MUTE_TEST_GRAPH = graph;
    process.env.AI_PAIR_MUTE_TEST_RELEASE = release;
    await configuration.update('speech.pauseOnOutputMute', true, vscode.ConfigurationTarget.Global);
    api.panelMessage({ type: 'speechOutputSelect', choice: { kind: 'default' } });
    const previousId = api.speechStatus()?.id ?? 0;
    const before = requests();
    const preview = api.previewSpeech();
    await until(() => (api.speechStatus()?.id ?? 0) > previousId && api.speechStatus()?.state === 'paused', 'muted preview did not pause');
    assert.equal(requests(), before, 'muted admission must not contact the provider');
    writeGraph(false);
    try {
      await until(() => requests() > before, 'unmute did not resume the provider request');
    } catch {
      assert.fail(`unmute did not resume: state=${api.speechStatus()?.state ?? 'missing'}`);
    }
    await preview;
    assert.equal(api.speechStatus()?.state, 'unavailable', 'controlled provider error must settle the preview');
    console.log('OutputMuteActivation: selected muted output holds and resumes the activated legacy preview');

    // A disabled preference must bypass a currently muted output.
    writeGraph(true);
    await configuration.update('speech.pauseOnOutputMute', false, vscode.ConfigurationTarget.Global);
    await until(
      () => vscode.workspace.getConfiguration('aiPair').get('speech.pauseOnOutputMute') === false,
      'mute preference did not disable',
    );
    const disabledId = api.speechStatus()?.id ?? 0;
    const disabledBefore = requests();
    await api.previewSpeech();
    assert.ok((api.speechStatus()?.id ?? 0) > disabledId, 'disabled preview did not start');
    assert.ok(requests() > disabledBefore, 'disabled mute monitoring must admit the provider');
    assert.equal(api.speechStatus()?.state, 'unavailable', 'controlled provider error must settle the disabled preview');

    // A missing native backend selects the browser and allows admission.
    await configuration.update('speech.pauseOnOutputMute', true, vscode.ConfigurationTarget.Global);
    await until(
      () => vscode.workspace.getConfiguration('aiPair').get('speech.pauseOnOutputMute') === true,
      'mute preference did not enable',
    );
    process.env.PIPEWIRE_REMOTE = 'ai-pair-integration-no-audio';
    const browserId = api.speechStatus()?.id ?? 0;
    const browserBefore = requests();
    await api.previewSpeech();
    assert.ok((api.speechStatus()?.id ?? 0) > browserId, 'browser fallback preview did not start');
    assert.ok(requests() > browserBefore, 'browser fallback must admit the provider');
    assert.equal(api.speechStatus()?.state, 'unavailable', 'controlled provider error must settle browser fallback');
    console.log('OutputMuteActivation: disabled monitoring and browser fallback admit speech');

    // A successful provider and inert player exercise live mute pause and resume.
    process.env.PIPEWIRE_REMOTE = '';
    writeGraph(false);
    setSuccess(true);
    const speakingId = api.speechStatus()?.id ?? 0;
    const speakingRequests = requests();
    const speaking = api.previewSpeech();
    try {
      await until(
        () => (api.speechStatus()?.id ?? 0) > speakingId && api.speechStatus()?.state === 'speaking',
        'fake player did not start',
      );
    } catch {
      const status = api.speechStatus();
      assert.fail(`fake player did not start: state=${status?.state ?? 'missing'}, providerCalled=${requests() > speakingRequests}`);
    }
    writeGraph(false, 0);
    await until(() => api.speechStatus()?.state === 'paused', 'zero volume did not pause playback');
    writeGraph(false);
    await until(() => api.speechStatus()?.state === 'speaking', 'unmute did not resume playback');
    fs.writeFileSync(release, 'release');
    await speaking;
    assert.equal(api.speechStatus()?.terminal, 'ended', 'fake playback must retire normally');
    console.log('OutputMuteActivation: live output mute pauses and resumes the activated host');
  } finally {
    try {
      setSuccess(false);
      try {
        fs.writeFileSync(release, 'release');
      } finally {
        try {
          api.panelMessage({ type: 'speechStop' });
        } finally {
          await configuration.update('speech.pauseOnOutputMute', previousSetting, vscode.ConfigurationTarget.Global);
        }
      }
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousRemote === undefined) delete process.env.PIPEWIRE_REMOTE;
      else process.env.PIPEWIRE_REMOTE = previousRemote;
      if (previousGraph === undefined) delete process.env.AI_PAIR_MUTE_TEST_GRAPH;
      else process.env.AI_PAIR_MUTE_TEST_GRAPH = previousGraph;
      if (previousRelease === undefined) delete process.env.AI_PAIR_MUTE_TEST_RELEASE;
      else process.env.AI_PAIR_MUTE_TEST_RELEASE = previousRelease;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
}

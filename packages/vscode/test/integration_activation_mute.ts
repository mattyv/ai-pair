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
export async function activationMutePaths(api: Api, requests: () => number): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-pair-mute-activation-'));
  const graph = path.join(directory, 'graph.json');
  const previousPath = process.env.PATH;
  const previousRemote = process.env.PIPEWIRE_REMOTE;
  const previousGraph = process.env.AI_PAIR_MUTE_TEST_GRAPH;
  const configuration = vscode.workspace.getConfiguration('aiPair');
  const previousSetting = configuration.inspect('speech.pauseOnOutputMute')?.globalValue;
  function writeGraph(muted: boolean): void {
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
            params: { Props: [{ mute: muted, channelVolumes: [1, 1] }] },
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
    fakeCommand('pw-play', 'if [ "$1" = "--version" ]; then echo fixture; exit 0; fi; exit 1');
    fakeCommand('setpriv', 'if [ "$1" = "--help" ]; then echo --pdeathsig; exit 0; fi; exit 1');
    writeGraph(true);
    process.env.PATH = `${directory}${path.delimiter}${previousPath ?? ''}`;
    process.env.PIPEWIRE_REMOTE = '';
    process.env.AI_PAIR_MUTE_TEST_GRAPH = graph;
    await configuration.update('speech.pauseOnOutputMute', true, vscode.ConfigurationTarget.Global);
    api.panelMessage({ type: 'speechOutputSelect', choice: { kind: 'default' } });
    const previousId = api.speechStatus()?.id ?? 0;
    const before = requests();
    const preview = api.previewSpeech();
    await until(() => (api.speechStatus()?.id ?? 0) > previousId && api.speechStatus()?.state === 'paused', 'muted preview did not pause');
    assert.equal(requests(), before, 'muted admission must not contact the provider');
    writeGraph(false);
    await until(() => requests() > before, 'unmute did not resume the provider request');
    await preview;
    assert.equal(api.speechStatus()?.state, 'unavailable', 'controlled provider error must settle the preview');
    console.log('OutputMuteActivation: selected muted output holds and resumes the activated legacy preview');
  } finally {
    try {
      api.panelMessage({ type: 'speechStop' });
      await configuration.update('speech.pauseOnOutputMute', previousSetting, vscode.ConfigurationTarget.Global);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousRemote === undefined) delete process.env.PIPEWIRE_REMOTE;
      else process.env.PIPEWIRE_REMOTE = previousRemote;
      if (previousGraph === undefined) delete process.env.AI_PAIR_MUTE_TEST_GRAPH;
      else process.env.AI_PAIR_MUTE_TEST_GRAPH = previousGraph;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
}

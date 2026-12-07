import { describe, expect, it } from 'vitest';
import { outputMuteFromDump } from '../src/linux_output_mute';

function dump(name: string, properties: Record<string, unknown>): string {
  return JSON.stringify([
    {
      type: 'PipeWire:Interface:Node',
      info: { props: { 'media.class': 'Audio/Sink', 'node.name': name }, params: { Props: [properties] } },
    },
  ]);
}

describe('outputMuteFromDump', () => {
  it('reports the selected output mute and zero volume without reading monitor capture controls', () => {
    expect(outputMuteFromDump(dump('speakers', { mute: true, channelVolumes: [1, 1] }), 'speakers')).toBe(true);
    expect(outputMuteFromDump(dump('speakers', { mute: false, channelVolumes: [0, 0] }), 'speakers')).toBe(true);
    expect(outputMuteFromDump(dump('speakers', { mute: false, channelVolumes: [0, 0.5], monitorMute: true }), 'speakers')).toBe(false);
    expect(outputMuteFromDump(dump('speakers', { mute: false, channelVolumes: [1], softMute: true }), 'speakers')).toBe(true);
    expect(outputMuteFromDump(dump('speakers', { mute: false, channelVolumes: [1], softVolumes: [0] }), 'speakers')).toBe(true);
  });

  it('leaves missing, malformed and unrelated observations unknown', () => {
    expect(outputMuteFromDump('not json', 'speakers')).toBeUndefined();
    expect(outputMuteFromDump(dump('other', { mute: true }), 'speakers')).toBeUndefined();
    expect(outputMuteFromDump(dump('speakers', {}), 'speakers')).toBeUndefined();
    expect(outputMuteFromDump(dump('speakers', { mute: false, softMute: 'invalid', channelVolumes: [1] }), 'speakers')).toBeUndefined();
    expect(outputMuteFromDump('{}', 'speakers')).toBeUndefined();
    expect(outputMuteFromDump(JSON.stringify([{}]), 'speakers')).toBeUndefined();
    expect(
      outputMuteFromDump(
        JSON.stringify([{ type: 'PipeWire:Interface:Node', info: { props: { 'media.class': 'Audio/Sink', 'node.name': 'speakers' } } }]),
        'speakers',
      ),
    ).toBeUndefined();
    expect(
      outputMuteFromDump(
        JSON.stringify([
          {
            type: 'PipeWire:Interface:Node',
            info: { props: { 'media.class': 'Audio/Sink', 'node.name': 'speakers' }, params: { Props: [3] } },
          },
        ]),
        'speakers',
      ),
    ).toBeUndefined();
  });

  it('combines separate playback Props and rejects ambiguous duplicate outputs', () => {
    const node = {
      type: 'PipeWire:Interface:Node',
      info: {
        props: { 'media.class': 'Audio/Sink', 'node.name': 'speakers' },
        params: { Props: [{ mute: false }, { channelVolumes: [0, 0] }] },
      },
    };
    expect(outputMuteFromDump(JSON.stringify([node]), 'speakers')).toBe(true);
    expect(outputMuteFromDump(JSON.stringify([node, node]), 'speakers')).toBeUndefined();
    node.info.params.Props.push({ mute: true });
    expect(outputMuteFromDump(JSON.stringify([node]), 'speakers')).toBeUndefined();
  });
});

/** Identifies a JSON object without trusting the graph's contents. */
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Returns whether the exact PipeWire output is muted, or undefined when unknown. */
export function outputMuteFromDump(text: string, name: string): boolean | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(data)) return undefined;
  let result: boolean | undefined;
  let found = false;
  for (const entry of data as unknown[]) {
    if (!record(entry) || entry.type !== 'PipeWire:Interface:Node' || !record(entry.info) || !record(entry.info.props)) continue;
    if (entry.info.props['media.class'] !== 'Audio/Sink' || entry.info.props['node.name'] !== name) continue;
    if (found) return undefined;
    found = true;
    const params = entry.info.params;
    if (!record(params) || !Array.isArray(params.Props)) return undefined;
    const props: Record<string, unknown> = {};
    for (const item of params.Props as unknown[]) {
      if (!record(item)) return undefined;
      for (const key of ['mute', 'softMute', 'channelVolumes', 'softVolumes']) {
        if (!(key in item)) continue;
        if (key in props && JSON.stringify(props[key]) !== JSON.stringify(item[key])) return undefined;
        props[key] = item[key];
      }
    }
    const volumes = [props.channelVolumes, props.softVolumes].filter((value) => value !== undefined);
    if (
      props.mute === true ||
      props.softMute === true ||
      volumes.some((value) => Array.isArray(value) && value.length > 0 && value.every((volume: unknown) => volume === 0))
    ) {
      result = true;
    } else if (
      props.mute === false &&
      (props.softMute === undefined || props.softMute === false) &&
      volumes.length > 0 &&
      volumes.every(
        (value) =>
          Array.isArray(value) &&
          value.length > 0 &&
          value.every((volume: unknown) => typeof volume === 'number' && Number.isFinite(volume) && volume >= 0),
      )
    ) {
      result = false;
    }
  }
  return result;
}

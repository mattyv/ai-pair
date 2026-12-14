import { resolveBundledHelper } from './helper_manifest';
import { startLinuxMuteWatcher } from './linux_mute_watcher';
import { startMacMuteWatcher } from './macos_mute_watcher';
import { OutputMuteControl } from './output_mute_control';
import { OutputMuteMonitor, type StartMuteWatcher } from './output_mute_monitor';

/** Creates a monitor only for supported local native output backends. */
export async function createOutputMuteControl(root: string, changed: (muted: boolean) => void): Promise<OutputMuteControl | undefined> {
  let start: StartMuteWatcher;
  if (process.platform === 'linux') start = startLinuxMuteWatcher;
  else if (process.platform === 'darwin') {
    const binary = await resolveBundledHelper(root, process.platform, process.arch);
    if (binary === undefined) return undefined;
    start = (route, observe) => startMacMuteWatcher(binary, route, observe);
  } else return undefined;
  let control: OutputMuteControl;
  const monitor = new OutputMuteMonitor(start, (muted) => {
    control.observe(muted);
  });
  control = new OutputMuteControl(monitor, changed);
  return control;
}

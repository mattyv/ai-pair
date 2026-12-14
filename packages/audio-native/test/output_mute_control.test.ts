import { expect, it, vi } from 'vitest';
import { OutputMuteControl } from '../src/output_mute_control';

it('clears only the output hold when disabled and ignores an obsolete initial result', async () => {
  const initial = Promise.withResolvers<boolean | undefined>();
  const watcher = {
    select: vi.fn(() => initial.promise),
    clear: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
  };
  const changed = vi.fn<(muted: boolean) => void>();
  const control = new OutputMuteControl(watcher, changed);
  const pending = control.select('speaker');
  control.setEnabled(false);
  initial.resolve(true);
  await pending;
  expect(changed.mock.calls).toEqual([[false]]);
  await control.dispose();
});

it('LatestWins: does not let an older initial result override a newer stream observation', async () => {
  const initial = Promise.withResolvers<boolean | undefined>();
  const watcher = {
    select: vi.fn(() => initial.promise),
    clear: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
  };
  const changed = vi.fn<(muted: boolean) => void>();
  const control = new OutputMuteControl(watcher, changed);
  const pending = control.select('speaker');
  initial.resolve(false);
  control.observe(true);
  await pending;
  expect(changed.mock.calls).toEqual([[true]]);
  await control.dispose();
});

it('retains a known mute when the same route becomes unknown', async () => {
  const watcher = {
    select: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined),
    clear: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
  };
  const changed = vi.fn<(muted: boolean) => void>();
  const control = new OutputMuteControl(watcher, changed);
  await control.select('speaker');
  await control.select('speaker');
  expect(changed.mock.calls).toEqual([[true]]);
  await control.select('headset');
  expect(changed.mock.calls).toEqual([[true], [false]]);
  await control.dispose();
});

it('clears the output hold when switching to an unobservable browser route', async () => {
  const watcher = {
    select: vi.fn().mockResolvedValue(true),
    clear: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
  };
  const changed = vi.fn<(muted: boolean) => void>();
  const control = new OutputMuteControl(watcher, changed);
  await control.select('speaker');
  await control.clear();
  expect(changed.mock.calls).toEqual([[true], [false]]);
  expect(watcher.clear).toHaveBeenCalledOnce();
  await control.dispose();
});

it('Suspend: suspends observation after a job while retaining its last mute', async () => {
  const watcher = {
    select: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(undefined),
    clear: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
  };
  const changed = vi.fn<(muted: boolean) => void>();
  const control = new OutputMuteControl(watcher, changed);
  await control.select('speaker');
  await control.suspend();
  await control.select('speaker');
  expect(changed.mock.calls).toEqual([[true]]);
  expect(watcher.clear).toHaveBeenCalledOnce();
  await control.dispose();
});

it('does not restart an idle watcher when the setting is re-enabled', async () => {
  const watcher = {
    select: vi.fn().mockResolvedValue(false),
    clear: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
  };
  const control = new OutputMuteControl(watcher, vi.fn<(muted: boolean) => void>());
  await control.select('speaker');
  await control.suspend();
  control.setEnabled(false);
  control.setEnabled(true);
  expect(watcher.select).toHaveBeenCalledOnce();
  await control.dispose();
});

it('retires observation even if the host notification throws', async () => {
  const watcher = {
    select: vi.fn().mockResolvedValue(false),
    clear: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
  };
  const control = new OutputMuteControl(watcher, () => {
    throw new Error('observer');
  });
  control.setEnabled(false);
  expect(watcher.clear).toHaveBeenCalledOnce();
  await control.clear();
  expect(watcher.clear).toHaveBeenCalledTimes(2);
  await control.dispose();
});

it('restarts monitoring when re-enabled during an active unit', async () => {
  const watcher = {
    select: vi.fn().mockResolvedValue(false),
    clear: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
  };
  const changed = vi.fn<(muted: boolean) => void>();
  const control = new OutputMuteControl(watcher, changed);
  control.setEnabled(false);
  await control.select('speaker');
  control.observe(true);
  expect(watcher.select).not.toHaveBeenCalled();
  control.setEnabled(false);
  control.setEnabled(true);
  await vi.waitFor(() => {
    expect(watcher.select).toHaveBeenCalledWith('speaker');
  });
  await control.dispose();
});

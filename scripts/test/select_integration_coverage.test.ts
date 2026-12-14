import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';

vi.mock('node:fs');
import { selectCoverage, validateSources } from '../select_integration_coverage';

it('takes each hosted source from the composed report and legacy sources from native', () => {
  const native = { 'total': {}, '/repo/legacy.ts': { lines: 1 }, '/repo/hosted.ts': { lines: 2 } };
  const coverage = { lines: { pct: 3 }, branches: { pct: 3 }, functions: { pct: 3 } };
  const composed = { 'total': {}, '/repo/hosted.ts': coverage, '/repo/helper.ts': { lines: 4 } };
  expect(selectCoverage(native, composed, ['/repo/hosted.ts'])).toEqual({
    '/repo/legacy.ts': { lines: 1 },
    '/repo/hosted.ts': coverage,
  });
});

it('rejects missing and duplicate selections', () => {
  expect(() => selectCoverage({}, {}, ['/repo/hosted.ts'])).toThrow(/missing/);
  expect(() => selectCoverage({}, { '/repo/hosted.ts': {} }, ['/repo/hosted.ts', '/repo/hosted.ts'])).toThrow(/duplicate/);
});

function readSource(): string {
  return 'current';
}

it('rejects missing, duplicate and changed embedded source content', () => {
  const source = '/repo/hosted.ts';
  expect(() => {
    validateSources({ sources: [source], sourcesContent: ['current'] }, '/bundle.map', [source], readSource);
  }).not.toThrow();
  expect(() => {
    validateSources({ sources: [source], sourcesContent: ['old'] }, '/bundle.map', [source], readSource);
  }).toThrow(/mismatch/);
  expect(() => {
    validateSources({ sources: [], sourcesContent: [] }, '/bundle.map', [source], readSource);
  }).toThrow(/missing/);
  expect(() => {
    validateSources({ sources: [source, source], sourcesContent: ['current', 'current'] }, '/bundle.map', [source], readSource);
  }).toThrow(/duplicate/);
});

function report(pct: number): object {
  return { lines: { pct }, branches: { pct }, functions: { pct } };
}

it('selects the composed metric even when native is higher and rejects malformed metrics', () => {
  expect(selectCoverage({ '/hosted.ts': report(100) }, { '/hosted.ts': report(80) }, ['/hosted.ts'])).toEqual({ '/hosted.ts': report(80) });
  expect(() => selectCoverage({}, { '/hosted.ts': { lines: { pct: '80' } } }, ['/hosted.ts'])).toThrow(/invalid/);
});

it('reads both maps and summaries, then writes the selected report at the CLI entry', async () => {
  const root = process.cwd();
  const files = [
    'packages/core/src/conversation.ts',
    'packages/core/src/hosted_provider.ts',
    'packages/protocol/src/hosted_codex.ts',
    'packages/vscode/src/hosted_codex.ts',
    'packages/vscode/src/hosted_codex_process.ts',
  ].map((file) => path.join(root, file));
  const map = JSON.stringify({ sources: files, sourcesContent: files.map(() => 'source') });
  const summary = JSON.stringify(Object.fromEntries(files.map((file) => [file, report(80)])));
  vi.mocked(fs.readFileSync).mockImplementation((file) => {
    const name = String(file);
    if (name.endsWith('.map')) return map;
    if (name.endsWith('.json')) return summary;
    return 'source';
  });
  const original = process.argv;
  try {
    process.argv = [
      process.execPath,
      path.join(root, 'scripts/select_integration_coverage.ts'),
      '/native.json',
      '/composed.json',
      '/native.map',
      '/composed.map',
      '/output.json',
    ];
    vi.resetModules();
    await import('../select_integration_coverage');
    expect(fs.writeFileSync).toHaveBeenCalledWith('/output.json', expect.any(String));
  } finally {
    process.argv = original;
    vi.clearAllMocks();
  }
});

it('rejects incomplete CLI arguments before reading files', async () => {
  const original = process.argv;
  try {
    process.argv = [process.execPath, path.join(process.cwd(), 'scripts/select_integration_coverage.ts')];
    vi.resetModules();
    await expect(import('../select_integration_coverage')).rejects.toThrow(/inputs required/);
  } finally {
    process.argv = original;
  }
});

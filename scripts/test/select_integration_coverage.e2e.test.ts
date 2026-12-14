import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

function report(pct: number): object {
  return { lines: { pct }, branches: { pct }, functions: { pct } };
}

it('runs the selector CLI against actual source contents and writes the chosen report', () => {
  const root = process.cwd();
  const files = [
    'packages/core/src/conversation.ts',
    'packages/core/src/hosted_provider.ts',
    'packages/protocol/src/hosted_codex.ts',
    'packages/vscode/src/hosted_codex.ts',
    'packages/vscode/src/hosted_codex_process.ts',
  ].map((file) => path.join(root, file));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-selection-'));
  try {
    const map = { sources: files, sourcesContent: files.map((file) => fs.readFileSync(file, 'utf8')) };
    const summary = Object.fromEntries(files.map((file) => [file, report(80)]));
    for (const name of ['native.map', 'composed.map']) fs.writeFileSync(path.join(dir, name), JSON.stringify(map));
    fs.writeFileSync(path.join(dir, 'native.json'), JSON.stringify({ '/legacy.ts': report(100) }));
    fs.writeFileSync(path.join(dir, 'composed.json'), JSON.stringify(summary));
    execFileSync(process.execPath, [
      path.join(root, 'scripts/select_integration_coverage.ts'),
      ...['native.json', 'composed.json', 'native.map', 'composed.map', 'out.json'].map((name) => path.join(dir, name)),
    ]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'out.json'), 'utf8'))).toEqual({ '/legacy.ts': report(100), ...summary });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

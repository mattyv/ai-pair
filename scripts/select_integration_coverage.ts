import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

type Summary = Record<string, unknown>;
const MAX_PERCENT = 100;
interface SourceMap {
  sources: string[];
  sourcesContent: string[];
}

function read(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

/** Selects hosted sources once from the composed report; other files stay native. */
export function selectCoverage(native: Summary, composed: Summary, hosted: string[]): Summary {
  const selected = new Set(hosted);
  if (selected.size !== hosted.length) throw new Error('duplicate source selection');
  for (const file of hosted) {
    if (!(file in composed)) throw new Error(`missing composed source: ${file}`);
    const metric = z.object({ pct: z.number().min(0).max(MAX_PERCENT) });
    if (!z.object({ lines: metric, branches: metric, functions: metric }).safeParse(composed[file]).success) {
      throw new Error(`invalid composed metrics: ${file}`);
    }
  }
  const result: Summary = {};
  for (const [file, value] of Object.entries(native)) {
    if (file !== 'total' && !selected.has(file)) result[file] = value;
  }
  for (const file of selected) result[file] = composed[file];
  return result;
}

/** Checks each selected source against the exact source embedded in a bundle map. */
export function validateSources(map: SourceMap, mapFile: string, selected: string[], readSource: (file: string) => string): void {
  for (const file of selected) {
    const matches = map.sources.flatMap((source, index) => (path.resolve(path.dirname(mapFile), source) === file ? [index] : []));
    if (matches.length === 0) throw new Error(`missing mapped source: ${file}`);
    if (matches.length !== 1) throw new Error(`duplicate mapped source: ${file}`);
    // Exactly one index was established by the checks above.
    // oxlint-disable-next-line typescript/no-non-null-assertion
    if (map.sourcesContent[matches[0]!] !== readSource(file)) throw new Error(`source mismatch: ${file}`);
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [nativeFile, composedFile, nativeMap, composedMap, output] = process.argv.slice(2);
  if (
    nativeFile === undefined ||
    composedFile === undefined ||
    nativeMap === undefined ||
    composedMap === undefined ||
    output === undefined
  ) {
    throw new Error('coverage inputs required');
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const hosted = [
    'packages/core/src/conversation.ts',
    'packages/core/src/hosted_provider.ts',
    'packages/protocol/src/hosted_codex.ts',
    'packages/vscode/src/hosted_codex.ts',
    'packages/vscode/src/hosted_codex_process.ts',
  ].map((file) => path.join(root, file));
  for (const mapFile of [nativeMap, composedMap]) {
    validateSources(
      z.object({ sources: z.array(z.string()), sourcesContent: z.array(z.string()) }).parse(JSON.parse(read(mapFile))),
      mapFile,
      hosted,
      read,
    );
  }
  const result = selectCoverage(
    z.record(z.string(), z.unknown()).parse(JSON.parse(read(nativeFile))),
    z.record(z.string(), z.unknown()).parse(JSON.parse(read(composedFile))),
    hosted,
  );
  fs.writeFileSync(output, `${JSON.stringify(result)}\n`);
}

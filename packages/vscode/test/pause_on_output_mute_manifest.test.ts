import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { z } from 'zod';

it('declares output mute pause enabled by default', () => {
  const manifest: unknown = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8'));
  const setting = z
    .object({
      contributes: z.object({
        configuration: z.object({
          properties: z.object({
            'aiPair.speech.pauseOnOutputMute': z.object({ type: z.string(), default: z.boolean() }),
          }),
        }),
      }),
    })
    .parse(manifest).contributes.configuration.properties['aiPair.speech.pauseOnOutputMute'];
  expect(setting).toEqual({ type: 'boolean', default: true });
});

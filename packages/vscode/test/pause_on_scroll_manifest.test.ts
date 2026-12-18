import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { z } from 'zod';

it('declares pause on scroll as a boolean enabled by default', () => {
  const manifest: unknown = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8'));
  const setting = z
    .object({
      contributes: z.object({
        configuration: z.object({
          properties: z.object({
            'aiPair.pauseOnScroll': z.object({ type: z.string(), default: z.boolean() }),
          }),
        }),
      }),
    })
    .parse(manifest).contributes.configuration.properties['aiPair.pauseOnScroll'];
  expect(setting).toEqual({ type: 'boolean', default: true });
});

it('declares automatic turn taking as a boolean disabled by default', () => {
  const manifest: unknown = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8'));
  const setting = z
    .object({
      contributes: z.object({
        configuration: z.object({
          properties: z.object({
            'aiPair.autoTakeTurnOnEdit': z.object({ type: z.string(), default: z.boolean() }),
          }),
        }),
      }),
    })
    .parse(manifest).contributes.configuration.properties['aiPair.autoTakeTurnOnEdit'];
  expect(setting).toEqual({ type: 'boolean', default: false });
});

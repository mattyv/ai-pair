import { expect, it, vi } from 'vitest';
import { SpeechCredentials } from '../src/speech_credentials';
import { ElevenLabsClient } from '../src/speech_elevenlabs';

it('ReadSafe: restores the stored credential to a new owner and uses it for a cloud request', async () => {
  const secrets = new Map<string, string>();
  const storage = {
    get: (key: string) => Promise.resolve(secrets.get(key)),
    store: (key: string, value: string) => {
      secrets.set(key, value);
      return Promise.resolve();
    },
    delete: (key: string) => {
      secrets.delete(key);
      return Promise.resolve();
    },
  };
  const first = new SpeechCredentials(
    storage,
    () => Promise.resolve('synthetic-key'),
    () => {},
  );
  await first.set();
  const restarted = new SpeechCredentials(
    storage,
    () => Promise.resolve(undefined),
    () => {},
  );
  expect(await restarted.hasKey()).toBe(true);
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response(JSON.stringify({ voices: [], has_more: false }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
  const cloud = new ElevenLabsClient(() => restarted.read(), fetcher);
  await cloud.voices(undefined, new AbortController().signal);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({ 'xi-api-key': 'synthetic-key' });
});

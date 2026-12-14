import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { DISCOVERY_SCHEMA, EDITOR_MESSAGE_SCHEMA, PROTOCOL_VERSION } from '@ai-pair/protocol';
import { Bridge } from '../src/bridge';
import { setup } from './fake';

it('keeps hosted ownership when the previous relay calls, restores or disconnects', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-pair-hosted-bridge-'));
  const { controller, panel } = setup();
  fs.writeFileSync(path.join(dir, 'passage.txt'), 'A passage.');
  const bridge = new Bridge(controller, {
    dir,
    workspaceFolders: () => ['/project'],
    runtime: { version: 'test', build: 'test', relayHash: 'test' },
    calibrate: () => true,
  });
  let socket: WebSocket | undefined;
  try {
    await bridge.start();
    const discovery = DISCOVERY_SCHEMA.parse(JSON.parse(fs.readFileSync(bridge.file, 'utf8')));
    socket = new WebSocket(`ws://127.0.0.1:${discovery.port}`);
    const relay = socket;
    await new Promise<void>((resolve, reject) => {
      relay.once('open', resolve);
      relay.once('error', reject);
    });
    function receive(): Promise<ReturnType<typeof EDITOR_MESSAGE_SCHEMA.parse>> {
      return new Promise((resolve) => {
        relay.once('message', (data) => {
          if (!Buffer.isBuffer(data)) throw new Error('Expected buffer');
          resolve(EDITOR_MESSAGE_SCHEMA.parse(JSON.parse(data.toString('utf8'))));
        });
      });
    }
    const hello = receive();
    relay.send(JSON.stringify({ type: 'hello', token: discovery.token, protocolVersion: PROTOCOL_VERSION }));
    expect(await hello).toEqual({ type: 'welcome' });
    function call(id: number, tool: string, args: object = {}): Promise<ReturnType<typeof EDITOR_MESSAGE_SCHEMA.parse>> {
      const result = receive();
      relay.send(JSON.stringify({ type: 'call', id, tool, args }));
      return result;
    }
    const start = await call(1, 'start');
    expect(start.type).toBe('result');
    controller.endSession();
    const oldEnd = await call(2, 'end');
    expect(oldEnd.type).toBe('result');
    const conversation = { ref: 'thread', send: vi.fn(), stop: vi.fn(), close: vi.fn().mockResolvedValue(undefined) };
    controller.startHosted(conversation, dir, 'codex');
    const session = controller.saved?.sessionId;
    for (const [id, tool, args] of [
      [3, 'step', { actions: [] }],
      [4, 'listen', {}],
      [5, 'end', {}],
      [6, 'read', { file: 'a.ts' }],
      [7, 'calibrate', { title: 'x', file: 'passage.txt' }],
    ] as const) {
      expect(await call(id, tool, args)).toMatchObject({ type: 'error', code: 'session_active' });
    }
    if (oldEnd.type === 'result') relay.send(JSON.stringify({ type: 'return', report: oldEnd.result }));
    relay.close();
    await new Promise<void>((resolve) => {
      relay.once('close', resolve);
    });
    expect(controller.saved?.sessionId).toBe(session);
    expect(controller.isSuspended).toBe(false);
    expect(panel.events).not.toContainEqual(expect.objectContaining({ type: 'session', suspended: true }));
    await controller.endHosted();
  } finally {
    socket?.terminate();
    bridge.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The real installed companion rejects a legacy request and reports inaccessible keys.
import * as assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { LOCAL_AUDIO_VERSION, localAudioPrepared } from '@ai-pair/protocol';
import { expectNotification } from './integration_notification';

type Status = boolean | 'unavailable';
interface ObservedPanel {
  receiveFromPage(message: unknown): void;
  showSpeechKeyStatus(status: Status): void;
  showOpenRouterKeyStatus(status: Status): void;
}
interface ObservedSlot extends vscode.WebviewViewProvider {
  attach(panel: unknown): void;
}
interface CompanionModule {
  activate(context: vscode.ExtensionContext): void;
  deactivate(): Promise<void>;
}

/** Identifies the real companion activation boundary. */
function isCompanionModule(value: unknown): value is CompanionModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    'activate' in value &&
    typeof value.activate === 'function' &&
    'deactivate' in value &&
    typeof value.deactivate === 'function'
  );
}

/** Identifies the companion-scoped VS Code facade. */
function isVsCode(value: unknown): value is typeof vscode {
  return typeof value === 'object' && value !== null && 'window' in value && typeof value.window === 'object' && value.window !== null;
}

/** Checks the delegated context's host resources. */
function isContext(value: unknown): value is vscode.ExtensionContext {
  return typeof value === 'object' && value !== null && 'subscriptions' in value && 'globalState' in value && 'secrets' in value;
}

/** Identifies the panel methods observed by this integration test. */
function isObservedPanel(value: unknown): value is ObservedPanel {
  return (
    typeof value === 'object' &&
    value !== null &&
    'receiveFromPage' in value &&
    typeof value.receiveFromPage === 'function' &&
    'showSpeechKeyStatus' in value &&
    typeof value.showSpeechKeyStatus === 'function' &&
    'showOpenRouterKeyStatus' in value &&
    typeof value.showOpenRouterKeyStatus === 'function'
  );
}

/** Identifies the provider slot that receives the companion panel. */
function isObservedSlot(value: vscode.WebviewViewProvider): value is ObservedSlot {
  return 'attach' in value && typeof value.attach === 'function';
}

/** Waits for a bounded host notification. */
async function until(condition: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  assert.fail(`Timed out waiting for ${description}`);
}

/** Checks the real companion's version guard and rejected secure-storage reads. */
export async function run(): Promise<void> {
  const companion = vscode.extensions.getExtension('mattyv.ai-pair-local-audio');
  assert.ok(companion && !companion.isActive, 'the real companion must start inactive');
  const entry = path.join(companion.extensionPath, 'dist', 'extension.js');
  const requireEntry = createRequire(entry);
  const hostApi: unknown = requireEntry('vscode');
  assert.ok(isVsCode(hostApi));
  const loaded: unknown = requireEntry(entry);
  assert.ok(isCompanionModule(loaded));
  const cached = requireEntry.cache[requireEntry.resolve(entry)];
  assert.ok(cached);
  const originalExports: unknown = cached.exports;
  const registrationDescriptor = Object.getOwnPropertyDescriptor(hostApi.window, 'registerWebviewViewProvider');
  assert.ok(registrationDescriptor);
  const register = hostApi.window.registerWebviewViewProvider.bind(hostApi.window);
  const speechStatuses: Status[] = [];
  const openRouterStatuses: Status[] = [];
  let panel: ObservedPanel | undefined;
  const subscriptions: vscode.Disposable[] = [];
  const restoreMethods: Array<() => void> = [];
  cached.exports = {
    ...loaded,
    activate: (context: vscode.ExtensionContext) => {
      const secrets: vscode.SecretStorage = {
        get: (key) =>
          key === 'aiPair.elevenLabs.apiKey' || key === 'aiPair.openRouter.apiKey'
            ? Promise.reject(new Error('private storage error'))
            : Promise.resolve(undefined),
        keys: () => Promise.resolve([]),
        store: () => Promise.resolve(),
        delete: () => Promise.resolve(),
        onDidChange: context.secrets.onDidChange,
      };
      const scoped: unknown = new Proxy(
        {},
        {
          get: (target, property): unknown => {
            void target;
            if (property === 'secrets') return secrets;
            if (property === 'subscriptions') return subscriptions;
            return Reflect.get(context, property, context);
          },
          has: (target, property): boolean => {
            void target;
            return property === 'subscriptions' || property === 'secrets' || Reflect.has(context, property);
          },
        },
      );
      assert.ok(isContext(scoped));
      loaded.activate(scoped);
    },
  };
  Object.defineProperty(hostApi.window, 'registerWebviewViewProvider', {
    ...registrationDescriptor,
    value: (id: string, provider: vscode.WebviewViewProvider, options?: { webviewOptions?: { retainContextWhenHidden?: boolean } }) => {
      if (id === 'aiPair.narration' && isObservedSlot(provider)) {
        const attach = provider.attach.bind(provider);
        restoreMethods.push(() => {
          Reflect.deleteProperty(provider, 'attach');
        });
        Object.defineProperty(provider, 'attach', {
          configurable: true,
          value: (candidate: unknown) => {
            assert.ok(isObservedPanel(candidate));
            panel = candidate;
            restoreMethods.push(() => {
              Reflect.deleteProperty(candidate, 'showSpeechKeyStatus');
              Reflect.deleteProperty(candidate, 'showOpenRouterKeyStatus');
            });
            const speech = candidate.showSpeechKeyStatus.bind(candidate);
            const openRouter = candidate.showOpenRouterKeyStatus.bind(candidate);
            Object.defineProperty(candidate, 'showSpeechKeyStatus', {
              configurable: true,
              value: (status: Status) => {
                speechStatuses.push(status);
                speech(status);
              },
            });
            Object.defineProperty(candidate, 'showOpenRouterKeyStatus', {
              configurable: true,
              value: (status: Status) => {
                openRouterStatuses.push(status);
                openRouter(status);
              },
            });
            attach(candidate);
          },
        });
      }
      return register(id, provider, options);
    },
  });
  try {
    await companion.activate();
    cached.exports = originalExports;
    const answer: unknown = await vscode.commands.executeCommand('aiPair.localAudio.prepare', {
      version: LOCAL_AUDIO_VERSION - 1,
      epoch: 'legacy',
    });
    assert.equal(answer, undefined, 'the companion accepted an incompatible request');
    await expectNotification('AI Pair and AI Pair Local Audio have incompatible versions. Update both extensions and reload the window.');
    assert.equal(await vscode.commands.executeCommand('aiPair.localAudio.diagnostics'), undefined);
    const prepared = localAudioPrepared.parse(
      await vscode.commands.executeCommand('aiPair.localAudio.prepare', {
        version: LOCAL_AUDIO_VERSION,
        epoch: 'key-status-fixture',
      }),
    );
    assert.equal(await vscode.commands.executeCommand('aiPair.localAudio.commit', prepared), true);
    assert.ok(panel, 'the companion panel must be attached');
    panel.receiveFromPage({ type: 'ready' });
    await until(() => speechStatuses.includes('unavailable') && openRouterStatuses.includes('unavailable'), 'unavailable key statuses');
    assert.ok(!speechStatuses.includes(false) && !openRouterStatuses.includes(false));
    console.log('the real companion refused an old protocol and reported unavailable secure storage');
  } finally {
    cached.exports = originalExports;
    Object.defineProperty(hostApi.window, 'registerWebviewViewProvider', registrationDescriptor);
    try {
      await loaded.deactivate();
    } finally {
      for (const disposable of subscriptions.splice(0)) disposable.dispose();
      for (const restore of restoreMethods) restore();
    }
  }
}

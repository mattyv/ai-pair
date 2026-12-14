// Exercises real extension retirement and replacement in a dedicated VS Code host.
import * as assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Api } from '../src/extension';
import type { SpeechComputeState } from '../src/speech_compute_types';

interface ExtensionModule {
  activate(context: vscode.ExtensionContext): Api;
  deactivate(): Promise<void>;
}

/** Checks the CommonJS entry before wrapping its activation boundary. */
function isExtensionModule(value: unknown): value is ExtensionModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    'activate' in value &&
    typeof value.activate === 'function' &&
    'deactivate' in value &&
    typeof value.deactivate === 'function'
  );
}

/** Disposes only the registrations belonging to one activation. */
function disposeAll(subscriptions: vscode.Disposable[]): void {
  for (const disposable of subscriptions.splice(0)) disposable.dispose();
}

/** Checks the delegated context's required host resources. */
function isContext(value: unknown): value is vscode.ExtensionContext {
  return typeof value === 'object' && value !== null && 'subscriptions' in value && 'globalState' in value && 'secrets' in value;
}

/** Delegates the real context while giving an activation its own disposable list. */
function scopedContext(
  context: vscode.ExtensionContext,
  subscriptions: vscode.Disposable[],
  secrets: vscode.SecretStorage = context.secrets,
): vscode.ExtensionContext {
  const scoped: unknown = new Proxy(
    {},
    {
      get(target, property): unknown {
        void target;
        if (property === 'subscriptions') return subscriptions;
        if (property === 'secrets') return secrets;
        return Reflect.get(context, property, context);
      },
      has(target, property): boolean {
        void target;
        return property === 'subscriptions' || Reflect.has(context, property);
      },
    },
  );
  assert.ok(isContext(scoped));
  return scoped;
}

/** Checks the extension-scoped VS Code API returned to the loaded entry. */
function isVsCode(value: unknown): value is typeof vscode {
  return typeof value === 'object' && value !== null && 'window' in value && typeof value.window === 'object' && value.window !== null;
}

/** Identifies the real panel's public compute-state delivery method. */
function isComputePanel(value: vscode.WebviewViewProvider): value is vscode.WebviewViewProvider & {
  showSpeechComputeState(state: SpeechComputeState): void;
} {
  return 'showSpeechComputeState' in value && typeof value.showSpeechComputeState === 'function';
}

/** Identifies the panel's nonsecret credential-status delivery method. */
function isKeyPanel(value: vscode.WebviewViewProvider): value is vscode.WebviewViewProvider & {
  showSpeechKeyStatus(status: boolean | 'unavailable'): void;
  showOpenRouterKeyStatus(status: boolean | 'unavailable'): void;
} {
  return (
    'showSpeechKeyStatus' in value &&
    typeof value.showSpeechKeyStatus === 'function' &&
    'showOpenRouterKeyStatus' in value &&
    typeof value.showOpenRouterKeyStatus === 'function'
  );
}

/** Waits for a host state notification. */
async function until(condition: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  assert.fail(`Timed out waiting for ${description}`);
}

/** Retires a real owner before activating a replacement with the same persisted state. */
export async function run(): Promise<void> {
  const extension = vscode.extensions.getExtension<Api>('mattyv.ai-pair');
  assert.ok(extension && !extension.isActive, 'the extension must start inactive');
  const entry = path.join(extension.extensionPath, 'dist', 'extension.js');
  const requireEntry = createRequire(entry);
  const hostApi: unknown = requireEntry('vscode');
  assert.ok(isVsCode(hostApi), 'the extension-scoped VS Code API must be available');
  const loaded: unknown = requireEntry(entry);
  assert.ok(isExtensionModule(loaded), 'the installed entry must expose activate and deactivate');
  const cached = requireEntry.cache[requireEntry.resolve(entry)];
  assert.ok(cached, 'the installed entry must be cached');
  const originalExports: unknown = cached.exports;
  let actualContext: vscode.ExtensionContext | undefined;
  const firstSubscriptions: vscode.Disposable[] = [];
  let secretRead: Promise<string | undefined> | undefined;
  let secretReads = 0;
  let openRouterReads = 0;
  const secretChanges = new vscode.EventEmitter<vscode.SecretStorageChangeEvent>();
  let rejectOpenRouter = false;
  let syntheticStorage: vscode.SecretStorage | undefined;
  cached.exports = {
    ...loaded,
    activate: (context: vscode.ExtensionContext): Api => {
      actualContext = context;
      const storage: vscode.SecretStorage = {
        get: (key) => {
          if (key === 'aiPair.openRouter.apiKey') {
            openRouterReads++;
            if (rejectOpenRouter) return Promise.reject(new Error('private storage error'));
          }
          if (key !== 'aiPair.elevenLabs.apiKey') return Promise.resolve(undefined);
          secretReads++;
          const current = secretRead;
          secretRead = undefined;
          return current ?? Promise.resolve('synthetic-key');
        },
        keys: () => Promise.resolve([]),
        store: () => Promise.resolve(),
        delete: () => Promise.resolve(),
        onDidChange: secretChanges.event,
      };
      syntheticStorage = storage;
      return loaded.activate(scopedContext(context, firstSubscriptions, storage));
    },
  };
  const settings = vscode.workspace.getConfiguration('aiPair');
  const target = vscode.ConfigurationTarget.Global;
  const originalEnabled = settings.inspect<unknown>('speech.enabled')?.globalValue;
  const originalMode = settings.inspect<unknown>('speech.computeMode')?.globalValue;
  const originalProvider = settings.inspect<unknown>('speech.provider')?.globalValue;
  const secondSubscriptions: vscode.Disposable[] = [];
  const thirdSubscriptions: vscode.Disposable[] = [];
  let second: Api | undefined;
  let savedOutput: unknown;
  const registrationDescriptor = Object.getOwnPropertyDescriptor(hostApi.window, 'registerWebviewViewProvider');
  assert.ok(registrationDescriptor, 'VS Code must expose view registration');
  const register = hostApi.window.registerWebviewViewProvider.bind(hostApi.window);
  const computeStates: SpeechComputeState[] = [];
  let restorePanel: (() => void) | undefined;
  const keyStatuses: Array<boolean | 'unavailable'> = [];
  const openRouterKeyStatuses: Array<boolean | 'unavailable'> = [];
  Object.defineProperty(hostApi.window, 'registerWebviewViewProvider', {
    ...registrationDescriptor,
    value: (id: string, provider: vscode.WebviewViewProvider, options?: { webviewOptions?: { retainContextWhenHidden?: boolean } }) => {
      if (id === 'aiPair.narration' && isComputePanel(provider)) {
        const original = provider.showSpeechComputeState.bind(provider);
        Object.defineProperty(provider, 'showSpeechComputeState', {
          configurable: true,
          value: (state: SpeechComputeState) => {
            computeStates.push(state);
            original(state);
          },
        });
        if (isKeyPanel(provider)) {
          const show = provider.showSpeechKeyStatus.bind(provider);
          const showOpenRouter = provider.showOpenRouterKeyStatus.bind(provider);
          Object.defineProperty(provider, 'showOpenRouterKeyStatus', {
            configurable: true,
            value: (status: boolean | 'unavailable') => {
              openRouterKeyStatuses.push(status);
              showOpenRouter(status);
            },
          });
          Object.defineProperty(provider, 'showSpeechKeyStatus', {
            configurable: true,
            value: (status: boolean | 'unavailable') => {
              keyStatuses.push(status);
              show(status);
            },
          });
        }
        restorePanel = () => {
          Reflect.deleteProperty(provider, 'showSpeechComputeState');
          Reflect.deleteProperty(provider, 'showSpeechKeyStatus');
          Reflect.deleteProperty(provider, 'showOpenRouterKeyStatus');
        };
      }
      return register(id, provider, options);
    },
  });
  try {
    // Restore GPU while disabled, then choose CPU before requesting warmup.
    await settings.update('speech.enabled', false, target);
    await settings.update('speech.provider', 'kokoro', target);
    await settings.update('speech.computeMode', 'gpu', target);
    const first = await extension.activate();
    cached.exports = originalExports;
    assert.ok(actualContext, 'VS Code must provide its real extension context');
    savedOutput = actualContext.globalState.get('speechOutput');
    await first.ready;
    assert.ok(restorePanel, 'the real panel provider must be observed');
    const firstRead = Promise.withResolvers<string | undefined>();
    const firstBefore = secretReads;
    keyStatuses.length = 0;
    secretRead = firstRead.promise;
    first.panelMessage({ type: 'ready' });
    await until(() => secretReads > firstBefore, 'the first key read');
    await settings.update('speech.provider', 'elevenlabs', target);
    firstRead.resolve('synthetic-key');
    await until(() => secretReads >= firstBefore + 2 && keyStatuses.includes(true), 'a retried key read');
    assert.ok(!keyStatuses.includes(false) && !keyStatuses.includes('unavailable'));
    const failedRead = Promise.withResolvers<string | undefined>();
    secretRead = failedRead.promise;
    const before = secretReads;
    keyStatuses.length = 0;
    first.panelMessage({ type: 'ready' });
    await until(() => secretReads > before, 'the second key read');
    await settings.update('speech.provider', 'openrouter', target);
    failedRead.reject(new Error('private stale storage error'));
    await until(() => secretReads >= before + 2 && keyStatuses.includes(true), 'a retried failed key read');
    assert.ok(!keyStatuses.includes(false) && !keyStatuses.includes('unavailable'));
    const currentFailure = Promise.withResolvers<string | undefined>();
    secretRead = currentFailure.promise;
    const beforeFailure = secretReads;
    keyStatuses.length = 0;
    first.panelMessage({ type: 'ready' });
    await until(() => secretReads > beforeFailure, 'the current key read');
    currentFailure.reject(new Error('private storage error'));
    await until(() => keyStatuses.includes('unavailable'), 'the unavailable key status');
    assert.ok(!keyStatuses.includes(false));
    rejectOpenRouter = true;
    openRouterKeyStatuses.length = 0;
    first.panelMessage({ type: 'ready' });
    await until(() => openRouterKeyStatuses.includes('unavailable'), 'the unavailable OpenRouter key status');
    assert.ok(!openRouterKeyStatuses.includes(false));
    rejectOpenRouter = false;
    await settings.update('speech.provider', 'kokoro', target);
    await until(() => computeStates.some((state) => state.requestedMode === 'gpu'), 'the restored GPU preference');
    computeStates.length = 0;
    await settings.update('speech.computeMode', 'auto', target);
    await until(() => computeStates.some((state) => state.requestedMode === 'auto'), 'the Auto preference to reach the lifecycle owner');
    computeStates.length = 0;
    await settings.update('speech.computeMode', 'gpu', target);
    await until(() => computeStates.some((state) => state.requestedMode === 'gpu'), 'the GPU preference to reach the lifecycle owner');
    assert.equal(vscode.workspace.getConfiguration('aiPair').get('speech.enabled'), false);
    restorePanel();
    restorePanel = undefined;
    Object.defineProperty(hostApi.window, 'registerWebviewViewProvider', registrationDescriptor);
    // CPU warmup can check the isolated profile's absent model but cannot download it.
    await settings.update('speech.computeMode', 'cpu', target);
    await settings.update('speech.enabled', true, target);
    await first.previewSpeech();
    assert.equal(first.speechStatus()?.state, 'unavailable');
    assert.equal(first.speechStatus()?.started, false);

    disposeAll(firstSubscriptions);
    await loaded.deactivate();
    await actualContext.globalState.update('speechOutput', { kind: 'native', backend: 'pipewire', name: 'missing-test-device' });
    assert.ok(syntheticStorage);
    const scoped = scopedContext(actualContext, secondSubscriptions, syntheticStorage);
    second = loaded.activate(scoped);
    const beforePending = secretReads;
    const routerBeforePending = openRouterReads;
    secretChanges.fire({ key: 'unrelated.synthetic' });
    secretChanges.fire({ key: 'aiPair.openRouter.apiKey' });
    secretChanges.fire({ key: 'aiPair.elevenLabs.apiKey' });
    assert.equal(secretReads, beforePending, 'no synchronous ElevenLabs read');
    assert.equal(openRouterReads, routerBeforePending, 'no synchronous OpenRouter read');
    await second.ready;
    await until(
      () => secretReads > beforePending && openRouterReads > routerBeforePending,
      'pending secret changes reach the legacy owner',
    );
    const settledReads = secretReads + openRouterReads;
    secretChanges.fire({ key: 'unrelated.synthetic' });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    assert.equal(secretReads + openRouterReads, settledReads, 'unrelated secrets do not refresh speech credentials');
    const elevenBefore = secretReads;
    const routerBefore = openRouterReads;
    secretChanges.fire({ key: 'aiPair.openRouter.apiKey' });
    secretChanges.fire({ key: 'aiPair.elevenLabs.apiKey' });
    await until(() => secretReads > elevenBefore && openRouterReads > routerBefore, 'settled secret changes refresh both providers');
    await second.previewSpeech();
    assert.equal(second.speechStatus()?.state, 'unavailable');
    assert.equal(second.speechStatus()?.started, false);
    assert.equal(vscode.workspace.getConfiguration('aiPair').get('speech.enabled'), true);
    // Command and view registration would throw if the first owner still held them.
    await vscode.commands.executeCommand('aiPair.copyDiagnostics');
    const report: unknown = JSON.parse(await vscode.env.clipboard.readText());
    assert.ok(report !== null && typeof report === 'object' && 'audio' in report);
    assert.ok(report.audio !== null && typeof report.audio === 'object' && 'output' in report.audio);
    assert.equal(report.audio.output, 'override');
    assert.ok('routeAvailable' in report.audio);
    assert.equal(report.audio.routeAvailable, false, 'the missing restored device must not be reported available');

    // Diagnostics remain callable during shutdown but must not claim stale readiness.
    await loaded.deactivate();
    await vscode.commands.executeCommand('aiPair.copyDiagnostics');
    const stoppedReport: unknown = JSON.parse(await vscode.env.clipboard.readText());
    assert.ok(stoppedReport !== null && typeof stoppedReport === 'object' && 'audio' in stoppedReport);
    assert.ok(stoppedReport.audio !== null && typeof stoppedReport.audio === 'object');
    assert.ok('routeAvailable' in stoppedReport.audio && 'runtimeReady' in stoppedReport.audio && 'modelReady' in stoppedReport.audio);
    assert.equal(stoppedReport.audio.routeAvailable, 'unknown');
    assert.equal(stoppedReport.audio.runtimeReady, 'unknown');
    assert.equal(stoppedReport.audio.modelReady, 'unknown');
    disposeAll(secondSubscriptions);

    // A replacement closed before placement must settle without registering a view.
    const descriptor = Object.getOwnPropertyDescriptor(hostApi.window, 'registerWebviewViewProvider');
    assert.ok(descriptor, 'VS Code must expose view registration');
    const registerReplacement = hostApi.window.registerWebviewViewProvider.bind(hostApi.window);
    let registered = 0;
    try {
      Object.defineProperty(hostApi.window, 'registerWebviewViewProvider', {
        ...descriptor,
        value: (...args: Parameters<typeof vscode.window.registerWebviewViewProvider>) => {
          registered++;
          return registerReplacement(...args);
        },
      });
      const third = loaded.activate(scopedContext(actualContext, thirdSubscriptions));
      await loaded.deactivate();
      await third.ready;
      assert.equal(registered, 0, 'a closed replacement registered a panel provider');
    } finally {
      Object.defineProperty(hostApi.window, 'registerWebviewViewProvider', descriptor);
    }
    console.log('retired legacy owner releases registrations before a warm replacement');
  } finally {
    secretChanges.dispose();
    cached.exports = originalExports;
    restorePanel?.();
    Object.defineProperty(hostApi.window, 'registerWebviewViewProvider', registrationDescriptor);
    second?.controller.endSession();
    disposeAll(firstSubscriptions);
    disposeAll(secondSubscriptions);
    disposeAll(thirdSubscriptions);
    await loaded.deactivate();
    if (actualContext !== undefined) await actualContext.globalState.update('speechOutput', savedOutput);
    await settings.update('speech.provider', originalProvider, target);
    await settings.update('speech.computeMode', originalMode, target);
    await settings.update('speech.enabled', originalEnabled, target);
  }
}

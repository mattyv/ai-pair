import {
  CodexAccountSchema,
  CodexAgentItemEnvelopeSchema,
  CodexConfigSchema,
  CodexDeltaSchema,
  CodexDisabledServersSchema,
  CodexInitializeSchema,
  CodexItemCompletedSchema,
  CodexMethodSchema,
  CodexThreadSchema,
  CodexTurnCompletedSchema,
  CodexTurnSchema,
} from '../../protocol/src/hosted_codex';
import {
  HostedDeliveryUnknownError,
  HostedProviderError,
  type HostedEvent,
  type HostedProvider,
  type HostedSession,
} from '../../core/src/hosted_provider';

/** An already-started app-server transport; close resolves only after process exit. */
export interface CodexTransport {
  request(method: string, params: unknown): Promise<unknown>;
  notify(method: string, params?: unknown): void;
  onMessage(listener: (message: unknown) => void): void;
  onClose(listener: () => void): void;
  close(): Promise<void>;
}

/** Supplies the transport and workspace used for a Codex session. */
export interface CodexProviderOptions {
  createTransport: () => CodexTransport;
  cwd: string;
}

const MAX_TEXT_BYTES = 1_048_576;
const MAX_DISPLAY_CHARS = 16_384;
const HIGH_SURROGATE_START = 0xd800;
const HIGH_SURROGATE_END = 0xdbff;
const MAX_BUFFERED_EVENTS = 256;
const MCP_STATUS_PAGE_SIZE = 100;
const MAX_MCP_STATUS_PAGES = 16;

/** Creates a provider using a transport supplied by the process owner. */
export function createCodexProvider(options: CodexProviderOptions): HostedProvider {
  let leased = false;
  let transport: CodexTransport | undefined;
  let retirement: Promise<void> | undefined;
  // Conversation!Retire and Close retain the lease until physical close.
  function retire(expected?: CodexTransport): Promise<void> {
    if (expected !== undefined && transport !== expected) return Promise.resolve();
    if (retirement !== undefined) return retirement;
    if (transport === undefined) return Promise.resolve();
    const current = transport;
    retirement = current.close().then(() => {
      if (transport === current) {
        leased = false;
        transport = undefined;
        retirement = undefined;
      }
    });
    return retirement;
  }
  return {
    retire,
    capabilities: {
      resume: true,
      interrupt: true,
      streamedText: true,
      steering: 'none',
      nativeApprovals: 'unsupported',
      nativeWriteApprovals: 'unsupported',
      sandbox: 'read-only',
    },
    // Conversation!Start and Resume reserve the child and verify its thread.
    async open(openOptions): Promise<HostedSession> {
      if (leased) throw new Error('Hosted process is still owned');
      leased = true;
      let current: CodexTransport;
      try {
        current = options.createTransport();
        transport = current;
      } catch {
        leased = false;
        throw new Error('Could not start hosted process');
      }
      let threadId = '';
      let activeTurn = '';
      let closed = false;
      let closedReported = false;
      let deliveryUnknown = false;
      let startingTurn = false;
      let buffered: unknown[] = [];
      let bufferedBytes = 0;
      let textBytes = 0;
      const textItems = new Map<string, string>();
      const truncatedItems = new Set<string>();
      let closing: Promise<void> | undefined;
      function emit(event: HostedEvent): void {
        try {
          openOptions.onEvent(event);
        } catch {
          /* Observers do not own transport cleanup. */
        }
      }
      function emitText(itemKey: string, text: string): void {
        if (text.length > MAX_DISPLAY_CHARS && !truncatedItems.has(itemKey)) {
          truncatedItems.add(itemKey);
          emit({ type: 'notice', message: 'A provider message was truncated for display.' });
        }
        let end = Math.min(text.length, MAX_DISPLAY_CHARS);
        const last = text.slice(0, end).codePointAt(end - 1) ?? 0;
        if (last >= HIGH_SURROGATE_START && last <= HIGH_SURROGATE_END) end--;
        emit({ type: 'text', turnKey: activeTurn, itemKey, text: text.slice(0, end) });
      }
      function reportClosed(): void {
        if (!closedReported) {
          closedReported = true;
          emit({ type: 'closed' });
        }
      }
      function fail(): void {
        if (closed) return;
        closed = true;
        deliveryUnknown = true;
        closing = retire(current).then(() => {
          reportClosed();
        });
        void closing.catch(() => {});
      }
      // Conversation!Event and End accept only the current thread and turn.
      function receive(message: unknown): void {
        if (closed) return;
        const deltaMessage =
          typeof message === 'object' && message !== null && 'method' in message && message.method === 'item/agentMessage/delta';
        const method = CodexMethodSchema.safeParse(message);
        if (method.success && method.data.method === 'mcpServer/startupStatus/updated') {
          fail();
          return;
        }
        if (method.success && method.data.method === 'turn/completed' && !CodexTurnCompletedSchema.safeParse(message).success) {
          fail();
          return;
        }
        if (CodexAgentItemEnvelopeSchema.safeParse(message).success && !CodexItemCompletedSchema.safeParse(message).success) {
          fail();
          return;
        }
        if (deltaMessage && !CodexDeltaSchema.safeParse(message).success) {
          fail();
          return;
        }
        if (startingTurn) {
          const bytes = Buffer.byteLength(JSON.stringify(message));
          if (buffered.length >= MAX_BUFFERED_EVENTS || bufferedBytes + bytes > MAX_TEXT_BYTES) {
            fail();
            return;
          }
          buffered.push(message);
          bufferedBytes += bytes;
          return;
        }
        const delta = CodexDeltaSchema.safeParse(message);
        if (delta.success && delta.data.params.threadId === threadId && delta.data.params.turnId === activeTurn && activeTurn !== '') {
          textBytes += Buffer.byteLength(delta.data.params.delta);
          if (textBytes > MAX_TEXT_BYTES) {
            fail();
            return;
          }
          const previous = textItems.get(delta.data.params.itemId) ?? '';
          if (!textItems.has(delta.data.params.itemId) && textItems.size >= MAX_BUFFERED_EVENTS) {
            fail();
            return;
          }
          const text = previous + delta.data.params.delta;
          textItems.set(delta.data.params.itemId, text);
          emitText(delta.data.params.itemId, text);
        }
        const item = CodexItemCompletedSchema.safeParse(message);
        if (item.success && item.data.params.threadId === threadId && item.data.params.turnId === activeTurn && activeTurn !== '') {
          const { id, text } = item.data.params.item;
          const previous = textItems.get(id) ?? '';
          if (!textItems.has(id) && textItems.size >= MAX_BUFFERED_EVENTS) {
            fail();
            return;
          }
          textBytes += Buffer.byteLength(text) - Buffer.byteLength(previous);
          if (textBytes > MAX_TEXT_BYTES) {
            fail();
            return;
          }
          textItems.set(id, text);
          if (text !== previous) emitText(id, text);
        }
        const completed = CodexTurnCompletedSchema.safeParse(message);
        if (
          completed.success &&
          completed.data.params.threadId === threadId &&
          completed.data.params.turn.id === activeTurn &&
          activeTurn !== ''
        ) {
          const turnKey = activeTurn;
          activeTurn = '';
          emit({ type: 'turnEnded', turnKey, status: completed.data.params.turn.status });
        }
      }
      current.onMessage(receive);
      current.onClose(() => {
        if (transport === current) {
          leased = false;
          transport = undefined;
          retirement = undefined;
        }
        closed = true;
        deliveryUnknown = true;
        reportClosed();
      });
      let resuming = false;
      try {
        const initialized = await current.request('initialize', { clientInfo: { name: 'ai-pair', version: '0.1' } });
        if (!CodexInitializeSchema.safeParse(initialized).success) throw new HostedProviderError('unsupported_version');
        current.notify('initialized');
        const account = CodexAccountSchema.parse(await current.request('account/read', { refreshToken: false }));
        if (account.requiresAuth && !account.accountKnown) throw new HostedProviderError('unavailable');
        if (account.requiresAuth && !account.accountPresent) throw new HostedProviderError('sign_in_required');
        const config = await current.request('config/read', { cwd: options.cwd, includeLayers: false });
        const parsedConfig = CodexConfigSchema.parse(config);
        const overrides: Record<string, boolean | string[]> = { notify: [] };
        for (const name of parsedConfig) {
          overrides[`mcp_servers.${name}.enabled`] = false;
        }
        for (const name of [
          'apps',
          'plugins',
          'hooks',
          'codex_hooks',
          'plugin_hooks',
          'shell_tool',
          'multi_agent',
          'multi_agent_v2',
          'multi_agent_v2_dynamic_tools',
          'browser_use',
          'computer_use',
          'js_repl',
          'code_mode',
          'code_mode_host',
        ]) {
          overrides[`features.${name}`] = false;
        }
        const params = {
          developerInstructions: openOptions.instructions,
          cwd: options.cwd,
          approvalPolicy: 'never',
          approvalsReviewer: 'user',
          sandbox: 'read-only',
          config: overrides,
        };
        resuming = openOptions.ref !== undefined;
        const response = await current.request(
          openOptions.ref === undefined ? 'thread/start' : 'thread/resume',
          openOptions.ref === undefined ? params : { ...params, threadId: openOptions.ref },
        );
        if (closed) throw new Error('Session closed during startup');
        threadId = CodexThreadSchema.parse(response).thread.id;
        if (openOptions.ref !== undefined && threadId !== openOptions.ref) throw new Error('Provider identity mismatch');
      } catch (error) {
        await retire(current);
        if (error instanceof HostedProviderError) throw error;
        throw new HostedProviderError(resuming ? 'resume_unavailable' : 'unavailable');
      }
      return {
        ref: threadId,
        // Conversation!Send never retries an uncertain delivery.
        async send(text): Promise<string> {
          if (closed || deliveryUnknown || startingTurn || activeTurn !== '') throw new Error('Hosted session unavailable');
          startingTurn = true;
          try {
            let cursor: string | undefined;
            const cursors = new Set<string>();
            let complete = false;
            for (let page = 0; page < MAX_MCP_STATUS_PAGES; page++) {
              const params = {
                threadId,
                limit: MCP_STATUS_PAGE_SIZE,
                detail: 'toolsAndAuthOnly',
                ...(cursor === undefined ? {} : { cursor }),
              };
              const result = CodexDisabledServersSchema.parse(await current.request('mcpServerStatus/list', params));
              if (closed) throw new Error('Session closed');
              cursor = result.nextCursor ?? undefined;
              if (cursor === undefined) {
                complete = true;
                break;
              }
              if (cursors.has(cursor)) throw new Error('Repeated status cursor');
              cursors.add(cursor);
            }
            if (!complete) throw new Error('Incomplete status');
          } catch {
            startingTurn = false;
            fail();
            throw new HostedProviderError('safety_check_failed');
          }
          let turnKey: string;
          try {
            const response = await current.request('turn/start', { threadId, input: [{ type: 'text', text }] });
            turnKey = CodexTurnSchema.parse(response).turn.id;
            if (deliveryUnknown || closed) throw new Error('Turn state lost');
            activeTurn = turnKey;
            textBytes = 0;
            textItems.clear();
            truncatedItems.clear();
          } catch {
            deliveryUnknown = true;
            buffered = [];
            throw new HostedDeliveryUnknownError();
          } finally {
            startingTurn = false;
          }
          for (const message of buffered) receive(message);
          buffered = [];
          bufferedBytes = 0;
          return turnKey;
        },
        // Conversation!Interrupt requests a stop without declaring completion.
        async interrupt(turnKey): Promise<void> {
          if (closed || turnKey !== activeTurn || activeTurn === '') throw new Error('Hosted turn unavailable');
          await current.request('turn/interrupt', { threadId, turnId: turnKey });
        },
        async close(): Promise<void> {
          if (closing === undefined) {
            closed = true;
            closing = retire(current).then(() => {
              reportClosed();
            });
          }
          await closing;
        },
      };
    },
  };
}

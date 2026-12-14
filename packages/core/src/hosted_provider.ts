/** Describes the capabilities of a hosted conversation provider. */
export interface HostedCapabilities {
  readonly resume: boolean;
  readonly interrupt: boolean;
  readonly streamedText: boolean;
  readonly steering: 'none';
  readonly nativeApprovals: 'unsupported';
  readonly nativeWriteApprovals: 'unsupported';
  readonly sandbox: 'read-only';
}

/** Reports a provider event; text is the current full snapshot for its item. */
export type HostedEvent =
  | { type: 'opened'; ref: string }
  | { type: 'text'; turnKey: string; itemKey: string; text: string }
  | { type: 'turnEnded'; turnKey: string; status: 'completed' | 'interrupted' | 'failed' }
  | { type: 'notice'; message: string }
  | { type: 'closed' }
  | { type: 'retired' };

/** Owns one hosted conversation and its provider connection. */
export interface HostedSession {
  readonly ref: string;
  send(text: string): Promise<string>;
  interrupt(turnKey: string): Promise<void>;
  close(): Promise<void>;
}

/** Creates hosted conversation sessions. */
export interface HostedProvider {
  readonly capabilities: HostedCapabilities;
  retire(): Promise<void>;
  open(options: { ref?: string; instructions: string; onEvent: (event: HostedEvent) => void }): Promise<HostedSession>;
}

/** Identifies a send whose acceptance by the provider cannot be determined. */
export class HostedDeliveryUnknownError extends Error {
  constructor() {
    super('The provider may have accepted the message; delivery is unknown.');
    this.name = 'HostedDeliveryUnknownError';
  }
}

/** Classifies a hosted failure without exposing provider diagnostics. */
export type HostedFailureCategory =
  'cli_missing' | 'unavailable' | 'unsupported_version' | 'resume_unavailable' | 'safety_check_failed' | 'sign_in_required';

/** Reports a fixed, provider-neutral failure category. */
export class HostedProviderError extends Error {
  constructor(readonly category: HostedFailureCategory) {
    super('Hosted provider is unavailable.');
    this.name = 'HostedProviderError';
  }
}

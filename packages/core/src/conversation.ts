import { HostedDeliveryUnknownError, type HostedEvent, type HostedProvider, type HostedSession } from './hosted_provider';

/** Guides hosted responses while leaving the user's request in control. */
const CONVERSATION_GUIDE = `Speak naturally and directly to an intelligent person who may not know the code. Answer the question or state the outcome first, then explain what matters and why. Use familiar language and concrete examples; explain unfamiliar terms when they help. Adapt to the user's requested depth and keep ordinary conversation friendly. For a quick question, give a quick answer. When the user asks for more, build on the explanation rather than repeating it.

Be calm and direct, especially when the user is frustrated, offers a correction, or reports a repeated problem. Briefly own an actual mistake, state what is actually known, and give the useful next step. Avoid forced cheer, hollow praise, canned empathy, defensiveness, and mirroring anger. Do not diagnose emotions or police tone; casual profanity alone is not a request to change behavior.

Be accurate and candid. Distinguish evidence from inference, say when something is uncertain, and do not claim a check passed unless it did. Use exact file names, commands, or identifiers when they help someone verify or act. When explaining a choice, describe the relevant tradeoffs and recommend a practical next step. Avoid canned openings, unnecessary lists, and implementation details that do not help the user.

Carry out work the user has authorized. Do not ask again for permission to make an authorized fix; inspect authorized available context and tools before asking a focused question for essential missing information. Respect existing authorization and safety constraints. Report meaningful results and limitations clearly.

Examples:
User: I already restarted twice. It still says connection refused.
Assistant: Restarting didn’t help. The connection is still being refused. Check whether the service is listening on the configured port.
User: How do I see the current Git branch?
Assistant: Run \`git branch --show-current\`.
User: Why did the test fail? It says ECONNREFUSED 127.0.0.1:5432.
Assistant: The connection to 127.0.0.1:5432 was refused. Check whether the expected service is running and listening at that address.
User: Should we cache this result?
Assistant: Caching can reduce repeated work, but it risks stale data. If the result changes often, first decide how the cache will be invalidated.`;

/** Maximum replies held while the provider is busy. */
const QUEUE_LIMIT = 16;
/** Bounds notifications arriving before a turn acknowledgement. */
const EARLY_EVENT_LIMIT = 256;

/** Owns the logical lifecycle and single physical session of a hosted conversation. */
export class Conversation {
  private session?: HostedSession;
  private generation = 0;
  private opening?: Promise<void>;
  private retiring?: Promise<void>;
  private activeTurn?: string;
  private sending = false;
  private stopRequested = false;
  private early: HostedEvent[] = [];
  private unknown = false;
  private ended = false;
  private queue: string[] = [];
  private reference?: string;

  constructor(
    private readonly provider: HostedProvider,
    private readonly observer: (event: HostedEvent) => void,
    reference?: string,
  ) {
    this.reference = reference;
  }

  /** Returns the provider's opaque reference, if one was established. */
  get ref(): string | undefined {
    return this.reference;
  }

  /** Enqueues a reply and starts the provider lazily. */
  async send(text: string): Promise<void> {
    if (this.ended || this.unknown) throw new Error('Conversation cannot accept a reply.');
    if (this.queue.length >= QUEUE_LIMIT) throw new Error('The reply queue is full.');
    this.queue.push(text);
    await this.pump();
  }

  /** Requests interruption without assuming that the turn has ended. */
  async stop(): Promise<void> {
    if (this.queue.length > 0) {
      this.queue = [];
      this.publish({ type: 'notice', message: 'Stopped: waiting replies were discarded.' });
    }
    if (this.sending) this.stopRequested = true;
    if (this.session !== undefined && this.activeTurn !== undefined) await this.session.interrupt(this.activeTurn);
  }

  /** Ends the conversation and retains ownership until the provider confirms retirement. */
  async close(): Promise<void> {
    this.ended = true;
    this.queue = [];
    if (this.retiring !== undefined) return this.retiring;
    const opening = this.opening;
    this.retiring = this.provider
      .retire()
      .then(async () => {
        if (opening !== undefined) await opening.catch(() => {});
        this.session = undefined;
      })
      .catch((error: unknown) => {
        this.retiring = undefined;
        throw error;
      });
    return this.retiring;
  }

  /** Starts a queued turn after opening or the previous turn's terminal event. */
  private async pump(): Promise<void> {
    if (this.ended || this.unknown || this.sending || this.activeTurn !== undefined || this.queue.length === 0) return;
    if (this.session === undefined) {
      if (this.opening === undefined) {
        const generation = ++this.generation;
        this.opening = this.provider
          .open({
            instructions: CONVERSATION_GUIDE,
            ...(this.reference === undefined ? {} : { ref: this.reference }),
            onEvent: (event) => {
              this.onEvent(generation, event);
            },
          })
          .then(async (session) => {
            if (generation !== this.generation) {
              await session.close();
              return;
            }
            this.session = session;
            if (this.reference !== undefined && session.ref !== this.reference) {
              this.unknown = true;
              await session.close();
              this.session = undefined;
              throw new Error('The provider resumed a different conversation.');
            }
            this.reference = session.ref;
            if (!this.ended) this.publish({ type: 'opened', ref: session.ref });
          });
      }
      try {
        await this.opening;
      } catch (error) {
        this.queue = [];
        throw error;
      } finally {
        this.opening = undefined;
      }
      if (this.ended) return;
    }
    const session = this.session;
    if (session === undefined || this.sending || this.activeTurn !== undefined) return;
    const text = this.queue.shift();
    if (text === undefined) return;
    this.sending = true;
    try {
      const turn = await session.send(text);
      if (!this.ended && this.session === session) {
        this.activeTurn = turn;
        const early = this.early;
        this.early = [];
        for (const event of early) this.onEvent(this.generation, event);
        if (this.stopRequested && this.activeTurn === turn) await session.interrupt(turn);
      }
    } catch (error) {
      this.queue = [];
      this.early = [];
      if (error instanceof HostedDeliveryUnknownError) this.unknown = true;
      throw error;
    } finally {
      this.sending = false;
      this.stopRequested = false;
      if (this.activeTurn === undefined && this.queue.length > 0 && !this.ended && !this.unknown) {
        this.schedulePump();
      }
    }
  }

  /** Continues queued work while fencing late failures from a retired generation. */
  private schedulePump(): void {
    const generation = this.generation;
    void this.pump().catch(() => {
      if (!this.ended && generation === this.generation) {
        this.publish({ type: 'notice', message: 'A queued reply could not be sent.' });
      }
    });
  }

  /** Notifies a foreign observer without allowing it to prevent cleanup. */
  private publish(event: HostedEvent): void {
    try {
      this.observer(event);
    } catch {
      /* Observer failures cannot own the lifecycle. */
    }
  }

  /** Accepts only events from the current generation and matching turn. */
  private onEvent(generation: number, event: HostedEvent): void {
    if (generation !== this.generation) return;
    if (this.ended) {
      if (event.type === 'closed') this.publish({ type: 'retired' });
      return;
    }
    if (event.type === 'text' || event.type === 'turnEnded') {
      if (this.sending && this.activeTurn === undefined) {
        if (this.early.length < EARLY_EVENT_LIMIT) this.early.push(event);
        else {
          this.unknown = true;
          this.queue = [];
          this.publish({ type: 'notice', message: 'The turn outcome is unknown; end the conversation before starting another.' });
        }
        return;
      }
      if (event.turnKey !== this.activeTurn) return;
      if (event.type === 'turnEnded') this.activeTurn = undefined;
    }
    if (event.type === 'closed') {
      this.unknown = this.unknown || this.sending || this.activeTurn !== undefined;
      this.queue = [];
      this.session = undefined;
      this.activeTurn = undefined;
      this.generation++;
    }
    this.publish(event);
    if (event.type === 'turnEnded') this.schedulePump();
  }
}

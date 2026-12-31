import { RequestError } from "@agentclientprotocol/sdk/unstable";

interface SessionSlot {
  owner?: SessionLease;
  exclusive?: "fork" | "delete";
}

interface SessionHooks {
  /** Stop the runtime first so a blocked turn can settle. */
  stop(): Promise<void>;
  /** Release paths and bridges only after the operation has settled. */
  dispose(): Promise<void>;
}

export class SessionLease {
  private operation?: Promise<void>;
  private closing?: Promise<void>;
  private hooks?: SessionHooks;

  constructor(
    readonly sessionId: string,
    private readonly slot: SessionSlot,
    private readonly release: () => void,
  ) {}

  setHooks(hooks: SessionHooks): void {
    this.assertCurrent();
    this.hooks = hooks;
  }

  isCurrent(): boolean {
    return !this.closing && this.slot.owner === this;
  }

  assertCurrent(message = "Session closed."): void {
    if (!this.isCurrent()) throw RequestError.invalidParams(message);
  }

  isBusy(): boolean {
    // A closing owner may be replaced, but its successor must await evict().
    return !this.closing && !!this.operation;
  }

  async runBusy<T>(fn: () => Promise<T>, busyMessage?: string): Promise<T> {
    this.assertCurrent();
    if (this.slot.exclusive || this.operation) {
      throw RequestError.invalidParams(busyMessage ?? `Session "${this.sessionId}" is currently busy.`);
    }
    // Reserve before invoking user code, including its synchronous prefix.
    const done = Promise.withResolvers<void>();
    this.operation = done.promise;
    try {
      return await fn();
    } finally {
      this.operation = undefined;
      done.resolve();
    }
  }

  evict(): Promise<void> {
    // Invalidate synchronously. A later owner can chain onto this same teardown
    // even if the current owner is itself still waiting for its predecessor.
    return this.closing ??= Promise.resolve().then(async () => {
      try {
        await this.hooks?.stop();
      } finally {
        await this.operation;
        await this.hooks?.dispose();
      }
    }).finally(this.release);
  }
}

/** One owner per session, shared by every ACP channel on this server. */
export class AcpSessionManager {
  private readonly slots = new Map<string, SessionSlot>();

  private slotFor(sessionId: string, busyMessage: string): SessionSlot {
    const slot = this.slots.get(sessionId) ?? {};
    if (slot.exclusive || slot.owner?.isBusy()) {
      throw RequestError.invalidParams(busyMessage);
    }
    this.slots.set(sessionId, slot);
    return slot;
  }

  private prune(sessionId: string, slot: SessionSlot): void {
    if (!slot.owner && !slot.exclusive) this.slots.delete(sessionId);
  }

  /** Claim and prepare as one exclusive operation. On failure, drain outside
   * runBusy so teardown never waits on the operation that requested it. */
  async claim<T>(
    sessionId: string,
    busyMessage: string,
    prepare: (lease: SessionLease) => Promise<T>,
    channel: Map<string, SessionLease>,
  ): Promise<T> {
    const slot = this.slotFor(sessionId, busyMessage);
    const previous = slot.owner;
    const lease = new SessionLease(sessionId, slot, () => {
      if (channel.get(sessionId) === lease) channel.delete(sessionId);
      if (slot.owner === lease) slot.owner = undefined;
      this.prune(sessionId, slot);
    });
    // Both indexes must see the pending owner before the first await. This
    // includes close/disconnect while an idle predecessor is shutting down.
    slot.owner = lease;
    channel.set(sessionId, lease);
    try {
      return await lease.runBusy(async () => {
        if (previous) await previous.evict();
        lease.assertCurrent();
        const result = await prepare(lease);
        lease.assertCurrent();
        return result;
      });
    } catch (error) {
      await lease.evict();
      throw error;
    }
  }

  /** Fork reads a stable parent, delete first detaches the idle owner. Both
   * reserve the slot even when no channel is currently attached. */
  async withIdleSession<T>(
    sessionId: string,
    operation: "fork" | "delete",
    busyMessage: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const slot = this.slotFor(sessionId, busyMessage);
    slot.exclusive = operation;
    try {
      if (slot.owner && (operation === "delete" || !slot.owner.isCurrent())) {
        await slot.owner.evict();
      }
      return await fn();
    } finally {
      slot.exclusive = undefined;
      this.prune(sessionId, slot);
    }
  }
}

import { RequestError } from "@agentclientprotocol/sdk/unstable";
import type { AppDatabase } from "../db/index.ts";

export interface SessionLease {
  readonly sessionId: string;
  /** True while this lease still owns the session slot and has not been evicted. */
  isCurrent(): boolean;
  /** Throws invalidParams if this lease has been evicted or closed. */
  assertCurrent(message?: string): void;
  /** True while setup is pending, an operation is in flight, or a fork is reading the session. */
  isBusy(): boolean;
  /** Marks initial session setup complete so idle cross-connection handoff is allowed. */
  markReady(): void;
  /**
   * Runs an async session operation while marking the lease busy and registering
   * it for teardown draining. Rejects immediately if the lease is stale or a fork
   * is currently reading this session.
   */
  runBusy<T>(fn: () => Promise<T>, busyMessage?: string): Promise<T>;
  /**
   * Awaits all currently tracked `runBusy` operations to settle. Called during
   * teardown after aborting active runtimes so late callbacks cannot mutate DB
   * or leak resources after the slot is released.
   */
  drainInFlight(): Promise<void>;
  /** Idempotently evicts this lease, runs its teardown once, and releases the slot. */
  evict(): Promise<void>;
}

export interface ClaimSessionOptions {
  busyMessage: string;
  onAbort?: () => void;
  onDispose?: (lease: SessionLease) => Promise<void>;
}

interface InternalLease extends SessionLease {
  setHooks(hooks: {
    onAbort?: () => void;
    onDispose?: (lease: SessionLease) => Promise<void>;
  }): void;
}

interface SessionSlot {
  active: InternalLease | null;
  activeForks: number;
  disposing: Promise<void> | null;
}

/**
 * Server-wide coordinator for ACP session ownership across connections.
 *
 * Enforces single-owner execution per `sessionId`, idle handoff with complete
 * teardown serialization, fork read guards, and in-flight operation draining.
 */
export class AcpSessionManager {
  private readonly slots = new Map<string, SessionSlot>();

  private getOrCreateSlot(sessionId: string): SessionSlot {
    let slot = this.slots.get(sessionId);
    if (!slot) {
      slot = { active: null, activeForks: 0, disposing: null };
      this.slots.set(sessionId, slot);
    }
    return slot;
  }

  private pruneSlot(sessionId: string, slot: SessionSlot): void {
    if (
      slot.active === null &&
      slot.activeForks === 0 &&
      slot.disposing === null &&
      this.slots.get(sessionId) === slot
    ) {
      this.slots.delete(sessionId);
    }
  }

  isBusy(sessionId: string): boolean {
    const slot = this.slots.get(sessionId);
    if (!slot) return false;
    return slot.activeForks > 0 || (slot.active?.isBusy() ?? false);
  }

  hasActiveFork(sessionId: string): boolean {
    return (this.slots.get(sessionId)?.activeForks ?? 0) > 0;
  }

  async claim(
    sessionId: string,
    options: ClaimSessionOptions,
  ): Promise<InternalLease> {
    const slot = this.getOrCreateSlot(sessionId);
    if (slot.activeForks > 0 || slot.active?.isBusy()) {
      throw RequestError.invalidParams(options.busyMessage);
    }

    const previous = slot.active;
    const priorDisposal = slot.disposing;

    let pending = true;
    let evicted = false;
    let busyCount = 0;
    let disposePromise: Promise<void> | null = null;
    const inFlight = new Set<Promise<void>>();
    let onAbort = options.onAbort;
    let onDispose = options.onDispose;

    const lease: InternalLease = {
      sessionId,
      setHooks: (hooks) => {
        if (hooks.onAbort) onAbort = hooks.onAbort;
        if (hooks.onDispose) onDispose = hooks.onDispose;
      },
      isCurrent: () => !evicted && slot.active === lease,
      assertCurrent: (message = "Session closed.") => {
        if (evicted || slot.active !== lease) {
          throw RequestError.invalidParams(message);
        }
      },
      isBusy: () => {
        if (evicted) return false;
        return pending || busyCount > 0;
      },
      markReady: () => {
        pending = false;
      },
      runBusy: async <T>(fn: () => Promise<T>, busyMessage?: string): Promise<T> => {
        lease.assertCurrent();
        if (slot.activeForks > 0) {
          throw RequestError.invalidParams(
            busyMessage ?? `Session "${sessionId}" is currently busy.`,
          );
        }
        busyCount += 1;
        const op = fn();
        const settled = op.then(
          () => undefined,
          () => undefined,
        );
        inFlight.add(settled);
        try {
          return await op;
        } finally {
          inFlight.delete(settled);
          busyCount -= 1;
        }
      },
      drainInFlight: async () => {
        while (inFlight.size > 0) {
          await Promise.allSettled(Array.from(inFlight));
        }
      },
      evict: () => {
        if (disposePromise) return disposePromise;
        evicted = true;
        pending = false;
        onAbort?.();

        let run!: Promise<void>;
        run = (async () => {
          try {
            if (onDispose) {
              await onDispose(lease);
            } else {
              await lease.drainInFlight();
            }
          } finally {
            if (slot.active === lease) {
              slot.active = null;
            }
            if (slot.disposing === run) {
              slot.disposing = null;
            }
            this.pruneSlot(sessionId, slot);
          }
        })();

        disposePromise = run;
        slot.disposing = run;
        return run;
      },
    };

    // Synchronously install the pending lease before awaiting prior teardown so
    // concurrent callers immediately observe the session as busy.
    slot.active = lease;

    try {
      if (previous) {
        await previous.evict();
      } else if (priorDisposal) {
        await priorDisposal;
      }
    } catch (err) {
      await lease.evict();
      throw err;
    }

    return lease;
  }

  async withForkRead<T>(
    sessionId: string,
    busyMessage: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const slot = this.getOrCreateSlot(sessionId);
    if (slot.active?.isBusy()) {
      throw RequestError.invalidParams(busyMessage);
    }
    slot.activeForks += 1;
    try {
      if (slot.disposing) {
        await slot.disposing;
      }
      if (slot.active?.isBusy()) {
        throw RequestError.invalidParams(busyMessage);
      }
      return await fn();
    } finally {
      slot.activeForks -= 1;
      this.pruneSlot(sessionId, slot);
    }
  }

  async withExclusiveDelete<T>(
    sessionId: string,
    busyMessage: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const lease = await this.claim(sessionId, { busyMessage });
    try {
      return await fn();
    } finally {
      await lease.evict();
    }
  }
}

const defaultManagersByDb = new WeakMap<AppDatabase, AcpSessionManager>();

/**
 * Uses the explicitly injected `AcpSessionManager` when provided, falling back
 * to a per-database default instance for direct callers and unit tests.
 */
export function resolveSessionManager(
  explicit: AcpSessionManager | undefined,
  db: AppDatabase,
): AcpSessionManager {
  if (explicit) return explicit;
  let manager = defaultManagersByDb.get(db);
  if (!manager) {
    manager = new AcpSessionManager();
    defaultManagersByDb.set(db, manager);
  }
  return manager;
}

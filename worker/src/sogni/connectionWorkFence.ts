export interface ConnectionWorkLease {
  isCurrent(): boolean;
  settle(): void;
}

export interface ClosedConnectionGeneration {
  generation: number;
  settled: Promise<void>;
}

/**
 * Owns the no-gap boundary between work accepted on one Socket connection and
 * work accepted after reconnect. JavaScript advances the generation
 * synchronously on close; a lease can therefore either prove it is current or
 * settle as stale, but can never become current again.
 */
export class ConnectionWorkFence {
  private generation = 0;
  private readonly pendingByGeneration = new Map<number, Set<Promise<void>>>();

  accept(): ConnectionWorkLease {
    const acceptedGeneration = this.generation;
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const pending = this.pendingByGeneration.get(acceptedGeneration) || new Set<Promise<void>>();
    pending.add(settled);
    this.pendingByGeneration.set(acceptedGeneration, pending);

    let didSettle = false;
    return {
      isCurrent: () => acceptedGeneration === this.generation,
      settle: () => {
        if (didSettle) return;
        didSettle = true;
        pending.delete(settled);
        if (pending.size === 0) this.pendingByGeneration.delete(acceptedGeneration);
        resolveSettled();
      },
    };
  }

  closeCurrentGeneration(): ClosedConnectionGeneration {
    const closedGeneration = this.generation;
    const pending = Array.from(this.pendingByGeneration.get(closedGeneration) || []);
    this.generation += 1;
    return {
      generation: closedGeneration,
      settled: Promise.allSettled(pending).then(() => undefined),
    };
  }
}

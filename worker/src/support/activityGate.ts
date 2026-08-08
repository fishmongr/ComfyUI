export type WorkerActivityKind = 'startup' | 'job' | 'background-download';

export interface WorkerActivitySnapshot {
  draining: boolean;
  activeActivityCount: number;
  activeJobIds: string[];
  backgroundDownloadCount: number;
}

export interface WorkerActivityLease {
  readonly kind: WorkerActivityKind;
  readonly id: string;
  readonly signal: AbortSignal;
  settle(): void;
}

export interface WorkerDrainLease {
  readonly settled: Promise<void>;
  cancel(): void;
}

interface ActiveWorkerActivity {
  kind: WorkerActivityKind;
  id: string;
  controller: AbortController;
}

/**
 * Owns the worker-wide admission boundary used by remote lifecycle operations.
 * Acquiring work and beginning a drain are both synchronous, so a job can
 * never slip into setup between the idle check and the readiness hold.
 */
export class WorkerActivityGate {
  private readonly activities = new Map<number, ActiveWorkerActivity>();
  private nextActivityId = 1;
  private draining = false;
  private drainPromise: Promise<void> | null = null;
  private resolveDrain: (() => void) | null = null;

  tryAcquire(kind: WorkerActivityKind, id: string): WorkerActivityLease | null {
    if (this.draining) return null;

    return this.acquire(kind, id);
  }

  private acquire(kind: WorkerActivityKind, id: string): WorkerActivityLease {
    const activityId = this.nextActivityId++;
    const controller = new AbortController();
    this.activities.set(activityId, { kind, id, controller });

    let settled = false;
    return {
      kind,
      id,
      signal: controller.signal,
      settle: () => {
        if (settled) return;
        settled = true;
        this.activities.delete(activityId);
        this.resolveDrainIfIdle();
      },
    };
  }

  tryAcquireJob(jobId: string): WorkerActivityLease | null {
    return this.tryAcquire('job', jobId);
  }

  tryAcquireStartup(id: string): WorkerActivityLease | null {
    return this.tryAcquire('startup', id);
  }

  tryAcquireBackgroundDownload(id: string): WorkerActivityLease | null {
    return this.tryAcquire('background-download', id);
  }

  /**
   * Extend an already-admitted job through cancellation verification. This is
   * allowed during a drain only when that job is still represented in the
   * gate, so cleanup cannot disappear between run() settlement and the final
   * ComfyUI queue check.
   */
  extendJobCleanup(jobId: string): WorkerActivityLease | null {
    const admitted = [...this.activities.values()].some(
      (activity) => activity.kind === 'job' && activity.id === jobId,
    );
    return admitted ? this.acquire('job', jobId) : null;
  }

  cancelJob(jobId: string): boolean {
    let cancelled = false;
    for (const activity of this.activities.values()) {
      if (activity.kind === 'job' && activity.id === jobId) {
        activity.controller.abort();
        cancelled = true;
      }
    }
    return cancelled;
  }

  /**
   * Atomically stop all new admissions and return a promise that resolves only
   * after work admitted before the drain has completed its outer cleanup.
   */
  tryBeginDrain(): WorkerDrainLease | null {
    if (this.draining) return null;
    this.draining = true;
    this.drainPromise = new Promise<void>((resolve) => {
      this.resolveDrain = resolve;
    });
    this.resolveDrainIfIdle();

    let cancelled = false;
    return {
      settled: this.drainPromise,
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        const resolve = this.resolveDrain;
        this.draining = false;
        this.resolveDrain = null;
        this.drainPromise = null;
        resolve?.();
      },
    };
  }

  snapshot(): WorkerActivitySnapshot {
    const activeJobIds = new Set<string>();
    let backgroundDownloadCount = 0;
    for (const activity of this.activities.values()) {
      if (activity.kind === 'job') activeJobIds.add(activity.id);
      else if (activity.kind === 'background-download') backgroundDownloadCount++;
    }
    return {
      draining: this.draining,
      activeActivityCount: this.activities.size,
      activeJobIds: [...activeJobIds],
      backgroundDownloadCount,
    };
  }

  private resolveDrainIfIdle(): void {
    if (!this.draining || this.activities.size !== 0 || !this.resolveDrain) return;
    const resolve = this.resolveDrain;
    this.resolveDrain = null;
    resolve();
  }
}

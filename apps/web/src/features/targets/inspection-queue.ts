export type QueuedTask = {
  key: string;
  run: () => Promise<void>;
  resolve: () => void;
};

/**
 * Bounded FIFO concurrency scheduler for service inspection requests.
 * Enqueues tasks without executing callbacks synchronously before the caller
 * registers its tracking token (preventing the stale-token early-exit wedge).
 */
export class InspectionQueue {
  private activeCount = 0;
  private readonly pending: QueuedTask[] = [];
  private readonly maxConcurrent: number;

  constructor(maxConcurrent: number) {
    this.maxConcurrent = maxConcurrent;
  }

  enqueue(key: string, run: () => Promise<void>): Promise<void> {
    return new Promise<void>(resolve => {
      this.pending.push({ key, run, resolve });
      queueMicrotask(() => this.drain());
    });
  }

  private drain() {
    while (this.activeCount < this.maxConcurrent && this.pending.length > 0) {
      const next = this.pending.shift()!;
      this.activeCount += 1;
      Promise.resolve()
        .then(() => next.run())
        .catch(() => {})
        .finally(() => {
          this.activeCount -= 1;
          next.resolve();
          this.drain();
        });
    }
  }
}

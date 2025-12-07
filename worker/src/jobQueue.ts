import { logger } from './logger.js';

type JobFn = () => Promise<void>;

export class JobQueue {
  private active = 0;
  private readonly queue: JobFn[] = [];

  constructor(private readonly maxConcurrent: number) {}

  enqueue(task: JobFn) {
    this.queue.push(task);
    this.runNext();
  }

  private runNext() {
    if (this.active >= this.maxConcurrent) {
      return;
    }
    const task = this.queue.shift();
    if (!task) {
      return;
    }
    this.active += 1;
    task()
      .catch((error) => {
        logger.error('Job task failed', { error: (error as Error).message });
      })
      .finally(() => {
        this.active -= 1;
        this.runNext();
      });
  }
}


/**
 * Serialize maintenance and coalesce timer ticks: at most one pending run per
 * job, rather than retaining an ever-growing promise queue while ingest is slow.
 */
export class MaintenanceJobs {
  private tail: Promise<void> = Promise.resolve();
  private pending = new Map<string, Promise<void>>();

  run(name: string, work: () => Promise<void>): Promise<void> {
    const pending = this.pending.get(name);
    if (pending) return pending;
    const next = this.tail.then(work).finally(() => this.pending.delete(name));
    this.pending.set(name, next);
    // Keep the queue usable after failure; the caller receives the rejection.
    this.tail = next.catch(() => {});
    return next;
  }

  async idle(): Promise<void> {
    await this.tail;
  }
}

const MAX_BYTES = 128 * 1024 * 1024;

/** Holds the pieces of a live stream that a sender delivers, until the video reader takes them. */
export class SegmentInbox {
  private queue: Buffer[] = [];
  private bytes = 0;
  private wake = () => {};
  /** When the oldest waiting piece came in. */
  oldestAt = 0;

  push(segment: Buffer): void {
    if (!this.queue.length) this.oldestAt = Date.now();
    this.queue.push(segment);
    this.bytes += segment.length;
    while (this.bytes > MAX_BYTES && this.queue.length > 1) this.bytes -= this.queue.shift()!.length;
    this.wake();
  }

  /** Resolves when something is waiting, or when the signal is aborted. */
  async arrival(signal: AbortSignal): Promise<void> {
    while (!this.queue.length && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => {
          signal.removeEventListener('abort', done);
          resolve();
        };
        this.wake = done;
        signal.addEventListener('abort', done);
      });
    }
  }

  async *read(signal: AbortSignal): AsyncGenerator<Buffer> {
    for (;;) {
      await this.arrival(signal);
      if (signal.aborted) return;
      const segment = this.queue.shift()!;
      this.bytes -= segment.length;
      yield segment;
    }
  }
}

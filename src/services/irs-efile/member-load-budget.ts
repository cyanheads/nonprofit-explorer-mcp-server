/**
 * @fileoverview Limit the combined declared sizes of IRS members in flight.
 * @module services/irs-efile/member-load-budget
 */

/**
 * Small returns can load together. FIFO admission keeps a large return from
 * starving while unrelated callers page through smaller ones.
 */
export class MemberLoadBudget {
  #availableBytes: number;
  readonly #waiting = new Set<() => boolean>();

  constructor(capacityBytes: number) {
    this.#availableBytes = capacityBytes;
  }

  /** Reserve a prevalidated member until the caller releases it after parsing. */
  reserve(bytes: number, signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const admit = () => {
        if (bytes > this.#availableBytes) return false;
        this.#waiting.delete(admit);
        signal.removeEventListener('abort', cancel);
        this.#availableBytes -= bytes;
        resolve(() => {
          this.#availableBytes += bytes;
          this.#drain();
        });
        return true;
      };
      const cancel = () => {
        this.#waiting.delete(admit);
        reject(signal.reason);
        this.#drain();
      };
      if (this.#waiting.size === 0 && admit()) return;
      this.#waiting.add(admit);
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  #drain(): void {
    for (const admit of this.#waiting) {
      if (!admit()) break;
    }
  }
}

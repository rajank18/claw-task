import { RateLimitError } from './types.js';

export class SlidingWindowRateLimiter {
  private readonly timestamps: number[] = [];

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}

  consume(): void {
    const now = this.nowFn();
    const cutoff = now - this.windowMs;

    while (this.timestamps.length > 0 && this.timestamps[0]! <= cutoff) {
      this.timestamps.shift();
    }

    if (this.timestamps.length >= this.maxRequests) {
      const oldest = this.timestamps[0]!;
      const retryAfterMs = Math.max(1, oldest + this.windowMs - now);
      const retryAfterSeconds = Math.ceil(retryAfterMs / 1000);
      throw new RateLimitError(
        `Per-instance rate limit exceeded (${this.maxRequests} requests per ${this.windowMs}ms).`,
        retryAfterSeconds,
      );
    }

    this.timestamps.push(now);
  }

  reset(): void {
    this.timestamps.length = 0;
  }
}

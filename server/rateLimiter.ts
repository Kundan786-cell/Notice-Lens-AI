export interface RateLimiterOptions {
  windowMs?: number;
  maxRequests?: number;
  maxKeys?: number;
  now?: () => number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAt: number;
  capacityLimited?: boolean;
}

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

const DEFAULT_WINDOW_MS = 60 * 1000; // 1 minute
const DEFAULT_MAX_REQUESTS = 20;
const DEFAULT_MAX_KEYS = 1000;

/**
 * Bounded in-memory fixed-window rate limiter for single-instance protection.
 *
 * Full-capacity policy (no active eviction / fail-closed):
 * - When `buckets.size >= maxKeys`, expired buckets (`resetAt <= now`) are
 *   reclaimed first.
 * - If all `maxKeys` slots remain occupied by active, unexpired buckets, active
 *   buckets (whether blocked or partially used) are NEVER evicted. Instead, new
 *   unknown keys are rejected (`allowed: false`, `capacityLimited: true`) with
 *   `Retry-After` computed from the earliest active bucket's `resetAt`.
 * - Trade-off: Prevents key-churn attacks (e.g., IPv6 /64 rotation) from
 *   evicting blocked keys or resetting existing clients' quotas and strictly
 *   bounds memory, at the cost of temporarily rejecting unknown clients with
 *   HTTP 429 until the next active window expires.
 * - Does not persist across restarts or share state across multiple instances.
 */
export class UploadRateLimiter {
  private readonly buckets = new Map<string, RateLimitBucket>();
  private readonly windowMs: number;
  private readonly maxRequests: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(options: RateLimiterOptions = {}) {
    this.windowMs = Math.max(100, options.windowMs ?? DEFAULT_WINDOW_MS);
    this.maxRequests = Math.max(1, options.maxRequests ?? DEFAULT_MAX_REQUESTS);
    this.maxKeys = Math.max(1, options.maxKeys ?? DEFAULT_MAX_KEYS);
    this.now = options.now ?? (() => Date.now());
  }

  public purgeExpired(currentTime = this.now()): number {
    let removed = 0;
    for (const [key, bucket] of this.buckets.entries()) {
      if (bucket.resetAt <= currentTime) {
        this.buckets.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  private getEarliestResetAt(currentTime: number): number {
    let earliest = currentTime + this.windowMs;
    let found = false;
    for (const bucket of this.buckets.values()) {
      if (!found || bucket.resetAt < earliest) {
        earliest = bucket.resetAt;
        found = true;
      }
    }
    return earliest;
  }

  public consume(key: string): RateLimitDecision {
    const currentTime = this.now();
    const existing = this.buckets.get(key);

    if (existing && existing.resetAt > currentTime) {
      if (existing.count >= this.maxRequests) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((existing.resetAt - currentTime) / 1000),
        );
        return {
          allowed: false,
          limit: this.maxRequests,
          remaining: 0,
          retryAfterSeconds,
          resetAt: existing.resetAt,
        };
      }

      existing.count += 1;
      return {
        allowed: true,
        limit: this.maxRequests,
        remaining: Math.max(0, this.maxRequests - existing.count),
        retryAfterSeconds: 0,
        resetAt: existing.resetAt,
      };
    }

    if (existing) {
      this.buckets.delete(key);
    }

    if (this.buckets.size >= this.maxKeys) {
      this.purgeExpired(currentTime);
    }

    if (this.buckets.size >= this.maxKeys) {
      const earliestResetAt = this.getEarliestResetAt(currentTime);
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((earliestResetAt - currentTime) / 1000),
      );
      return {
        allowed: false,
        limit: this.maxRequests,
        remaining: 0,
        retryAfterSeconds,
        resetAt: earliestResetAt,
        capacityLimited: true,
      };
    }

    const resetAt = currentTime + this.windowMs;
    this.buckets.set(key, {count: 1, resetAt});

    return {
      allowed: true,
      limit: this.maxRequests,
      remaining: Math.max(0, this.maxRequests - 1),
      retryAfterSeconds: 0,
      resetAt,
    };
  }

  public getTrackedKeyCount(): number {
    this.purgeExpired();
    return this.buckets.size;
  }

  public clear(): void {
    this.buckets.clear();
  }
}

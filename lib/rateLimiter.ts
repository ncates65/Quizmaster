export interface RateLimitWindow {
  windowMs: number;
  maxRequests: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  resetAtMs: number;
}

export interface RateLimiterOptions {
  windows: RateLimitWindow[];
  maxKeys?: number;
  now?: () => number;
}

/**
 * In-memory multi-window sliding-window rate limiter with bounded key cardinality.
 * Designed for per-IP fairness on HTTP endpoints and WebSocket session starts.
 */
export class SlidingWindowRateLimiter {
  private readonly windows: RateLimitWindow[];
  private readonly maxWindowMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, number[]>();

  constructor(options: RateLimiterOptions) {
    if (!options.windows.length) {
      throw new Error("SlidingWindowRateLimiter requires at least one window.");
    }
    this.windows = [...options.windows].sort((a, b) => a.windowMs - b.windowMs);
    this.maxWindowMs = this.windows[this.windows.length - 1].windowMs;
    this.maxKeys = options.maxKeys ?? 10_000;
    this.now = options.now ?? (() => Date.now());
  }

  consume(key: string): RateLimitDecision {
    const currentMs = this.now();
    const oldestAllowed = currentMs - this.maxWindowMs;

    let timestamps = this.buckets.get(key) ?? [];
    if (timestamps.length > 0) {
      let firstValidIdx = 0;
      while (firstValidIdx < timestamps.length && timestamps[firstValidIdx] <= oldestAllowed) {
        firstValidIdx++;
      }
      if (firstValidIdx > 0) {
        timestamps = timestamps.slice(firstValidIdx);
      }
    }

    // Check every configured window before recording the request
    let blockingWindow: RateLimitWindow | null = null;
    let blockingRetryMs = 0;
    let minRemaining = Number.POSITIVE_INFINITY;
    let primaryLimit = this.windows[0].maxRequests;
    let primaryResetMs = currentMs + this.windows[0].windowMs;

    for (const win of this.windows) {
      const cutoff = currentMs - win.windowMs;
      let countInWindow = 0;
      let oldestInWindow = currentMs;

      for (let i = timestamps.length - 1; i >= 0; i--) {
        if (timestamps[i] > cutoff) {
          countInWindow++;
          oldestInWindow = timestamps[i];
        } else {
          break;
        }
      }

      if (countInWindow >= win.maxRequests) {
        const retryMs = Math.max(1000, oldestInWindow + win.windowMs - currentMs);
        if (retryMs > blockingRetryMs) {
          blockingRetryMs = retryMs;
          blockingWindow = win;
        }
      } else {
        const remainingAfterThis = win.maxRequests - countInWindow - 1;
        if (remainingAfterThis < minRemaining) {
          minRemaining = remainingAfterThis;
          primaryLimit = win.maxRequests;
          primaryResetMs = (countInWindow > 0 ? oldestInWindow : currentMs) + win.windowMs;
        }
      }
    }

    if (blockingWindow) {
      // Refresh LRU position if key still has active timestamps
      this.buckets.delete(key);
      if (timestamps.length > 0) {
        this.buckets.set(key, timestamps);
      }
      return {
        allowed: false,
        limit: blockingWindow.maxRequests,
        remaining: 0,
        retryAfterSeconds: Math.ceil(blockingRetryMs / 1000),
        resetAtMs: currentMs + blockingRetryMs,
      };
    }

    timestamps.push(currentMs);
    this.buckets.delete(key);
    this.buckets.set(key, timestamps);
    this.enforceMaxKeys(currentMs);

    return {
      allowed: true,
      limit: primaryLimit,
      remaining: Math.max(0, Number.isFinite(minRemaining) ? minRemaining : 0),
      retryAfterSeconds: 0,
      resetAtMs: primaryResetMs,
    };
  }

  private enforceMaxKeys(currentMs: number): void {
    if (this.buckets.size <= this.maxKeys) return;

    const cutoff = currentMs - this.maxWindowMs;
    for (const [k, ts] of this.buckets) {
      if (ts.length === 0 || ts[ts.length - 1] <= cutoff) {
        this.buckets.delete(k);
      }
      if (this.buckets.size <= this.maxKeys) return;
    }

    // If still above cap under an active flood, evict oldest-touched keys (Map insertion order)
    while (this.buckets.size > this.maxKeys) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
  }

  get trackedKeyCount(): number {
    return this.buckets.size;
  }
}

export interface SessionAcquireResult {
  allowed: boolean;
  reason?: "per_client_limit" | "global_limit";
}

/**
 * Tracks concurrent active Live Voice WebSocket sessions per client and globally.
 */
export class ActiveSessionTracker {
  private readonly maxPerClient: number;
  private readonly maxGlobal: number;
  private readonly activeByClient = new Map<string, number>();
  private globalActive = 0;

  constructor(options: { maxPerClient: number; maxGlobal: number }) {
    this.maxPerClient = options.maxPerClient;
    this.maxGlobal = options.maxGlobal;
  }

  acquire(clientKey: string): SessionAcquireResult {
    if (this.globalActive >= this.maxGlobal) {
      return { allowed: false, reason: "global_limit" };
    }
    const currentClientCount = this.activeByClient.get(clientKey) ?? 0;
    if (currentClientCount >= this.maxPerClient) {
      return { allowed: false, reason: "per_client_limit" };
    }
    this.activeByClient.set(clientKey, currentClientCount + 1);
    this.globalActive += 1;
    return { allowed: true };
  }

  release(clientKey: string): void {
    const current = this.activeByClient.get(clientKey) ?? 0;
    if (current <= 0) return;
    if (current === 1) {
      this.activeByClient.delete(clientKey);
    } else {
      this.activeByClient.set(clientKey, current - 1);
    }
    this.globalActive = Math.max(0, this.globalActive - 1);
  }

  getCounts(clientKey: string): { clientActive: number; globalActive: number } {
    return {
      clientActive: this.activeByClient.get(clientKey) ?? 0,
      globalActive: this.globalActive,
    };
  }
}

export function normalizeIp(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("::ffff:")) {
    return trimmed.slice(7);
  }
  return trimmed || "unknown";
}

/**
 * Extracts client IP while preventing leftmost X-Forwarded-For spoofing.
 * When `trustProxyHops >= 1` (e.g., behind Cloud Run's single reverse proxy),
 * selects the proxy-appended IP `trustProxyHops` from the right of X-Forwarded-For.
 */
export function extractClientIp(
  req: {
    headers: Record<string, string | string[] | undefined>;
    socket?: { remoteAddress?: string | undefined };
  },
  trustProxyHops: number = 1,
): string {
  const xffHeader = req.headers["x-forwarded-for"];
  const xffString = Array.isArray(xffHeader) ? xffHeader.join(",") : xffHeader;

  if (trustProxyHops > 0 && typeof xffString === "string" && xffString.trim()) {
    const hops = xffString
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    if (hops.length > 0) {
      const idx = Math.max(0, hops.length - trustProxyHops);
      return normalizeIp(hops[idx]);
    }
  }

  return normalizeIp(req.socket?.remoteAddress || "unknown");
}

export function formatRetryWait(seconds: number): string {
  if (seconds <= 1) return "a moment";
  if (seconds < 60) return `${seconds} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

export const RATE_LIMIT_DEFAULTS = {
  questionWindows: [
    { windowMs: 60_000, maxRequests: 15 },
    { windowMs: 60 * 60_000, maxRequests: 100 },
  ] satisfies RateLimitWindow[],
  speechWindows: [
    { windowMs: 60_000, maxRequests: 30 },
    { windowMs: 60 * 60_000, maxRequests: 200 },
  ] satisfies RateLimitWindow[],
  liveSessionStartWindows: [
    { windowMs: 15 * 60_000, maxRequests: 8 },
    { windowMs: 24 * 60 * 60_000, maxRequests: 30 },
  ] satisfies RateLimitWindow[],
  liveMessagesPerSecond: 25,
  liveMaxConcurrentPerClient: 2,
  liveMaxConcurrentGlobal: 20,
  liveMaxSessionDurationMs: 10 * 60_000, // 10 minutes per Live Voice session
};

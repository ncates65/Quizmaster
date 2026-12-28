import test from "node:test";
import assert from "node:assert/strict";
import {
  ActiveSessionTracker,
  SlidingWindowRateLimiter,
  extractClientIp,
  formatRetryWait,
} from "./rateLimiter";

test("SlidingWindowRateLimiter enforces burst limit and recovers after window expires", () => {
  let now = 1_000_000;
  const limiter = new SlidingWindowRateLimiter({
    windows: [{ windowMs: 60_000, maxRequests: 3 }],
    now: () => now,
  });

  const r1 = limiter.consume("1.2.3.4");
  assert.equal(r1.allowed, true);
  assert.equal(r1.remaining, 2);

  now += 10_000;
  assert.equal(limiter.consume("1.2.3.4").allowed, true);
  now += 10_000;
  const r3 = limiter.consume("1.2.3.4");
  assert.equal(r3.allowed, true);
  assert.equal(r3.remaining, 0);

  // 4th request inside the 60s window is rejected with ~40s Retry-After
  const r4 = limiter.consume("1.2.3.4");
  assert.equal(r4.allowed, false);
  assert.equal(r4.remaining, 0);
  assert.equal(r4.retryAfterSeconds, 40);

  // Separate client IP is unaffected
  assert.equal(limiter.consume("5.6.7.8").allowed, true);

  // Advance past the first request's 60s window
  now += 40_001;
  assert.equal(limiter.consume("1.2.3.4").allowed, true);
});

test("SlidingWindowRateLimiter enforces multiple windows (per-minute and per-hour)", () => {
  let now = 1_000_000;
  const limiter = new SlidingWindowRateLimiter({
    windows: [
      { windowMs: 60_000, maxRequests: 2 },
      { windowMs: 3_600_000, maxRequests: 3 },
    ],
    now: () => now,
  });

  assert.equal(limiter.consume("ip").allowed, true);
  assert.equal(limiter.consume("ip").allowed, true);
  assert.equal(limiter.consume("ip").allowed, false); // blocked by per-minute limit

  now += 61_000;
  assert.equal(limiter.consume("ip").allowed, true); // 3rd request allowed

  // 4th request in same hour is blocked by hourly limit even after another minute
  now += 61_000;
  const hourlyBlocked = limiter.consume("ip");
  assert.equal(hourlyBlocked.allowed, false);
  assert.ok(hourlyBlocked.retryAfterSeconds > 3000);
});

test("SlidingWindowRateLimiter caps tracked keys to prevent unbounded memory growth", () => {
  let now = 1_000_000;
  const limiter = new SlidingWindowRateLimiter({
    windows: [{ windowMs: 60_000, maxRequests: 5 }],
    maxKeys: 3,
    now: () => now,
  });

  limiter.consume("ip-1");
  limiter.consume("ip-2");
  limiter.consume("ip-3");
  limiter.consume("ip-4");
  assert.equal(limiter.trackedKeyCount, 3);
});

test("ActiveSessionTracker enforces per-client and global concurrency caps", () => {
  const tracker = new ActiveSessionTracker({ maxPerClient: 2, maxGlobal: 3 });

  assert.deepEqual(tracker.acquire("client-a"), { allowed: true });
  assert.deepEqual(tracker.acquire("client-a"), { allowed: true });
  assert.deepEqual(tracker.acquire("client-a"), { allowed: false, reason: "per_client_limit" });

  assert.deepEqual(tracker.acquire("client-b"), { allowed: true });
  assert.deepEqual(tracker.acquire("client-c"), { allowed: false, reason: "global_limit" });

  tracker.release("client-a");
  assert.deepEqual(tracker.getCounts("client-a"), { clientActive: 1, globalActive: 2 });
  assert.deepEqual(tracker.acquire("client-c"), { allowed: true });

  // Extra release never goes negative
  tracker.release("client-z");
  assert.equal(tracker.getCounts("client-z").clientActive, 0);
});

test("extractClientIp resists leftmost X-Forwarded-For spoofing and normalizes IPv4-mapped IPv6", () => {
  // Attacker injects spoofed leftmost IP; Cloud Run appends real IP as right-most hop
  const spoofedReq = {
    headers: { "x-forwarded-for": "9.9.9.9, 203.0.113.42" },
    socket: { remoteAddress: "::ffff:10.0.0.1" },
  };
  assert.equal(extractClientIp(spoofedReq, 1), "203.0.113.42");

  // Direct local connection without X-Forwarded-For
  const localReq = {
    headers: {},
    socket: { remoteAddress: "::ffff:127.0.0.1" },
  };
  assert.equal(extractClientIp(localReq, 1), "127.0.0.1");
});

test("formatRetryWait produces readable wait times", () => {
  assert.equal(formatRetryWait(1), "a moment");
  assert.equal(formatRetryWait(25), "25 seconds");
  assert.equal(formatRetryWait(60), "1 minute");
  assert.equal(formatRetryWait(125), "3 minutes");
});

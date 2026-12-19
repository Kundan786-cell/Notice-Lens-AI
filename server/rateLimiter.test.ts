import assert from 'node:assert/strict';
import test from 'node:test';
import {UploadRateLimiter} from './rateLimiter';

test('UploadRateLimiter enforces per-key window limits and Retry-After', () => {
  let currentTime = 10_000;
  const limiter = new UploadRateLimiter({
    windowMs: 60_000,
    maxRequests: 2,
    maxKeys: 10,
    now: () => currentTime,
  });

  const first = limiter.consume('127.0.0.1');
  assert.equal(first.allowed, true);
  assert.equal(first.remaining, 1);

  const second = limiter.consume('127.0.0.1');
  assert.equal(second.allowed, true);
  assert.equal(second.remaining, 0);

  currentTime += 15_000;
  const blocked = limiter.consume('127.0.0.1');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 45);

  // Separate client IP is unaffected
  const other = limiter.consume('10.0.0.2');
  assert.equal(other.allowed, true);

  // Advance past window expiry -> allowed again
  currentTime += 45_000;
  const afterReset = limiter.consume('127.0.0.1');
  assert.equal(afterReset.allowed, true);
});

test('UploadRateLimiter bounds tracked keys and protects active/blocked quotas from key churn', () => {
  let currentTime = 50_000;
  const limiter = new UploadRateLimiter({
    windowMs: 60_000,
    maxRequests: 2,
    maxKeys: 3,
    now: () => currentTime,
  });

  // Blocked client fills key #1
  assert.equal(limiter.consume('attacker-ip').allowed, true);
  assert.equal(limiter.consume('attacker-ip').allowed, true);
  assert.equal(limiter.consume('attacker-ip').allowed, false);

  // Partially used client fills key #2 at +5s
  currentTime += 5_000;
  const partialFirst = limiter.consume('existing-user');
  assert.equal(partialFirst.allowed, true);
  assert.equal(partialFirst.remaining, 1);

  // Key #3 fills capacity at +10s
  currentTime += 5_000;
  assert.equal(limiter.consume('other-user').allowed, true);
  assert.equal(limiter.getTrackedKeyCount(), 3);

  // Key churn from unknown clients at +15s must fail closed without exceeding maxKeys
  currentTime += 5_000; // now = 65_000; earliest resetAt is attacker-ip at 110_000 -> 45s
  for (let i = 0; i < 20; i++) {
    const unknownDecision = limiter.consume(`churn-${i}`);
    assert.equal(unknownDecision.allowed, false);
    assert.equal(unknownDecision.capacityLimited, true);
    assert.equal(unknownDecision.retryAfterSeconds, 45);
    assert.equal(limiter.getTrackedKeyCount(), 3);
  }

  // Blocked key MUST remain blocked after key churn
  const stillBlocked = limiter.consume('attacker-ip');
  assert.equal(stillBlocked.allowed, false);
  assert.equal(stillBlocked.retryAfterSeconds, 45);

  // Existing unblocked client keeps its exact remaining quota (not reset by churn)
  const existingSecond = limiter.consume('existing-user');
  assert.equal(existingSecond.allowed, true);
  assert.equal(existingSecond.remaining, 0);
  assert.equal(limiter.consume('existing-user').allowed, false);

  // Once attacker-ip window expires at +45s (t = 110_000), expired slot is reclaimed
  currentTime = 110_000;
  const unknownAfterExpiry = limiter.consume('new-legit-user');
  assert.equal(unknownAfterExpiry.allowed, true);
  assert.equal(limiter.getTrackedKeyCount(), 3);
});

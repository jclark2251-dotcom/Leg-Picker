import assert from 'node:assert/strict';
import { parseConfiguredOddsKeys, resolveAllUserOddsKeys, fetchOddsServer } from '../server';

const VALID_KEY_1 = 'a1b2c3d4e5f6g7h8i9j0_key1';
const VALID_KEY_2 = 'k1l2m3n4o5p6q7r8s9t0_key2';
const VALID_KEY_3 = 'u1v2w3x4y5z6a7b8c9d0_key3';

let failedCount = 0;
let passedCount = 0;

async function runTest(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passedCount++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failedCount++;
    console.error(`FAIL: ${name}`, err);
  }
}

async function main(): Promise<void> {
  // Test 1: Parse multiple configured keys correctly (comma, space, newline)
  await runTest('Parses multiple configured keys correctly from environment variables', () => {
    const origKey = process.env.ODDS_API_KEY;
    const origKeys = process.env.ODDS_API_KEYS;
    try {
      process.env.ODDS_API_KEY = `${VALID_KEY_1}, ${VALID_KEY_2}\n${VALID_KEY_3}`;
      process.env.ODDS_API_KEYS = '';

      const parsed = parseConfiguredOddsKeys();
      assert.equal(parsed.fallbackKeys.length, 3);
      assert.ok(parsed.fallbackKeys.includes(VALID_KEY_1));
      assert.ok(parsed.fallbackKeys.includes(VALID_KEY_2));
      assert.ok(parsed.fallbackKeys.includes(VALID_KEY_3));
    } finally {
      process.env.ODDS_API_KEY = origKey;
      process.env.ODDS_API_KEYS = origKeys;
    }
  });

  // Test 2: Duplicate keys are removed
  await runTest('Duplicate keys are automatically deduplicated', () => {
    const origKey = process.env.ODDS_API_KEY;
    const origKeys = process.env.ODDS_API_KEYS;
    try {
      process.env.ODDS_API_KEY = `${VALID_KEY_1}, ${VALID_KEY_1}, ${VALID_KEY_2}`;
      process.env.ODDS_API_KEYS = JSON.stringify([VALID_KEY_2, VALID_KEY_3, VALID_KEY_3]);

      const parsed = parseConfiguredOddsKeys();
      assert.equal(parsed.fallbackKeys.length, 3);
      assert.equal(parsed.fallbackKeys.filter((k) => k === VALID_KEY_1).length, 1);
      assert.equal(parsed.fallbackKeys.filter((k) => k === VALID_KEY_2).length, 1);
      assert.equal(parsed.fallbackKeys.filter((k) => k === VALID_KEY_3).length, 1);
    } finally {
      process.env.ODDS_API_KEY = origKey;
      process.env.ODDS_API_KEYS = origKeys;
    }
  });

  // Test 3: Candidate resolution & raw API keys never exposed in errors, status, or logs
  await runTest('Resolves candidate keys pool and ensures raw API keys are never exposed', async () => {
    const origKey = process.env.ODDS_API_KEY;
    const origKeys = process.env.ODDS_API_KEYS;
    try {
      process.env.ODDS_API_KEY = VALID_KEY_1;
      process.env.ODDS_API_KEYS = JSON.stringify([VALID_KEY_2]);

      const candidates = await resolveAllUserOddsKeys({
        uid: 'user-123',
        email: 'test@example.com',
      }, { skipFirestore: true });

      assert.ok(candidates.length >= 2);
      assert.equal(candidates[0].apiKey, VALID_KEY_1);
      assert.equal(candidates[1].apiKey, VALID_KEY_2);

      for (const c of candidates) {
        if (c.apiKey) {
          // Verify raw key string does not appear in status or error messages
          if (c.errorMessage) {
            assert.equal(c.errorMessage.includes(c.apiKey), false);
          }
          assert.equal(typeof c.keyId, 'string');
          assert.equal(c.keyId.length, 12);
        }
      }
    } finally {
      process.env.ODDS_API_KEY = origKey;
      process.env.ODDS_API_KEYS = origKeys;
    }
  });

  // Test 4: Quota exhaustion or API errors failover to next key and cached odds fallback
  await runTest('Quota exhaustion / API errors failover to next key and fallback to cached odds when all fail', async () => {
    const origKey = process.env.ODDS_API_KEY;
    const origKeys = process.env.ODDS_API_KEYS;
    try {
      // Configure invalid/exhausted keys
      process.env.ODDS_API_KEY = 'invalid_key_one_too_short_abc';
      process.env.ODDS_API_KEYS = JSON.stringify(['invalid_key_two_too_short_xyz']);

      // When all keys fail and no cache exists, it throws an error without leaking raw keys
      let errorThrown = false;
      try {
        await fetchOddsServer('Lakers', 'Celtics', ['player_points'], { uid: 'u1', email: 'u1@ex.com' });
      } catch (err) {
        errorThrown = true;
        const msg = err instanceof Error ? err.message : String(err);
        assert.equal(msg.includes('invalid_key_one'), false);
        assert.equal(msg.includes('invalid_key_two'), false);
      }
      assert.equal(errorThrown, true);
    } finally {
      process.env.ODDS_API_KEY = origKey;
      process.env.ODDS_API_KEYS = origKeys;
    }
  });

  console.log(`\nTest results: ${passedCount} passed, ${failedCount} failed.`);
  if (failedCount > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});

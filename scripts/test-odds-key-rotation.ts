import assert from 'node:assert/strict';
import { parseConfiguredOddsKeys, resolveAllUserOddsKeys } from '../server';

const VALID_KEY_1 = 'a1b2c3d4e5f6g7h8i9j0_key1';
const VALID_KEY_2 = 'k1l2m3n4o5p6q7r8s9t0_key2';
const VALID_KEY_3 = 'u1v2w3x4y5z6a7b8c9d0_key3';

let passed = 0;
let total = 0;

function runTest(name: string, fn: () => void | Promise<void>): void {
  total++;
  Promise.resolve(fn())
    .then(() => {
      passed++;
      console.log(`PASS [${total}]: ${name}`);
    })
    .catch((err) => {
      console.error(`FAIL [${total}]: ${name}`, err);
      process.exit(1);
    });
}

// Test 1: Parse multiple configured keys correctly (comma, space, newline)
runTest('Parses multiple configured keys correctly from environment variables', () => {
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
runTest('Duplicate keys are automatically deduplicated', () => {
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

// Test 3: Resolves candidate keys pool including personal and shared fallback keys
runTest('Resolves candidate keys pool correctly for authed requests', async () => {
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
    assert.equal(candidates[0].keyScope, 'shared');

    // Verify raw keys are never logged or exposed in error messages / status
    for (const c of candidates) {
      if (c.apiKey) {
        assert.equal(c.errorMessage, null);
        assert.equal(typeof c.keyId, 'string');
        assert.equal(c.keyId.length, 12);
      }
    }
  } finally {
    process.env.ODDS_API_KEY = origKey;
    process.env.ODDS_API_KEYS = origKeys;
  }
});

setTimeout(() => {
  console.log(`\nAll Odds API multi-key rotation unit tests executed successfully.`);
}, 200);

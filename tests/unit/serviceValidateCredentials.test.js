/**
 * Unit tests for the service-to-service credential validation endpoint
 * (POST /api/service/validate-credentials).
 *
 * Uses a real Express router and real bcrypt hashes with an in-memory user
 * store, so the actual route logic, SQL selection and response whitelist are
 * exercised without external MySQL/Redis services.
 */

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const bcrypt = require('bcrypt');

const SERVICE_KEY = 'unit-test-service-key';
process.env.SERVICE_API_KEY = SERVICE_KEY;

const PASSWORD = 'CorrectPass123';
let passwordHash;
let users;
let poolCalls;

const mockPool = {
  execute: async (sql, params) => {
    poolCalls.push({ sql, params });
    const normalized = sql.replace(/\s+/g, ' ').trim();

    if (/^SELECT id, username, email, password_hash/i.test(normalized)) {
      const [username] = params;
      const user = users.get(username);
      return [user ? [user] : []];
    }

    if (normalized.startsWith("UPDATE users SET ban_status = 'none'")) {
      const [id] = params;
      for (const user of users.values()) {
        if (user.id === id) {
          user.ban_status = 'none';
          user.ban_reason = null;
          user.banned_by = null;
          user.ban_expires_at = null;
        }
      }
      return [{ affectedRows: 1 }];
    }

    if (normalized.startsWith('SELECT')) return [[]];
    return [{ affectedRows: 1 }];
  },
};

function installMock(relativePath, exports) {
  const id = require.resolve(relativePath);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

installMock('../../src/db', {
  pool: mockPool,
  transaction: async (fn) => fn(mockPool),
  isDuplicateError: (err) => err?.code === 'ER_DUP_ENTRY',
});
installMock('../../src/redis', { client: {} });
installMock('../../src/utils/request', { getClientIp: () => '127.0.0.1' });
installMock('../../src/utils/userAudit', { logUserAudit: () => {} });
installMock('../../src/middleware/rateLimit', {
  createRateLimiter: () => (_req, _res, next) => next(),
  createClientAwareRateLimiter: () => (_req, _res, next) => next(),
  resetRateLimit: async () => {},
});
installMock('../../src/modules/sessions/sessionManager', {
  createUserSession: async () => ({ token: 'session-token' }),
  revokeUserSession: async () => {},
});
installMock('../../src/modules/challenges/challengeManager', {
  isChallengeRequired: async () => false,
  resolveSessionId: () => 'challenge-session',
  verifyForRegistration: async () => ({ success: true }),
});
installMock('../../src/modules/notifications/notificationCenter', { create: async () => {} });
installMock('../../src/modules/auth/passwordLogin', { authenticatePassword: async () => ({ ok: false }) });
installMock('../../src/modules/emailPolicy/emailPolicyService', { checkEmail: async () => ({ allowed: true }) });
installMock('../../src/modules/config/registrationPolicy', {
  isRegistrationEnabled: async () => true,
  validatePassword: async () => null,
});

const authRouter = require('../../src/routes/auth');

let server;
let baseUrl;

function createUser(overrides = {}) {
  const user = {
    id: 101,
    username: 'alice',
    email: 'alice@example.com',
    password_hash: passwordHash,
    avatar_url: '/uploads/avatars/alice.png',
    phone_verified: 1,
    phone_verified_at: '2026-01-02 03:04:05',
    ban_status: 'none',
    ban_reason: null,
    banned_by: null,
    ban_expires_at: null,
    role: 'user',
    ...overrides,
  };
  users.set(user.username, user);
  return user;
}

async function validateCredentials(body, headers = {}) {
  const response = await fetch(`${baseUrl}/api/service/validate-credentials`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-service-api-key': SERVICE_KEY,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

before(async () => {
  passwordHash = await bcrypt.hash(PASSWORD, 4);
  const app = express();
  app.use(express.json());
  app.use('/api', authRouter);
  server = await new Promise((resolve) => {
    const value = app.listen(0, '127.0.0.1', () => resolve(value));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  delete process.env.SERVICE_API_KEY;
});

beforeEach(() => {
  users = new Map();
  poolCalls = [];
});

test('active user with valid credentials returns only whitelisted profile fields', async () => {
  createUser({ ban_reason: 'internal secret reason', banned_by: 7 });

  const { status, body } = await validateCredentials({ username: 'alice', password: PASSWORD });

  assert.equal(status, 200);
  assert.deepEqual(body, {
    valid: true,
    user: {
      id: 101,
      username: 'alice',
      email: 'alice@example.com',
      avatar_url: '/uploads/avatars/alice.png',
      phone_verified: true,
      phone_verified_at: '2026-01-02 03:04:05',
    },
  });
  const serialized = JSON.stringify(body);
  for (const field of ['password_hash', 'ban_status', 'ban_reason', 'ban_expires_at', 'banned_by', 'internal secret reason', 'role']) {
    assert.equal(serialized.includes(field), false, `response must not expose ${field}`);
  }
  const selectCall = poolCalls.find(({ sql }) => /^SELECT id, username, email, password_hash/i.test(sql));
  assert.ok(selectCall, 'expected user SELECT query');
  assert.match(selectCall.sql, /\bban_status\b/);
  assert.match(selectCall.sql, /\bban_expires_at\b/);
});

test('actively banned user is rejected with generic response and no ban details', async () => {
  createUser({ ban_status: 'banned', ban_reason: 'Harassment', banned_by: 5, ban_expires_at: null });

  const { status, body } = await validateCredentials({ username: 'alice', password: PASSWORD });

  assert.equal(status, 401);
  assert.deepEqual(body, { valid: false });
  const serialized = JSON.stringify(body);
  assert.equal(/banned|ban_|Harassment|封禁/i.test(serialized), false);
  assert.equal(poolCalls.some(({ sql }) => sql.startsWith('UPDATE users')), false);
});

test('temporary ban with future expiry is still rejected', async () => {
  createUser({ ban_status: 'banned', ban_reason: 'Spam', ban_expires_at: new Date(Date.now() + 60_000) });

  const { status, body } = await validateCredentials({ username: 'alice', password: PASSWORD });

  assert.equal(status, 401);
  assert.deepEqual(body, { valid: false });
  assert.equal(poolCalls.some(({ sql }) => sql.startsWith('UPDATE users')), false);
});

test('expired ban is cleared and the user is validated, matching passwordLogin behavior', async () => {
  const user = createUser({
    ban_status: 'banned',
    ban_reason: 'Old reason',
    banned_by: 5,
    ban_expires_at: new Date(Date.now() - 60_000),
  });

  const { status, body } = await validateCredentials({ username: 'alice', password: PASSWORD });

  assert.equal(status, 200);
  assert.equal(body.valid, true);
  assert.equal(body.user.username, 'alice');
  assert.equal(JSON.stringify(body).includes('Old reason'), false);
  assert.equal(JSON.stringify(body).includes('ban_'), false);
  assert.equal(user.ban_status, 'none');
  assert.equal(user.ban_reason, null);
  assert.equal(user.banned_by, null);
  assert.equal(user.ban_expires_at, null);
  const update = poolCalls.find(({ sql }) => sql.startsWith("UPDATE users SET ban_status = 'none'"));
  assert.ok(update, 'expired ban should be cleared');
  assert.deepEqual(update.params, [101]);
});

test('wrong password never reveals or clears an expired ban', async () => {
  const user = createUser({
    ban_status: 'banned',
    ban_reason: 'Old reason',
    ban_expires_at: new Date(Date.now() - 60_000),
  });

  const { status, body } = await validateCredentials({ username: 'alice', password: 'WrongPass123' });

  assert.equal(status, 401);
  assert.deepEqual(body, { valid: false });
  assert.equal(poolCalls.some(({ sql }) => sql.startsWith('UPDATE users')), false);
  assert.equal(user.ban_status, 'banned');
});

test('banned user with wrong password gets the same generic rejection', async () => {
  createUser({ ban_status: 'banned', ban_reason: 'Harassment', ban_expires_at: null });

  const { status, body } = await validateCredentials({ username: 'alice', password: 'WrongPass123' });

  assert.equal(status, 401);
  assert.deepEqual(body, { valid: false });
  assert.equal(poolCalls.some(({ sql }) => sql.startsWith('UPDATE users')), false);
});

test('unknown user returns generic invalid response', async () => {
  const { status, body } = await validateCredentials({ username: 'nobody', password: PASSWORD });

  assert.equal(status, 401);
  assert.deepEqual(body, { valid: false });
});

test('invalid service API key is rejected before user lookup', async () => {
  createUser();

  const { status, body } = await validateCredentials(
    { username: 'alice', password: PASSWORD },
    { 'x-service-api-key': 'wrong-key' },
  );

  assert.equal(status, 403);
  assert.equal(body.code, 'SERVICE_API_KEY_INVALID');
  assert.equal(poolCalls.length, 0);
});

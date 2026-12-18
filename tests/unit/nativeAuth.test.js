const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { pkceChallenge, createNativeAuthService, NativeAuthError, verifyPhoneActionTicket } = require('../../src/modules/nativeAuth/nativeAuthService');

process.env.NATIVE_AUTH_HMAC_SECRET = 'native-auth-test-secret';
process.env.NATIVE_PHONE_ACTION_SECRET = 'native-phone-action-test-secret';

function phoneTicket(claims) {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signed = `npa.${payload}`;
  return `${signed}.${crypto.createHmac('sha256', process.env.NATIVE_PHONE_ACTION_SECRET).update(signed).digest('base64url')}`;
}

test('PKCE S256 challenge is RFC 7636 base64url SHA-256', () => {
  assert.equal(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
});

test('transaction only accepts S256 and returns the registered methods', async () => {
  const calls = [];
  const service = createNativeAuthService({
    pool: { execute: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.startsWith('SELECT client_id')) return [[{ client_id: 'mdtbbs_android', enabled: 1, allowed_methods: '["password","sms","qq"]', pkce_required: 1 }]];
      if (sql.startsWith('INSERT INTO native_auth_audit_logs')) return [{ affectedRows: 1 }];
      return [{ affectedRows: 1 }];
    } },
    redis: { incr: async () => 1, expire: async () => {} },
  });
  const result = await service.createTransaction({ clientId: 'mdtbbs_android', codeChallenge: 'A'.repeat(43), codeChallengeMethod: 'S256', req: { headers: {}, socket: { remoteAddress: '127.0.0.1' } } });
  assert.equal(result.expires_in, 600);
  assert.deepEqual(result.methods, ['password', 'sms', 'qq']);
  await assert.rejects(() => service.createTransaction({ clientId: 'mdtbbs_android', codeChallenge: 'A'.repeat(43), codeChallengeMethod: 'plain', req: { headers: {} } }), (err) => err instanceof NativeAuthError && err.code === 'PKCE_S256_REQUIRED');
  assert.ok(calls.some(({ sql }) => sql.startsWith('INSERT INTO native_auth_transactions')));
});

test('Mindustry public native client requires S256 and exposes password only', async () => {
  const calls = [];
  const service = createNativeAuthService({
    pool: { execute: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.startsWith('SELECT client_id')) return [[{
        client_id: 'mdtbbs_mindustry', enabled: 1, allowed_methods: '["password"]', pkce_required: 1,
      }]];
      if (sql.startsWith('INSERT INTO native_auth_audit_logs')) return [{ affectedRows: 1 }];
      return [{ affectedRows: 1 }];
    } },
    redis: { incr: async () => 1, expire: async () => {} },
  });

  const result = await service.createTransaction({
    clientId: 'mdtbbs_mindustry', codeChallenge: 'A'.repeat(43), codeChallengeMethod: 'S256',
    req: { headers: {}, socket: { remoteAddress: '127.0.0.1' } },
  });
  assert.deepEqual(result.methods, ['password']);
  assert.ok(calls.some(({ sql, params }) => sql.startsWith('INSERT INTO native_auth_transactions') && params[1] === 'mdtbbs_mindustry'));
});

test('Mindustry authorization code exchange stays server-client authenticated and client-bound', async () => {
  process.env.NATIVE_MINDFOURM_CLIENT_SECRET = 'server-only-exchange-secret';
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const now = new Date();
  const calls = [];
  const service = createNativeAuthService({
    pool: { execute: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.startsWith('SELECT client_id')) return [[{
        client_id: 'mdtbbs_mindustry', enabled: 1, allowed_methods: '["password"]', pkce_required: 1,
      }]];
      if (sql.startsWith('SELECT c.*, NOW() AS db_now, u.username')) return [[{
        id: 12, client_id: 'mdtbbs_mindustry', user_id: 7, transaction_id: 3,
        expires_at: new Date(now.getTime() + 60_000), db_now: now,
        code_challenge: pkceChallenge(verifier), auth_method: 'password',
        username: 'builder', email: 'builder@example.test', avatar_url: null, phone_verified: 0,
      }]];
      if (sql.startsWith('UPDATE native_authorization_codes')) return [{ affectedRows: 1 }];
      return [{ affectedRows: 1 }];
    } },
  });

  const result = await service.exchange({
    clientId: 'mdtbbs_mindustry', clientSecret: process.env.NATIVE_MINDFOURM_CLIENT_SECRET,
    code: 'one-time-code', codeVerifier: verifier,
    req: { headers: {}, socket: { remoteAddress: '127.0.0.1' } },
  });
  assert.equal(result.user.id, 7);
  assert.equal(result.user.username, 'builder');
  assert.ok(calls.some(({ sql, params }) => sql.startsWith('SELECT client_id') && params[0] === 'mdtbbs_mindustry'));
  await assert.rejects(() => service.exchange({
    clientId: 'unregistered-client', clientSecret: process.env.NATIVE_MINDFOURM_CLIENT_SECRET,
    code: 'one-time-code', codeVerifier: verifier, req: { headers: {} },
  }), (err) => err instanceof NativeAuthError && err.code === 'INVALID_CLIENT');
});

test('banned users cannot exchange a native authorization code', async () => {
  process.env.NATIVE_MINDFOURM_CLIENT_SECRET = 'server-only-exchange-secret';
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const now = new Date();
  const calls = [];
  const service = createNativeAuthService({
    pool: { execute: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.startsWith('SELECT client_id')) return [[{
        client_id: 'mdtbbs_mindustry', enabled: 1, allowed_methods: '["password"]', pkce_required: 1,
      }]];
      if (sql.startsWith('SELECT c.*, NOW() AS db_now, u.username')) return [[{
        id: 12, client_id: 'mdtbbs_mindustry', user_id: 7, transaction_id: 3,
        expires_at: new Date(now.getTime() + 60_000), db_now: now,
        code_challenge: pkceChallenge(verifier), auth_method: 'password',
        username: 'builder', email: 'builder@example.test', avatar_url: null, phone_verified: 0,
        ban_status: 'banned', ban_expires_at: null,
      }]];
      if (sql.startsWith('UPDATE native_authorization_codes')) return [{ affectedRows: 1 }];
      return [{ affectedRows: 1 }];
    } },
  });

  await assert.rejects(() => service.exchange({
    clientId: 'mdtbbs_mindustry', clientSecret: process.env.NATIVE_MINDFOURM_CLIENT_SECRET,
    code: 'one-time-code', codeVerifier: verifier,
    req: { headers: {}, socket: { remoteAddress: '127.0.0.1' } },
  }), (err) => err instanceof NativeAuthError && err.code === 'ACCOUNT_DISABLED' && err.status === 403);
  const lookup = calls.find(({ sql }) => sql.startsWith('SELECT c.*, NOW() AS db_now, u.username'));
  assert.ok(lookup && /\bban_status\b/.test(lookup.sql) && /\bban_expires_at\b/.test(lookup.sql));
  assert.equal(calls.some(({ sql }) => sql.startsWith('UPDATE native_authorization_codes')), false,
    'authorization code must not be consumed for a banned user');
});

test('expired native ban is cleared and exchange succeeds', async () => {
  process.env.NATIVE_MINDFOURM_CLIENT_SECRET = 'server-only-exchange-secret';
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const now = new Date();
  const calls = [];
  const service = createNativeAuthService({
    pool: { execute: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.startsWith('SELECT client_id')) return [[{
        client_id: 'mdtbbs_mindustry', enabled: 1, allowed_methods: '["password"]', pkce_required: 1,
      }]];
      if (sql.startsWith('SELECT c.*, NOW() AS db_now, u.username')) return [[{
        id: 12, client_id: 'mdtbbs_mindustry', user_id: 7, transaction_id: 3,
        expires_at: new Date(now.getTime() + 60_000), db_now: now,
        code_challenge: pkceChallenge(verifier), auth_method: 'password',
        username: 'builder', email: 'builder@example.test', avatar_url: null, phone_verified: 0,
        ban_status: 'banned', ban_expires_at: new Date(now.getTime() - 60_000),
      }]];
      if (sql.startsWith('UPDATE native_authorization_codes')) return [{ affectedRows: 1 }];
      return [{ affectedRows: 1 }];
    } },
  });

  const result = await service.exchange({
    clientId: 'mdtbbs_mindustry', clientSecret: process.env.NATIVE_MINDFOURM_CLIENT_SECRET,
    code: 'one-time-code', codeVerifier: verifier,
    req: { headers: {}, socket: { remoteAddress: '127.0.0.1' } },
  });
  assert.equal(result.user.id, 7);
  assert.ok(calls.some(({ sql }) => sql.startsWith("UPDATE users SET ban_status = 'none'")));
  assert.ok(calls.some(({ sql }) => sql.startsWith('UPDATE native_authorization_codes')));
});

test('phone binding send rejects active bans and clears expired bans', async () => {
  let userRecord;
  const calls = [];
  const sent = [];
  const service = createNativeAuthService({
    pool: { execute: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.startsWith('SELECT id, phone, phone_verified, ban_status')) return [[userRecord]];
      if (sql.startsWith('SELECT id FROM users WHERE phone')) return [[]];
      return [{ affectedRows: 1 }];
    } },
    redis: { incr: async () => 1, expire: async () => {} },
    sendSms: async (phone, code) => { sent.push({ phone, code }); },
  });
  const req = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
  const ticket = (jti) => phoneTicket({ sub: 7, jti, aud: 'mindauth-native-phone', exp: Math.floor(Date.now() / 1000) + 60 });

  userRecord = { id: 7, phone: null, phone_verified: 0, ban_status: 'banned', ban_expires_at: null };
  await assert.rejects(() => service.sendPhoneVerification({ ticket: ticket('active-ticket'), phone: '13800138000', req }),
    (err) => err instanceof NativeAuthError && err.code === 'ACCOUNT_DISABLED' && err.status === 403);
  assert.equal(sent.length, 0);

  userRecord = { id: 7, phone: null, phone_verified: 0, ban_status: 'banned', ban_expires_at: new Date(Date.now() - 60_000) };
  const result = await service.sendPhoneVerification({ ticket: ticket('expired-ticket'), phone: '13800138000', req });
  assert.ok(result.challenge_id);
  assert.equal(sent.length, 1);
  const update = calls.find(({ sql }) => sql.startsWith("UPDATE users SET ban_status = 'none'"));
  assert.ok(update && update.params[0] === 7);
});

test('phone binding verify rejects active bans before consuming the challenge', async () => {
  const jti = 'verify-banned-ticket';
  const code = '123456';
  const phone = '13800138000';
  const challengeId = 'phone_challenge_1';
  const digest = (value) => crypto.createHmac('sha256', process.env.NATIVE_AUTH_HMAC_SECRET).update(value).digest('hex');
  const now = new Date();
  const calls = [];
  const service = createNativeAuthService({
    pool: { execute: async (sql, params) => {
      calls.push({ sql, params });
      if (sql.startsWith('SELECT c.*, NOW() AS db_now FROM native_phone_challenges')) return [[{
        id: 5, consumed_at: null,
        ticket_id_hash: digest(`ticket:${jti}`),
        expires_at: new Date(now.getTime() + 60_000), db_now: now,
        attempt_count: 0, max_attempts: 5,
        code_digest: digest(`phone-code:${challengeId}:${code}`),
        phone_hash: digest(`phone:${phone}`),
      }]];
      if (sql.startsWith('SELECT id, ban_status, ban_expires_at FROM users')) {
        return [[{ id: 7, ban_status: 'banned', ban_expires_at: null }]];
      }
      return [{ affectedRows: 1 }];
    } },
  });
  const ticket = phoneTicket({ sub: 7, jti, aud: 'mindauth-native-phone', exp: Math.floor(Date.now() / 1000) + 60 });
  const req = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };

  await assert.rejects(() => service.verifyPhoneVerification({ ticket, challengeId, phone, code, req }),
    (err) => err instanceof NativeAuthError && err.code === 'ACCOUNT_DISABLED' && err.status === 403);
  assert.equal(calls.some(({ sql }) => sql.startsWith('UPDATE native_phone_challenges')), false);
});

test('phone action ticket requires a valid signature, audience, and expiry', () => {
  const valid = phoneTicket({ sub: 7, jti: 'one-time-ticket-id', aud: 'mindauth-native-phone', exp: Math.floor(Date.now() / 1000) + 60 });
  assert.deepEqual(verifyPhoneActionTicket(valid).sub, 7);
  assert.throws(() => verifyPhoneActionTicket(`${valid}x`), (err) => err instanceof NativeAuthError && err.code === 'PHONE_ACTION_INVALID');
  const expired = phoneTicket({ sub: 7, jti: 'expired-ticket-id', aud: 'mindauth-native-phone', exp: 1 });
  assert.throws(() => verifyPhoneActionTicket(expired), (err) => err instanceof NativeAuthError && err.code === 'PHONE_ACTION_INVALID');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGoogleCallback } from './googleCallbackController.js';

const SUCCESS = 'https://fleet.example.test?openid=success';

function traccar({ status = 303, location = SUCCESS, cookies = ['JSESSIONID=abc; Path=/'] } = {}) {
  const calls = [];
  const fetchFn = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/api/session')) {
      return { ok: true, status: 200, json: async () => ({ id: 7, email: 'driver@example.test' }) };
    }
    return {
      status,
      headers: { get: () => location, getSetCookie: () => cookies },
    };
  };
  return { fetchFn, calls };
}

async function run({ upstream = traccar(), cookie = 's1', state = 's1', recordLogin } = {}) {
  const records = [];
  const handler = createGoogleCallback({
    fetchFn: upstream.fetchFn,
    getBaseUrl: () => 'http://traccar:8082',
    resolveTenant: async () => ({ companyId: 'company-1' }),
    recordLogin: recordLogin || (async (row) => records.push(row)),
  });
  const res = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    redirect(status, url) { this.status = status; this.url = url; },
  };
  await handler({
    query: state ? { code: 'c1', state } : { code: 'c1' },
    cookies: cookie ? { oidc_state: cookie } : {},
    originalUrl: `/api/auth/google/callback?code=c1${state ? `&state=${state}` : ''}`,
    ip: '203.0.113.5',
    headers: { 'user-agent': 'test' },
  }, res);
  return { res, records, calls: upstream.calls };
}

test('signs in, passes the session cookie on and records a google login', async () => {
  const { res, records, calls } = await run();
  assert.equal(res.url, SUCCESS);
  assert.deepEqual(res.headers['Set-Cookie'], ['JSESSIONID=abc; Path=/']);
  assert.equal(calls[0].url, 'http://traccar:8082/api/session/openid/callback?code=c1&state=s1');
  assert.equal(calls[0].options.redirect, 'manual');
  assert.equal(calls[1].options.headers.Cookie, 'JSESSIONID=abc');
  assert.deepEqual(records, [{
    ip: '203.0.113.5',
    userAgent: 'test',
    email: 'driver@example.test',
    traccarUserId: 7,
    companyId: 'company-1',
    outcome: 'success',
    method: 'google',
  }]);
});

test('a missing or mismatched state never reaches Traccar', async () => {
  for (const input of [{ cookie: null }, { cookie: 'other' }, { state: null }]) {
    const { res, records, calls } = await run(input);
    assert.equal(res.url, '/login?google=failed');
    assert.equal(calls.length, 0);
    assert.equal(records.length, 0);
  }
});

test('a sign-in Traccar refuses is not recorded as a success', async () => {
  const refusals = [{ status: 401, location: '' }, { cookies: [] }, { location: '/login' }];
  for (const refusal of refusals) {
    const { res, records } = await run({ upstream: traccar(refusal) });
    assert.equal(res.url, '/login?google=failed');
    assert.equal(res.headers['Set-Cookie'], undefined);
    assert.equal(records.length, 0);
  }
});

test('a failed history write does not block the sign-in', async () => {
  const { res } = await run({ recordLogin: async () => { throw new Error('db down'); } });
  assert.equal(res.url, SUCCESS);
  assert.deepEqual(res.headers['Set-Cookie'], ['JSESSIONID=abc; Path=/']);
});

test('Traccar being unreachable shows the sign-in failure', async () => {
  const upstream = { fetchFn: async () => { throw new Error('ECONNREFUSED'); }, calls: [] };
  const { res } = await run({ upstream });
  assert.equal(res.url, '/login?google=failed');
});

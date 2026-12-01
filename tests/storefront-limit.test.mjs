import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
const require = createRequire(import.meta.url), ts = require('typescript');
function load(path, mocks, globals = {}) {
  const testModule = { exports: {} };
  const code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(code, { module: testModule, exports: testModule.exports, require: n => n in mocks ? mocks[n] : require(n), Buffer, URL, AbortSignal, console, ...globals });
  return testModule.exports;
}

test('denied wholesale actions stop before WMS, bot checks, email, or session mutation', async () => {
  let effects = 0;
  const calls = [];
  const mocks = {
    '@/lib/storefront-limit': {storefrontLimit: async action => {calls.push(action); return 'Limited';}},
    '@/lib/wms/session': {
      getSessionToken: async () => 'invited-wholesale-session',
      getClient: () => {effects++; throw Error('Unexpected WMS call');},
      setSessionToken: async () => effects++,
    },
    '@/lib/wms/client': {WmsError: class extends Error {}, wmsClient: () => {effects++; throw Error('Unexpected WMS call');}},
    '@/lib/wholesale-checkout': {},
    '@/lib/email': {sendOrderConfirmationEmail: async () => effects++},
    '@/lib/turnstile': {verifyTurnstile: async () => {effects++; return {ok:true};}},
    'next/navigation': {redirect: () => effects++},
    'next/headers': {},
  };
  const globals = {FormData};
  for (const name of ['login', 'forgot-password']) {
    const form = new FormData(); form.set('email','invited@example.test'); form.set('password','local-password');
    const mod = load('../app/(site)/(auth)/'+name+'/actions.ts',mocks,globals);
    const fn = name === 'login' ? mod.loginAction : mod.forgotPasswordAction;
    assert.equal((await fn({},form)).error,'Limited');
  }
  const checkout = load('../app/(site)/(shop)/checkout/actions.ts',mocks);
  const result = await checkout.placeOrderAction({idempotencyKey:'test-attempt-123',expectedTotalCents:100,items:[{variantId:'test',quantity:1}],shippingAddress:{country:'US'}});
  assert.equal(result.code,'unavailable'); assert.equal(result.message,'Limited');
  const lookup = load('../app/(site)/(shop)/orders/lookup/actions.ts',mocks);
  assert.equal((await lookup.lookupOrderAction('SF-VPR-1','invited@example.test')).message,'Limited');
  assert.equal(effects,0);
  assert.deepEqual(calls,['login','password-reset','checkout','order-lookup']);
});

test('signup remains invitation-only without a limiter or WMS request', async () => {
  const signup=load('../app/(site)/(auth)/signup/actions.ts',{});
  assert.match((await signup.signupAction({},new FormData())).error,/invitation-only/);
});
function fixture({ env = {}, requestHeaders = { 'x-vercel-forwarded-for': '203.0.113.1' }, response, fail = false } = {}) {
  const requests = [], values = new Map(), writes = [];
  const token = 'a'.repeat(64);
  const config = { VERCEL: '1', STOREFRONT_LIMITER_ENABLED: 'true', STOREFRONT_LIMITER_URL: 'https://limits.example', STOREFRONT_LIMITER_TOKEN: token, ...env };
  const mod = load('../lib/storefront-limit.ts', { 'server-only': {}, 'next/headers': {
    headers: async () => new Headers(requestHeaders),
    cookies: async () => ({ get: key => values.has(key) ? { value: values.get(key) } : undefined, set: (key, value, options) => { values.set(key, value); writes.push({ key, value, options }); } }),
  } }, { process: { env: config }, fetch: async (url, options) => {
    requests.push({ url, options }); if (fail) throw Error('secret upstream error');
    return response ? response() : Response.json({ allowed: true, remaining: 4, retryAfterSeconds: 0 });
  } });
  return { ...mod, requests, values, writes, token };
}
test('default-off rollout makes no requests and needs no identity or secrets', async () => {
  const f = fixture({ env: { STOREFRONT_LIMITER_ENABLED: undefined, STOREFRONT_LIMITER_TOKEN: undefined }, requestHeaders: {} });
  assert.equal(await f.storefrontLimit('checkout'), null); assert.equal(f.requests.length, 0); assert.equal(f.writes.length, 0);
});
test('enabled checks hash identifiers, normalize emails, and use bounded uncached HTTPS without redirects', async () => {
  const f = fixture(); assert.equal(await f.storefrontLimit('login', ' TEST@Example.com '), null);
  await f.storefrontLimit('login', 'test@example.com');
  const req = f.requests[0], body = JSON.parse(req.options.body);
  assert.equal(req.url.href, 'https://limits.example/v1/limits/consume');
  assert.equal(req.options.cache, 'no-store'); assert.equal(req.options.redirect, 'error'); assert.ok(req.options.signal instanceof AbortSignal);
  assert.equal(body.identifiers.subject, JSON.parse(f.requests[1].options.body).identifiers.subject);
  assert.ok(Object.values(body.identifiers).every(v => /^[a-f0-9]{64}$/.test(v)));
  assert.equal(req.options.body.includes('203.0.113.1'), false); assert.equal(req.options.body.includes('example.com'), false);
  assert.notEqual(body.identifiers.ip, body.identifiers.subject);
});
test('signed session persists, forged and expired cookies are replaced; separate browsers have separate buckets', async () => {
  const f = fixture(); await f.storefrontLimit('checkout'); const first = JSON.parse(f.requests[0].options.body).identifiers.session;
  await f.storefrontLimit('checkout'); assert.equal(JSON.parse(f.requests[1].options.body).identifiers.session, first); assert.equal(f.writes.length, 1);
  assert.deepEqual({ ...f.writes[0].options }, { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: 86400 });
  f.values.set('__Host-vpr_limiter', 'b'.repeat(64) + '.9999999999.' + 'c'.repeat(64));
  await f.storefrontLimit('checkout'); assert.notEqual(JSON.parse(f.requests[2].options.body).identifiers.session, first);
  const expiredPayload = 'd'.repeat(64) + '.' + (Math.floor(Date.now() / 1000) - 1);
  const expiredSignature = require('node:crypto').createHmac('sha256', f.token).update('cookie:' + expiredPayload).digest('hex');
  f.values.set('__Host-vpr_limiter', expiredPayload + '.' + expiredSignature);
  const beforeExpiry = f.writes.length; await f.storefrontLimit('checkout'); assert.equal(f.writes.length, beforeExpiry + 1);
  const other = fixture(); await other.storefrontLimit('checkout'); assert.notEqual(JSON.parse(other.requests[0].options.body).identifiers.session, first);
  assert.equal(JSON.parse(other.requests[0].options.body).identifiers.ip, JSON.parse(f.requests[0].options.body).identifiers.ip);
});
test('never trusts generic forwarded headers, missing/invalid IPs, non-Vercel execution, or unsafe endpoint configuration', async () => {
  for (const options of [ { requestHeaders: { 'x-forwarded-for': '203.0.113.1', 'cf-connecting-ip': '203.0.113.1' } }, { requestHeaders: { 'x-vercel-forwarded-for': '203.0.113.1, 1.1.1.1' } }, { env: { VERCEL: undefined } }, { env: { STOREFRONT_LIMITER_TOKEN: '' } }, ...['http://limits.example', 'https://user:pass@limits.example', 'https://limits.example/?secret=1', 'https://limits.example/path'].map(url => ({ env: { STOREFRONT_LIMITER_URL: url } })) ]) {
    const f = fixture(options); assert.match(await f.storefrontLimit('checkout'), /temporarily unavailable/); assert.equal(f.requests.length, 0);
  }
});
test('429 gives retry time; network failures, backend 503, and malformed success fail closed without retries or leaking errors', async () => {
  const denied = fixture({ response: () => Response.json({ allowed: false, remaining: 0, retryAfterSeconds: 60 }, { status: 429 }) });
  assert.match(await denied.storefrontLimit('checkout'), /60 seconds/);
  for (const options of [{ fail: true }, { response: () => Response.json({ error: 'secret' }, { status: 503 }) }, { response: () => Response.json({ allowed: true }) }, { response: () => Response.json({ allowed: true, remaining: 2, retryAfterSeconds: 0 }, { status: 429 }) }]) {
    const f = fixture(options); const message = await f.storefrontLimit('checkout'); assert.match(message, /temporarily unavailable/); assert.doesNotMatch(message, /secret/); assert.equal(f.requests.length, 1);
  }
});

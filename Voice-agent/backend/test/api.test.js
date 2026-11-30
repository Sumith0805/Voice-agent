import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';

const FAST = { dataFile: null, publicDir: null, answerTimeoutMs: 1500, countdownMs: 150, stepDelayMs: 10, rateLimitPerMin: 100000 };

async function boot(over = {}) {
  const app = createApp({ config: loadConfig({}, { ...FAST, ...over }), store: new Store(null) });
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, path, body, token) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const { body } = await call('POST', '/api/users', {
    name: 'Asha', language: 'hi',
    contacts: [{ name: 'Maa', phone: '98765 43210' }, { name: 'Bhai', phone: '+91 91234 56789' }],
  });
  return { app, call, token: body.token, base };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(call, token, id, pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const { body } = await call('GET', `/api/incidents/${id}`, null, token);
    if (pred(body.incident)) return body.incident;
    await sleep(15);
  }
  throw new Error('timeout waiting for condition');
}

test('setup: user + contacts validation and auth', async () => {
  const { app, call, token } = await boot();
  try {
    assert.equal((await call('GET', '/api/users/me')).status, 401);
    const me = await call('GET', '/api/users/me', null, token);
    assert.equal(me.body.user.contacts.length, 2);
    assert.equal(me.body.user.contacts[0].phone, '+919876543210');
    assert.equal(me.body.user.tokenHash, undefined);
    assert.equal((await call('POST', '/api/users/me/contacts', { name: 'X', phone: '123' }, token)).status, 400);
    assert.equal((await call('POST', '/api/users/me/contacts', { name: 'Dad', phone: '9000000001' }, token)).status, 201);
    assert.equal((await call('POST', '/api/users/me/contacts', { name: 'Y', phone: '9000000002' }, token)).status, 409); // max 3
    assert.equal((await call('POST', '/api/users', { name: '', language: 'en' })).status, 400);
    assert.equal((await call('GET', '/api/prompts?lang=te')).body.ttsLang, 'te-IN');
  } finally { await app.close(); }
});

test('full flow: answers -> countdown -> dispatch -> SMS -> safe', async () => {
  const { app, call, token } = await boot();
  try {
    let r = await call('POST', '/api/incidents', { trigger: 'voice', transcript: 'Bhai accident ho gaya', location: { lat: 17.385, lng: 78.4867, accuracy: 12 } }, token);
    assert.equal(r.status, 201);
    const id = r.body.incident.id;
    assert.equal(r.body.incident.state, 'ASK_WHAT');
    assert.equal(r.body.incident.prompt.text, 'क्या हुआ?');

    r = await call('POST', `/api/incidents/${id}/answer`, { text: 'bike pe tha, khoon beh raha hai' }, token);
    assert.equal(r.body.incident.state, 'ASK_INJURED');
    assert.equal(r.body.incident.summary.vehicle, 'bike');

    r = await call('POST', `/api/incidents/${id}/answer`, { text: 'do log' }, token);
    assert.equal(r.body.incident.state, 'COUNTDOWN');
    assert.equal(r.body.incident.summary.injured, 2);

    const done = await waitFor(call, token, id, (i) => i.state === 'ACTIVE');
    assert.deepEqual(done.dispatch.steps.map((s) => s.status), ['done', 'done', 'done']);
    assert.match(done.dispatch.reference, /^DEMO-/);
    assert.equal(done.messages.length, 2);
    assert.equal(done.messages[0].body, 'दुर्घटना की सूचना। लोकेशन: https://maps.google.com/?q=17.385,78.4867। घायल: 2।');
    assert.equal(done.guidance.length, 4);
    assert.equal(app.sms.outbox.length, 2);
    assert.equal(done.demo, true);

    r = await call('POST', `/api/incidents/${id}/cancel`, null, token);
    assert.equal(r.status, 409); // too late to cancel

    r = await call('POST', `/api/incidents/${id}/safe`, null, token);
    assert.equal(r.body.incident.state, 'RESOLVED');
    assert.equal(app.sms.outbox.length, 4); // + "safe" to both contacts
    assert.match(app.sms.outbox[2].body, /Asha/);

    const log = await call('GET', '/api/incidents', null, token);
    assert.equal(log.body.incidents.length, 1);
    assert.equal(log.body.incidents[0].injured, 2);
    assert.ok(log.body.incidents[0].location.mapLink);
  } finally { await app.close(); }
});

test('english SMS text matches spec exactly', async () => {
  const { app, call, token } = await boot();
  try {
    await call('PUT', '/api/users/me', { language: 'en' }, token);
    let r = await call('POST', '/api/incidents', { location: { lat: 1, lng: 2 } }, token);
    const id = r.body.incident.id;
    await call('POST', `/api/incidents/${id}/answer`, { text: 'car accident, 3 injured' }, token); // count known: Q2 skipped
    r = await call('GET', `/api/incidents/${id}`, null, token);
    assert.equal(r.body.incident.state, 'COUNTDOWN');
    const done = await waitFor(call, token, id, (i) => i.state === 'ACTIVE');
    assert.equal(done.messages[0].body, 'Accident reported. Location: https://maps.google.com/?q=1,2. Injured: 3.');
  } finally { await app.close(); }
});

test('voice cancel during countdown stops everything', async () => {
  const { app, call, token } = await boot({ countdownMs: 600 });
  try {
    let r = await call('POST', '/api/incidents', {}, token);
    const id = r.body.incident.id;
    await call('POST', `/api/incidents/${id}/answer`, { text: 'car' }, token);
    r = await call('POST', `/api/incidents/${id}/answer`, { text: 'ek' }, token);
    assert.equal(r.body.incident.state, 'COUNTDOWN');
    r = await call('POST', `/api/incidents/${id}/answer`, { text: 'cancel' }, token);
    assert.equal(r.body.incident.state, 'CANCELLED');
    await sleep(800);
    r = await call('GET', `/api/incidents/${id}`, null, token);
    assert.equal(r.body.incident.state, 'CANCELLED');
    assert.equal(app.sms.outbox.length, 0);
    // can start a fresh incident afterwards
    assert.equal((await call('POST', '/api/incidents', {}, token)).status, 201);
  } finally { await app.close(); }
});

test('button cancel works too', async () => {
  const { app, call, token } = await boot({ countdownMs: 600 });
  try {
    const id = (await call('POST', '/api/incidents', {}, token)).body.incident.id;
    await call('POST', `/api/incidents/${id}/answer`, { timeout: true }, token);
    await call('POST', `/api/incidents/${id}/answer`, { timeout: true }, token);
    assert.equal((await call('POST', `/api/incidents/${id}/cancel`, null, token)).body.incident.state, 'CANCELLED');
  } finally { await app.close(); }
});

test('silence: unanswered questions auto-continue and still dispatch (no location -> fallback)', async () => {
  const { app, call, token } = await boot({ answerTimeoutMs: 100 });
  try {
    const id = (await call('POST', '/api/incidents', {}, token)).body.incident.id;
    const done = await waitFor(call, token, id, (i) => i.state === 'ACTIVE');
    assert.equal(done.summary.injured, null);
    assert.equal(done.dispatch.steps.find((s) => s.key === 'location').status, 'failed');
    assert.equal(done.fallback.callNumber, '112');
    assert.match(done.messages[0].body, /अनुपलब्ध|उपलब्ध नहीं/);
    assert.ok(done.events.some((e) => e.type === 'timeout'));

    // location arrives late -> step fixed, follow-up SMS, fallback cleared
    const r = await call('POST', `/api/incidents/${id}/location`, { lat: 12.9, lng: 77.6 }, token);
    assert.equal(r.body.incident.dispatch.steps.find((s) => s.key === 'location').status, 'done');
    await sleep(50);
    assert.ok(app.sms.outbox.some((m) => m.body.includes('maps.google.com')));
  } finally { await app.close(); }
});

test('mic and location failures surface a Call 112 fallback', async () => {
  const { app, call, token } = await boot({ answerTimeoutMs: 5000 });
  try {
    const id = (await call('POST', '/api/incidents', {}, token)).body.incident.id;
    let r = await call('POST', `/api/incidents/${id}/client-error`, { kind: 'mic', detail: 'NotAllowedError' }, token);
    assert.equal(r.body.incident.fallback.reason, 'mic');
    assert.equal(r.body.incident.fallback.callNumber, '112');
    r = await call('POST', `/api/incidents/${id}/location`, { error: 'denied' }, token);
    assert.equal(r.body.incident.fallback.reason, 'location');
    assert.equal((await call('POST', `/api/incidents/${id}/location`, { lat: 999, lng: 0 }, token)).status, 400);
    assert.equal((await call('POST', `/api/incidents/${id}/client-error`, { kind: 'x' }, token)).status, 400);
  } finally { await app.close(); }
});

test('isolation: other users cannot see an incident; double trigger is idempotent', async () => {
  const { app, call, token } = await boot();
  try {
    const a = await call('POST', '/api/incidents', {}, token);
    const b = await call('POST', '/api/incidents', {}, token);
    assert.equal(a.body.incident.id, b.body.incident.id);
    const other = (await call('POST', '/api/users', { name: 'Eve', language: 'en' })).body.token;
    assert.equal((await call('GET', `/api/incidents/${a.body.incident.id}`, null, other)).status, 404);
  } finally { await app.close(); }
});

test('SSE streams incident updates', async () => {
  const { app, call, token, base } = await boot({ answerTimeoutMs: 100 });
  try {
    const id = (await call('POST', '/api/incidents', {}, token)).body.incident.id;
    const res = await fetch(`${base}/api/incidents/${id}/events?token=${token}`);
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const states = new Set();
    const end = Date.now() + 3000;
    while (Date.now() < end && !states.has('ACTIVE')) {
      const { value } = await reader.read();
      buf += dec.decode(value);
      for (const m of buf.matchAll(/"state":"(\w+)"/g)) states.add(m[1]);
    }
    await reader.cancel();
    assert.ok(states.has('ASK_WHAT') && states.has('ACTIVE'), [...states].join());
  } finally { await app.close(); }
});

test('persistence + recovery: countdown resumes after restart', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'vr-'));
  const file = join(dir, 'db.json');
  const cfg = loadConfig({}, { ...FAST, dataFile: file, answerTimeoutMs: 60000, countdownMs: 300 });
  let app = createApp({ config: cfg });
  const port = await app.listen(0);
  try {
    const mk = await (await fetch(`http://127.0.0.1:${port}/api/users`, { method: 'POST', body: JSON.stringify({ name: 'R', language: 'en', contacts: [{ name: 'M', phone: '9876543210' }] }) })).json();
    const H = { Authorization: `Bearer ${mk.token}`, 'Content-Type': 'application/json' };
    const id = (await (await fetch(`http://127.0.0.1:${port}/api/incidents`, { method: 'POST', headers: H, body: '{}' })).json()).incident.id;
    await fetch(`http://127.0.0.1:${port}/api/incidents/${id}/answer`, { method: 'POST', headers: H, body: JSON.stringify({ timeout: true }) });
    await fetch(`http://127.0.0.1:${port}/api/incidents/${id}/answer`, { method: 'POST', headers: H, body: JSON.stringify({ timeout: true }) });
    await app.close(); // "crash" during countdown
    app = createApp({ config: cfg });
    const port2 = await app.listen(0);
    const end = Date.now() + 3000;
    let state;
    while (Date.now() < end) {
      state = (await (await fetch(`http://127.0.0.1:${port2}/api/incidents/${id}`, { headers: H })).json()).incident.state;
      if (state === 'ACTIVE') break;
      await sleep(30);
    }
    assert.equal(state, 'ACTIVE');
  } finally { await app.close(); rmSync(dir, { recursive: true, force: true }); }
});

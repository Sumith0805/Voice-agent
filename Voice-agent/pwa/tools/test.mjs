// Offline tests: NLU rules, QR encoder shape, Worker logic (fake KV + stubbed Telegram), manifest/files sanity.
// Run: node tools/test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = (f) => import(pathToFileURL(path.join(root, f)).href);
let pass = 0;
const test = async (name, fn) => { try { await fn(); pass++; console.log('ok  ', name); } catch (e) { console.error('FAIL', name, '\n    ', e.message); process.exitCode = 1; } };

await load('nlu.js'); await load('i18n.js'); await load('qr.js');
const { analyze } = globalThis.VR_NLU;

await test('NLU triggers (spec phrases, 3 languages)', () => {
  for (const s of ['Bhai accident ho gaya', 'help', 'bachao', 'एक्सीडेंट हो गया', 'मदद', 'ప్రమాదం జరిగింది', 'సహాయం']) assert.ok(analyze(s).trigger, s);
  assert.ok(!analyze('good morning').trigger);
});
await test('NLU cancel words (spec list)', () => {
  for (const s of ['cancel', 'stop', 'ruko', 'कैंसल', 'రద్దు', 'క్యాన్సెల్']) assert.ok(analyze(s).cancel, s);
  assert.ok(!analyze('two people').cancel);
});
await test('NLU count + vehicle', () => {
  assert.equal(analyze('do log ghayal').injured, 2);
  assert.equal(analyze('3 injured').injured, 3);
  assert.equal(analyze('no one').injured, 0);
  assert.equal(analyze('ఇద్దరు').injured, 2);
  assert.equal(analyze('bike ka accident').vehicle, 'bike');
  assert.equal(analyze('ఆటో ప్రమాదం').vehicle, 'auto');
  assert.equal(analyze('truck ne car ko maara').vehicle, 'truck');
  assert.ok(analyze("I'm fine").ok);
});
await test('i18n: every key exists in hi/te/en', () => {
  const { en, hi, te } = globalThis.VR_I18N;
  for (const k of Object.keys(en)) { assert.ok(hi[k], `hi missing ${k}`); assert.ok(te[k], `te missing ${k}`); }
  for (const k of Object.keys(hi)) assert.ok(en[k], `en missing ${k}`);
  assert.match(en.alertMsg, /Accident reported by \{name\}\. Injured: \{n\}\. Location: \{link\}\. Time: \{time\}\./);
});
await test('QR builds', () => { const m = globalThis.VR_QR.build('https://t.me/Bot?start=abcdefghijkl'); assert.ok(m.length >= 21); });

// ---- Worker ----
const worker = (await load('worker/index.js')).default;
const kvData = new Map();
const KV = { get: async (k) => kvData.get(k) ?? null, put: async (k, v) => { kvData.set(k, v); }, delete: async (k) => { kvData.delete(k); } };
const env = { FAMILY: KV, BOT_TOKEN: 'TEST_TOKEN', BOT_USERNAME: 'TestBot', ALLOWED_ORIGIN: 'https://me.github.io', WEBHOOK_SECRET: 's3cret' };
const sentToTelegram = [];
globalThis.fetch = async (url, init) => { const b = JSON.parse(init.body); sentToTelegram.push({ url, ...b }); return new Response('{"ok":true}', { status: b.chat_id === 999 ? 403 : 200 }); };
const CODE = 'aB3dE5fG7hJ9kL2m';
const call = (p, { method = 'POST', origin = 'https://me.github.io', body, headers = {} } = {}) =>
  worker.fetch(new Request('https://w.example' + p, { method, headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }), env);
const hook = (text, chat = 111, secret = 's3cret') => call('/telegram', { origin: null, headers: { 'X-Telegram-Bot-Api-Secret-Token': secret }, body: { message: { chat: { id: chat }, text } } });

await test('worker: webhook rejects bad secret', async () => { assert.equal((await hook('/start x', 1, 'nope')).status, 403); });
await test('worker: /start CODE links chat and replies', async () => {
  await hook(`/start ${CODE}`, 111); await hook(`/start ${CODE}`, 111); await hook(`/start ${CODE}`, 222);
  const st = await (await call(`/status?code=${CODE}`, { method: 'GET' })).json();
  assert.equal(st.linked, 2);
  assert.ok(sentToTelegram.some((m) => m.chat_id === 111 && /Linked/.test(m.text)));
  assert.ok(sentToTelegram[0].url.includes('botTEST_TOKEN'));
});
await test('worker: /alert fans out to all linked chats', async () => {
  sentToTelegram.length = 0;
  const r = await call('/alert', { body: { code: CODE, message: 'Accident reported by Ravi. Injured: 2. Location: https://maps.google.com/?q=1,2. Time: now.' } });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { linked: 2, sent: 2 });
  assert.equal(sentToTelegram.length, 2);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), 'https://me.github.io');
});
await test('worker: origin enforced, CORS only for app origin', async () => {
  assert.equal((await call('/alert', { origin: 'https://evil.example', body: { code: CODE, message: 'x' } })).status, 403);
  assert.equal((await call('/alert', { origin: null, body: { code: CODE, message: 'x' } })).status, 403);
  const pre = await call('/alert', { method: 'OPTIONS' });
  assert.equal(pre.status, 204);
  const bad = await call('/alert', { method: 'OPTIONS', origin: 'https://evil.example' });
  assert.equal(bad.headers.get('Access-Control-Allow-Origin'), null);
});
await test('worker: validation', async () => {
  assert.equal((await call('/alert', { body: { code: 'short', message: 'x' } })).status, 400);
  assert.equal((await call('/alert', { body: { code: CODE, message: '' } })).status, 400);
  assert.equal((await call('/alert', { body: { code: CODE, message: 'y'.repeat(701) } })).status, 400);
});
await test('worker: rate limit 5 alerts/hour/code (safe/test counted separately)', async () => {
  let last;
  for (let i = 0; i < 4; i++) last = await call('/alert', { body: { code: CODE, message: `m${i}` } }); // 1 already used above
  assert.equal(last.status, 200);
  assert.equal((await call('/alert', { body: { code: CODE, message: 'sixth' } })).status, 429);
  assert.equal((await call('/alert', { body: { code: CODE, message: 'safe now', kind: 'safe' } })).status, 200);
});
await test('worker: blocked chat (403 from Telegram) is pruned', async () => {
  const code2 = 'Zy9xW8vU7tS6rQ5p';
  await hook(`/start ${code2}`, 999); await hook(`/start ${code2}`, 333);
  const r = await (await call('/alert', { body: { code: code2, message: 'hello' } })).json();
  assert.equal(r.sent, 1);
  assert.equal((await (await call(`/status?code=${code2}`, { method: 'GET' })).json()).linked, 1);
});
await test('worker: /stop unlinks; /info exposes bot name; no token leaks', async () => {
  await hook('/stop', 111);
  assert.equal((await (await call(`/status?code=${CODE}`, { method: 'GET' })).json()).linked, 1);
  const info = await call('/info', { method: 'GET' });
  const txt = await info.text();
  assert.match(txt, /TestBot/); assert.ok(!txt.includes('TEST_TOKEN'));
});
await test('worker: unlinked code returns linked:0 without error', async () => {
  assert.deepEqual(await (await call('/alert', { body: { code: 'Nn1mM2lL3kK4jJ5i', message: 'x' } })).json(), { linked: 0, sent: 0 });
});

// ---- project sanity ----
await test('manifest + files', () => {
  const m = JSON.parse(fs.readFileSync(path.join(root, 'manifest.webmanifest'), 'utf8'));
  assert.ok(m.icons.some((i) => i.sizes === '192x192') && m.icons.some((i) => i.sizes === '512x512'));
  assert.equal(m.shortcuts[0].url, './?action=emergency');
  for (const i of m.icons) assert.ok(fs.existsSync(path.join(root, i.src)), i.src);
  const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  for (const f of ['index.html', 'style.css', 'app.js', 'i18n.js', 'nlu.js', 'qr.js']) assert.ok(sw.includes(`'${f}'`), `sw missing ${f}`);
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const ids = new Set([...html.matchAll(/id="([\w-]+)"/g)].map((x) => x[1]));
  const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
  const used = [...app.matchAll(/\$\('([\w-]+)'\)/g)].map((x) => x[1]);
  const missing = [...new Set(used)].filter((u) => !ids.has(u));
  assert.deepEqual(missing, [], `app.js references missing ids: ${missing}`);
  assert.ok(!/BOT_TOKEN|\d{8,}:[A-Za-z0-9_-]{30,}/.test(app), 'no secrets in client');
});

console.log(`\n${pass} checks passed${process.exitCode ? ' (with failures)' : ''}`);

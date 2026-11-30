/**
 * Voice Rescue - Cloudflare Worker (free tier) that relays family alerts to Telegram.
 * The Telegram bot token lives only here (secret BOT_TOKEN); the app never sees it.
 *
 *   GET  /info                 -> { bot }                       (bot username, for the share link)
 *   GET  /status?code=CODE     -> { linked }                    (how many family chats are linked)
 *   POST /alert {code,message,kind?}  -> { linked, sent }       (send to every chat linked to CODE)
 *   POST /telegram             Telegram webhook: "/start CODE" links the sender's chat to CODE
 *
 * Bindings: KV namespace FAMILY; vars BOT_USERNAME, ALLOWED_ORIGIN (comma-separated);
 * secrets BOT_TOKEN, WEBHOOK_SECRET (recommended).
 *
 * Security model (be honest): the family CODE is a random bearer secret known to the phone and the family.
 * Browser access is limited to ALLOWED_ORIGIN via CORS + an Origin check, and alerts are rate limited per code.
 * This deters casual abuse; it is not strong authentication.
 */

const CODE_RE = /^[A-Za-z0-9]{12,40}$/;
const MAX_CHATS_PER_CODE = 10;
const LIMITS = { alert: 5, other: 20 }; // per code per hour
const KINDS = new Set(['alert', 'safe', 'test']);
const PREFIX = { alert: '🚨 ', safe: '✅ ', test: '🧪 ' };
const YEAR = 365 * 24 * 3600;

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim().replace(/\/$/, '')).filter(Boolean);
}
function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const ok = origin && allowedOrigins(env).includes(origin);
  return ok
    ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400', Vary: 'Origin' }
    : { Vary: 'Origin' };
}

async function tg(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  return { ok: res.ok, status: res.status };
}

const getList = async (env, key) => { try { return JSON.parse((await env.FAMILY.get(key)) || '[]'); } catch { return []; } };
const putList = (env, key, list) => env.FAMILY.put(key, JSON.stringify(list), { expirationTtl: YEAR });

/** Per-code, per-hour counter in KV (best-effort: KV is not atomic, which is fine for abuse limiting). */
async function rateLimited(env, code, kind) {
  const bucket = kind === 'alert' ? 'a' : 'o';
  const hour = Math.floor(Date.now() / 3600e3);
  const key = `rl:${code}:${bucket}:${hour}`;
  const n = Number((await env.FAMILY.get(key)) || 0);
  if (n >= LIMITS[kind === 'alert' ? 'alert' : 'other']) return true;
  await env.FAMILY.put(key, String(n + 1), { expirationTtl: 3700 });
  return false;
}

async function handleAlert(request, env, cors) {
  const origin = request.headers.get('Origin');
  if (!origin || !allowedOrigins(env).includes(origin)) return json({ error: 'forbidden_origin' }, 403, cors);
  let body;
  try { body = await request.json(); } catch { return json({ error: 'bad_json' }, 400, cors); }
  const code = String(body.code || ''), message = String(body.message || '').trim(), kind = KINDS.has(body.kind) ? body.kind : 'alert';
  if (!CODE_RE.test(code)) return json({ error: 'bad_code' }, 400, cors);
  if (!message || message.length > 700) return json({ error: 'bad_message' }, 400, cors);

  const chats = await getList(env, `chats:${code}`);
  if (!chats.length) return json({ linked: 0, sent: 0 }, 200, cors);
  if (await rateLimited(env, code, kind)) return json({ error: 'rate_limited' }, 429, cors);

  const results = await Promise.allSettled(chats.map((id) => tg(env, 'sendMessage', { chat_id: id, text: PREFIX[kind] + message })));
  let sent = 0;
  const dead = [];
  results.forEach((r, i) => {
    if (r.status === 'fulfilled' && r.value.ok) sent++;
    else if (r.status === 'fulfilled' && (r.value.status === 403 || r.value.status === 400)) dead.push(chats[i]); // blocked / chat gone
  });
  if (dead.length) await putList(env, `chats:${code}`, chats.filter((c) => !dead.includes(c)));
  return json({ linked: chats.length - dead.length, sent }, 200, cors);
}

async function handleTelegram(request, env) {
  if (env.WEBHOOK_SECRET && request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
  let update;
  try { update = await request.json(); } catch { return new Response('ok'); }
  const msg = update.message;
  const chatId = msg?.chat?.id;
  const text = String(msg?.text || '').trim();
  if (!chatId || !text) return new Response('ok');

  const start = text.match(/^\/start(?:@\w+)?(?:\s+(\S+))?/);
  if (start) {
    const code = start[1];
    if (code && CODE_RE.test(code)) {
      const list = await getList(env, `chats:${code}`);
      if (!list.includes(chatId)) {
        if (list.length >= MAX_CHATS_PER_CODE) { await tg(env, 'sendMessage', { chat_id: chatId, text: 'This family group is full.' }); return new Response('ok'); }
        list.push(chatId);
        await putList(env, `chats:${code}`, list);
        const mine = await getList(env, `chat:${chatId}`);
        if (!mine.includes(code)) { mine.push(code); await putList(env, `chat:${chatId}`, mine.slice(-20)); }
      }
      await tg(env, 'sendMessage', { chat_id: chatId, text: '✅ Linked to Voice Rescue. You will get a message here if your family member reports an accident. Send /stop to unlink.' });
    } else {
      await tg(env, 'sendMessage', { chat_id: chatId, text: 'Open the family link from the Voice Rescue app (Family setup) to link this chat.' });
    }
  } else if (/^\/stop/.test(text)) {
    for (const code of await getList(env, `chat:${chatId}`)) {
      await putList(env, `chats:${code}`, (await getList(env, `chats:${code}`)).filter((c) => c !== chatId));
    }
    await env.FAMILY.delete(`chat:${chatId}`);
    await tg(env, 'sendMessage', { chat_id: chatId, text: 'Unlinked. You will no longer receive alerts.' });
  }
  return new Response('ok'); // always 200 so Telegram does not retry
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    try {
      if (url.pathname === '/telegram' && request.method === 'POST') return await handleTelegram(request, env);
      if (url.pathname === '/alert' && request.method === 'POST') return await handleAlert(request, env, cors);
      if (url.pathname === '/info' && request.method === 'GET') return json({ bot: env.BOT_USERNAME || '' }, 200, cors);
      if (url.pathname === '/status' && request.method === 'GET') {
        const code = url.searchParams.get('code') || '';
        if (!CODE_RE.test(code)) return json({ error: 'bad_code' }, 400, cors);
        return json({ linked: (await getList(env, `chats:${code}`)).length }, 200, cors);
      }
      if (url.pathname === '/') return new Response('Voice Rescue worker OK', { headers: cors });
      return json({ error: 'not_found' }, 404, cors);
    } catch (e) {
      return json({ error: 'internal' }, 500, cors);
    }
  },
};

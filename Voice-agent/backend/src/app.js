import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { Store } from './store.js';
import { UserService, userView } from './users.js';
import { IncidentService } from './incidents.js';
import { createSimulatedEmergency, createSimulatedSms } from './providers.js';
import { HttpError, bad, notFound } from './errors.js';
import { LANGUAGES, bundle, isLanguage } from './i18n.js';
import { parseFor } from './nlu.js';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };

/**
 * Compose the app. Dependencies are injectable so tests (and a future real
 * 112/SMS gateway) can replace store, providers and config.
 */
export function createApp(opts = {}) {
  const config = opts.config ?? loadConfig();
  const store = opts.store ?? new Store(config.dataFile);
  const sms = opts.sms ?? createSimulatedSms();
  const emergency = opts.emergency ?? createSimulatedEmergency();
  const users = new UserService({ store, config });
  const incidents = new IncidentService({ store, config, emergency, sms });

  // ---- routes ----
  const routes = [];
  const on = (method, pattern, handler, { auth = true } = {}) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '/?$');
    routes.push({ method, re, keys, handler, auth });
  };
  const inc = (c) => incidents.get(c.params.id, c.user.id);

  on('GET', '/api/health', () => ({ ok: true, demo: config.demo, time: new Date().toISOString() }), { auth: false });
  on('GET', '/api/prompts', (c) => {
    const lang = c.query.get('lang');
    if (lang && !isLanguage(lang)) throw bad('Unknown language');
    return lang ? bundle(lang) : Object.fromEntries(LANGUAGES.map((l) => [l, bundle(l)]));
  }, { auth: false });
  on('POST', '/api/nlu/parse', (c) => {
    if (typeof c.body.text !== 'string') throw bad('text is required');
    return parseFor(c.body.expect, c.body.text.slice(0, 500));
  }, { auth: false });

  // Setup
  on('POST', '/api/users', (c) => {
    const { user, token } = users.create(c.body);
    c.status = 201;
    return { user: userView(user), token };
  }, { auth: false });
  on('GET', '/api/users/me', (c) => ({ user: userView(c.user) }));
  on('PUT', '/api/users/me', (c) => ({ user: userView(users.update(c.user, c.body)) }));
  on('POST', '/api/users/me/contacts', (c) => { c.status = 201; return { contact: users.addContact(c.user, c.body), user: userView(c.user) }; });
  on('DELETE', '/api/users/me/contacts/:id', (c) => ({ user: userView(users.removeContact(c.user, c.params.id)) }));

  // Incidents
  on('POST', '/api/incidents', (c) => {
    const existing = incidents.active(c.user.id);
    c.status = existing ? 200 : 201;
    return { incident: incidents.create(c.user, c.body) };
  });
  on('GET', '/api/incidents', (c) => ({ incidents: incidents.list(c.user.id) }));
  on('GET', '/api/incidents/active', (c) => ({ incident: incidents.active(c.user.id) ? incidents.view(incidents.active(c.user.id)) : null }));
  on('GET', '/api/incidents/:id', (c) => ({ incident: incidents.view(inc(c)) }));
  on('POST', '/api/incidents/:id/answer', (c) => {
    if (c.body.text !== undefined && typeof c.body.text !== 'string') throw bad('text must be a string');
    return { incident: incidents.answer(inc(c), { text: c.body.text?.slice(0, 500), timeout: !!c.body.timeout }) };
  });
  on('POST', '/api/incidents/:id/location', (c) => ({ incident: incidents.setLocation(inc(c), c.body) }));
  on('POST', '/api/incidents/:id/cancel', (c) => ({ incident: incidents.cancel(inc(c), 'button') }));
  on('POST', '/api/incidents/:id/safe', async (c) => ({ incident: await incidents.safe(inc(c)) }));
  on('POST', '/api/incidents/:id/client-error', (c) => ({ incident: incidents.clientError(inc(c), c.body) }));
  on('GET', '/api/incidents/:id/events', (c) => {
    const i = inc(c);
    c.res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (v) => c.res.write(`event: incident\ndata: ${JSON.stringify(v)}\n\n`);
    send(incidents.view(i));
    incidents.bus.on(i.id, send);
    const ka = setInterval(() => c.res.write(': keepalive\n\n'), 15000);
    c.req.on('close', () => { clearInterval(ka); incidents.bus.off(i.id, send); });
    return c.handled;
  });

  // ---- request plumbing ----
  const hits = new Map(); // ip -> [windowStart, count]
  const limited = (ip) => {
    const now = Date.now();
    const h = hits.get(ip);
    if (!h || now - h[0] > 60000) { hits.set(ip, [now, 1]); return false; }
    return ++h[1] > config.rateLimitPerMin;
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (d) => {
      size += d.length;
      if (size > config.maxBodyBytes) { reject(new HttpError(413, 'Body too large')); req.destroy(); return; }
      chunks.push(d);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(v && typeof v === 'object' ? v : {}); }
      catch { reject(bad('Invalid JSON')); }
    });
    req.on('error', reject);
  });

  const json = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(body));
  };

  const serveStatic = (url, res) => {
    const root = path.resolve(config.publicDir ?? '');
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    const file = path.resolve(root, '.' + rel);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
    return true;
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    try {
      const url = new URL(req.url, 'http://localhost');
      if (!url.pathname.startsWith('/api/')) {
        if (req.method === 'GET' && config.publicDir && serveStatic(url, res)) return;
        throw notFound();
      }
      if (limited(req.socket.remoteAddress)) throw new HttpError(429, 'Too many requests', 'rate_limited');
      let matched = null;
      let pathMatch = false;
      for (const r of routes) {
        const m = r.re.exec(url.pathname);
        if (!m) continue;
        pathMatch = true;
        if (r.method === req.method) { matched = { r, m }; break; }
      }
      if (!matched) throw pathMatch ? new HttpError(405, 'Method not allowed') : notFound('No such endpoint');
      const { r, m } = matched;
      const ctx = {
        req, res, query: url.searchParams, status: 200, handled: Symbol('handled'),
        params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])),
        body: ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {},
      };
      if (r.auth) {
        const h = req.headers.authorization ?? '';
        ctx.user = users.authenticate(h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token'));
      }
      const out = await r.handler(ctx);
      if (out !== ctx.handled) json(res, ctx.status, out);
    } catch (e) {
      if (res.headersSent) return res.end();
      if (e instanceof HttpError) json(res, e.status, { error: { code: e.code, message: e.message } });
      else { console.error(e); json(res, 500, { error: { code: 'internal', message: 'Internal error' } }); }
    }
  });

  incidents.recover();
  return {
    server, config, store, users, incidents, sms,
    listen: (port = config.port) => new Promise((r) => server.listen(port, () => r(server.address().port))),
    close: () => new Promise((r) => { incidents.stop(); server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

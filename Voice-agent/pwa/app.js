/* Voice Rescue - PWA app logic (vanilla JS, no build step).
 * Flow: trigger -> 2 voice questions -> 5s countdown -> status (location, family alert, 112 ready) -> help.
 * Family alerts go through a Cloudflare Worker (see worker/); the bot token never reaches this client. */
(() => {
  'use strict';

  // ================= CONFIG (edit these after deploying the Worker; or set them in Settings > Advanced) =================
  const WORKER_URL = '';   // e.g. 'https://voice-rescue.yourname.workers.dev'
  const BOT_USERNAME = ''; // e.g. 'MyVoiceRescueBot' (no @). Also served by the Worker at GET /info
  const QUESTION_TIMEOUT_MS = 6000; // no answer in 6s -> continue with what is known
  const CRASH_REPLY_MS = 10000;     // "Are you okay?" reply window
  const CRASH_THRESHOLD = { 1: 45, 2: 35, 3: 26 }; // m/s^2 (gravity = 9.8); per sensitivity 1..3
  const QUEUE_MAX_AGE_MS = 6 * 3600e3;
  // ===============================================================================================================

  const { VR_I18N: I18N, VR_NLU: NLU, VR_QR: QR } = window;
  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

  // ---------- storage: localStorage wrapped in try/catch, in-memory fallback ----------
  const mem = {};
  const store = {
    get(k, d) { try { const v = localStorage.getItem('vr:' + k); return v === null ? (k in mem ? mem[k] : d) : JSON.parse(v); } catch { return k in mem ? mem[k] : d; } },
    set(k, v) { mem[k] = v; try { localStorage.setItem('vr:' + k, JSON.stringify(v)); } catch { /* private mode / quota */ } },
    clear() { for (const k of Object.keys(mem)) delete mem[k]; try { Object.keys(localStorage).filter((k) => k.startsWith('vr:')).forEach((k) => localStorage.removeItem(k)); } catch { /* ignore */ } },
  };

  const S = {
    lang: /^te/i.test(navigator.language) ? 'te' : /^hi/i.test(navigator.language) ? 'hi' : 'en',
    name: '', demo: true, voice: true, crash: false, sens: 2, workerUrl: '', bot: '',
    contacts: [], code: '', log: [], lastAlert: null, queue: [],
  };
  for (const k of Object.keys(S)) S[k] = store.get(k, S[k]);
  const persist = (...keys) => keys.forEach((k) => store.set(k, S[k]));

  const t = (key, vars = {}) => (I18N[S.lang]?.[key] ?? I18N.en[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? `{${k}}`);
  const TAG = I18N.TTS;
  const workerBase = () => (S.workerUrl || WORKER_URL).replace(/\/+$/, '');
  const botName = () => (S.bot || BOT_USERNAME).replace(/^@/, '');
  const fmtTime = (d) => new Date(d).toLocaleString(TAG[S.lang]);

  // ---------- UI helpers ----------
  let screen = 'home';
  let degraded = false;
  let toastTimer = null;
  const EMERGENCY_SCREENS = new Set(['home', 'listen', 'questions', 'countdown', 'status']);
  const NO_BACK = new Set(['home', 'listen', 'questions', 'countdown', 'status', 'help', 'ok']);

  function toast(msg) {
    const el = $('toast');
    el.textContent = msg; el.classList.remove('hidden');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add('hidden'), 3500);
  }
  let bannerKind = '';
  function setBanner(msg, kind = '') {
    bannerKind = msg ? kind : '';
    degraded = !!msg;
    $('banner').textContent = msg || '';
    $('banner').classList.toggle('hidden', !msg);
    updateCallBar();
  }
  const clearBanner = (kind) => { if (bannerKind === kind) setBanner(''); }; // clear only when its cause is resolved
  function updateCallBar() {
    const show = (EMERGENCY_SCREENS.has(screen) || degraded) && screen !== 'help' && screen !== 'ok';
    $('call-bar').classList.toggle('hidden', !show);
    document.body.classList.toggle('has-bar', show);
  }
  function applyI18n() {
    document.documentElement.lang = S.lang;
    for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
    for (const b of document.querySelectorAll('.langs button')) b.setAttribute('aria-pressed', String(b.dataset.lang === S.lang));
    $('mic').setAttribute('aria-label', t('say'));
    $('btn-back').setAttribute('aria-label', t('back'));
    $('listen-lang').textContent = t('listenLang', { l: t('langName') });
    $('demo-pill').textContent = S.demo ? `${t('demoMode')} ✓` : t('falseWarn');
    renderLastAlert();
  }
  function renderLastAlert() { $('last-alert').textContent = S.lastAlert ? t('lastAlert', { t: fmtTime(S.lastAlert) }) : t('noAlert'); }

  function go(name) {
    screen = name;
    for (const s of document.querySelectorAll('.screen')) s.classList.toggle('hidden', s.id !== `s-${name}`);
    $('btn-back').classList.toggle('hidden', NO_BACK.has(name));
    const titles = { contacts: 'btnContacts', family: 'btnFamily', settings: 'btnSettings', log: 'btnLog' };
    $('title').textContent = titles[name] ? t(titles[name]) : 'Voice Rescue';
    if (name === 'contacts') renderContacts();
    if (name === 'family') renderFamily();
    if (name === 'settings') renderSettings();
    if (name === 'log') renderLog();
    updateCallBar();
    window.scrollTo(0, 0);
  }

  function onCallClick(e) {
    if (S.demo) { e.preventDefault(); toast(t('demoCall')); } // never dial in demo mode; real dialling is always a user tap
  }

  // ---------- text-to-speech ----------
  let speakId = 0;
  let voices = [];
  if ('speechSynthesis' in window) {
    const load = () => { voices = speechSynthesis.getVoices(); };
    load(); speechSynthesis.addEventListener?.('voiceschanged', load);
  }
  function speak(text, lang = S.lang) {
    return new Promise((resolve) => {
      if (!S.voice || !text || !('speechSynthesis' in window)) return resolve();
      const id = ++speakId;
      Listener.pause();
      try { speechSynthesis.cancel(); } catch { /* ignore */ }
      const u = new SpeechSynthesisUtterance(text);
      u.lang = TAG[lang];
      u.voice = voices.find((v) => v.lang.replace('_', '-').toLowerCase() === u.lang.toLowerCase()) || voices.find((v) => v.lang.toLowerCase().startsWith(lang)) || null;
      u.rate = 0.95;
      let done = false;
      const fin = () => { if (done) return; done = true; if (id === speakId) Listener.resume(); resolve(); };
      u.onend = fin; u.onerror = fin;
      setTimeout(fin, 2500 + text.length * 130); // some engines never fire onend
      try { speechSynthesis.speak(u); } catch { fin(); }
    });
  }

  // ---------- speech recognition ----------
  let micBlocked = false;
  const voiceOK = () => !!SR && !micBlocked;

  function micFailed() {
    if (micBlocked) return;
    micBlocked = true;
    setBanner(t('errMic'), 'mic');
  }

  /** Continuous recogniser (home listening + countdown cancel). Pauses while TTS speaks. */
  const Listener = {
    rec: null, want: false, paused: false, handler: null,
    start(h) { this.handler = h; this.want = true; this._run(); },
    stop() { this.want = false; this._kill(); },
    pause() { this.paused = true; this._kill(); },
    resume() { this.paused = false; if (this.want) this._run(); },
    _kill() { const r = this.rec; this.rec = null; if (r) { r.onend = null; try { r.abort(); } catch { /* ignore */ } } },
    _run() {
      if (!SR || this.paused || this.rec || !this.want || micBlocked) return;
      const r = new SR();
      r.lang = TAG[S.lang]; r.continuous = true; r.interimResults = true;
      r.onresult = (e) => {
        let txt = '';
        for (let i = e.resultIndex; i < e.results.length; i++) txt += e.results[i][0].transcript;
        txt = txt.trim();
        if (txt) this.handler?.(txt, e.results[e.results.length - 1].isFinal);
      };
      r.onerror = (e) => { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { this.want = false; micFailed(); onListenBlocked(); } };
      r.onend = () => { this.rec = null; if (this.want && !this.paused) setTimeout(() => this._run(), 250); };
      try { r.start(); this.rec = r; } catch { /* already started */ }
    },
  };

  /** One-shot recogniser with a silence timeout. Resolves text or null. */
  let abortCurrentListen = null;
  function listenFor({ ms = QUESTION_TIMEOUT_MS, onText } = {}) {
    return new Promise((resolve) => {
      if (!voiceOK()) return resolve(null);
      const r = new SR();
      r.lang = TAG[S.lang]; r.interimResults = true; r.continuous = false;
      const deadline = Date.now() + ms;
      let last = '', got = false, done = false, t2 = null;
      const finish = (v) => {
        if (done) return; done = true; clearTimeout(t1); clearTimeout(t2);
        if (abortCurrentListen === finish) abortCurrentListen = null;
        r.onend = null; try { r.abort(); } catch { /* ignore */ }
        resolve(v);
      };
      const t1 = setTimeout(() => { if (!got) finish(null); }, ms);
      r.onresult = (e) => {
        got = true; clearTimeout(t1);
        let txt = '', fin = false;
        for (let i = e.resultIndex; i < e.results.length; i++) { txt += e.results[i][0].transcript; if (e.results[i].isFinal) fin = true; }
        last = txt.trim(); onText?.(last);
        if (fin) finish(last); else { clearTimeout(t2); t2 = setTimeout(() => finish(last || null), 3000); }
      };
      r.onerror = (e) => {
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { micFailed(); finish(null); }
      };
      r.onend = () => { // Chrome may end early on silence: restart until the deadline
        if (done) return;
        if (!got && Date.now() < deadline - 300) { try { r.start(); } catch { finish(null); } } else finish(last || null);
      };
      abortCurrentListen = finish;
      try { r.start(); } catch { finish(null); }
    });
  }

  // ---------- location ----------
  let lastFix = null;
  function getFix(timeout = 10000) {
    return new Promise((resolve) => {
      if (!navigator.geolocation) return resolve({ err: 'unsupported' });
      navigator.geolocation.getCurrentPosition(
        (p) => { lastFix = { lat: +p.coords.latitude.toFixed(6), lng: +p.coords.longitude.toFixed(6), acc: p.coords.accuracy, at: Date.now() }; clearBanner('loc'); resolve(lastFix); },
        (e) => resolve({ err: e.code === 1 ? 'denied' : 'unavailable' }),
        { enableHighAccuracy: true, timeout, maximumAge: 20000 },
      );
    });
  }
  const mapLink = (f) => `https://maps.google.com/?q=${f.lat},${f.lng}`;

  // ---------- family alerts (Cloudflare Worker) with offline queue ----------
  async function postAlert(item) {
    const base = workerBase();
    if (!base) return { r: 'nocfg' };
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), 9000);
    try {
      const res = await fetch(`${base}/alert`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: S.code, message: item.message, kind: item.kind }), signal: ctl.signal });
      clearTimeout(to);
      if (res.status === 429) return { r: 'limited' };
      if (!res.ok) return { r: 'failed' };
      const j = await res.json().catch(() => ({}));
      return j.linked > 0 ? { r: 'sent', n: j.sent ?? j.linked } : { r: 'none' };
    } catch { clearTimeout(to); return { r: 'offline' }; }
  }
  async function sendAlert(message, kind) {
    const out = await postAlert({ message, kind });
    if (out.r === 'offline') {
      S.queue.push({ id: Date.now() + Math.random(), message, kind, at: Date.now() });
      persist('queue');
      return { r: 'queued' };
    }
    return out;
  }
  let flushing = false;
  async function flushQueue() {
    if (flushing || !S.queue.length || !navigator.onLine || S.demo) return;
    flushing = true;
    try {
      for (const item of [...S.queue]) {
        const age = Date.now() - item.at;
        const out = age > QUEUE_MAX_AGE_MS ? { r: 'expired' } : await postAlert(item);
        if (out.r !== 'offline' && out.r !== 'failed') S.queue = S.queue.filter((q) => q.id !== item.id);
      }
      persist('queue');
    } finally { flushing = false; }
  }

  // ---------- emergency flow ----------
  let E = null; // active emergency session

  const VEH_KEYS = ['bike', 'car', 'auto', 'truck', 'bus', 'other'];
  const vehLabel = (v) => t(`veh_${v}`);

  function bubble(kind, text) {
    const d = document.createElement('div');
    d.className = `bubble ${kind}`; d.textContent = text;
    $('chat').append(d);
    d.scrollIntoView({ block: 'nearest' });
  }

  function applyInfo(my, a) {
    const i = my.info;
    if (a.vehicle && !i.vehicle) i.vehicle = a.vehicle;
    if (a.injured !== null) { i.injured = a.injured; i.many = false; } else if (a.many && i.injured === null) i.many = true;
    i.flags = [...new Set([...i.flags, ...a.flags])];
  }

  function cancelEmergency(my, quiet = false) {
    if (!my || my.cancelled) return;
    my.cancelled = true;
    abortCurrentListen?.(null); my.chipResolve?.(null);
    Listener.stop();
    if (E === my) E = null;
    go('home');
    if (!quiet) { toast(t('cancelled')); speak(t('cancelled')); }
    resumeIdle();
  }

  function renderChips(kind, my) {
    const box = $('chips'); box.replaceChildren();
    const mk = (label, payload) => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = label;
      b.addEventListener('click', () => my.chipResolve?.({ chip: payload, label }));
      box.append(b);
    };
    if (kind === 'q1') VEH_KEYS.forEach((v) => mk(vehLabel(v), { vehicle: v === 'other' ? null : v }));
    else { [0, 1, 2, 3, 4].forEach((n) => mk(String(n), { injured: n })); mk('5+', { many: true }); }
  }

  /** Wait for a spoken answer OR a chip tap. Never blocks longer than the question timeout (10s without voice). */
  function waitAnswer(my) {
    return new Promise((resolve) => {
      let done = false;
      const fin = (v) => { if (done) return; done = true; my.chipResolve = null; clearTimeout(cap); abortCurrentListen?.(null); $('q-listen').classList.add('off'); resolve(v); };
      my.chipResolve = (v) => fin(v);
      const canVoice = voiceOK();
      const cap = setTimeout(() => fin(null), canVoice ? QUESTION_TIMEOUT_MS + 4000 : 10000);
      $('q-listen').classList.toggle('off', !canVoice); $('q-live').textContent = '';
      if (canVoice) listenFor({ ms: QUESTION_TIMEOUT_MS, onText: (x) => { $('q-live').textContent = x; } }).then((txt) => fin(txt ? { text: txt } : null));
    });
  }

  async function ask(my, key, chipKind) {
    bubble('bot', t(key));
    renderChips(chipKind, my);
    await speak(t(key));
    if (my.cancelled) return false;
    const ans = await waitAnswer(my);
    if (my.cancelled) return false;
    if (ans?.text) {
      bubble('me', ans.text);
      const a = NLU.analyze(ans.text);
      if (a.cancel) { cancelEmergency(my); return false; }
      applyInfo(my, a);
    } else if (ans?.chip) {
      bubble('me', ans.label);
      applyInfo(my, { vehicle: ans.chip.vehicle ?? null, injured: ans.chip.injured ?? null, many: !!ans.chip.many, flags: [] });
    } else bubble('sys', t('noAnswer'));
    return true;
  }

  async function runEmergency(trigger) {
    if (E) return;
    Listener.stop();
    const my = E = { id: Date.now(), cancelled: false, trigger, info: { vehicle: null, injured: null, many: false, flags: [] }, loc: null, entryId: null };
    my.locPromise = getFix(10000);
    if (!SR) setBanner(t('errSpeech'), 'speech'); else if (micBlocked) setBanner(t('errMic'), 'mic');
    $('chat').replaceChildren(); $('chips').replaceChildren();
    go('questions');

    if (!(await ask(my, 'q1', 'q1'))) return;
    if (my.info.injured === null && !my.info.many) { if (!(await ask(my, 'q2', 'q2'))) return; } // skip Q2 if already answered in Q1
    if (my.cancelled) return;

    // ---- countdown ----
    go('countdown');
    Listener.start((txt) => { if (NLU.analyze(txt).cancel) cancelEmergency(my); });
    speak(t('sayCancel'));
    for (let n = 5; n >= 1; n--) {
      $('cd-num').textContent = String(n);
      await sleep(1000);
      if (my.cancelled) return;
    }
    Listener.stop();

    // ---- status ----
    go('status');
    const steps = [{ id: 'loc', st: 'pending', label: t('stLocation') }, { id: 'fam', st: 'pending', label: t('stFamily', { n: '…' }) }, { id: '112', st: 'pending', label: t('st112') }];
    const draw = () => $('steps').replaceChildren(...steps.map((s) => {
      const li = document.createElement('li'); li.className = s.st;
      const tick = document.createElement('span'); tick.className = 'tick'; tick.textContent = { ok: '✓', fail: '✕', warn: '!', pending: '…' }[s.st];
      const lb = document.createElement('span'); lb.textContent = s.label;
      li.append(tick, lb); return li;
    }));
    const set = async (id, st, label) => { const s = steps.find((x) => x.id === id); s.st = st; s.label = label; draw(); await sleep(700); };
    $('fb-links').replaceChildren();
    draw();

    // 1) location
    const fix = await my.locPromise;
    if (my.cancelled) return;
    if (fix.err) { my.loc = null; setBanner(t('errLoc'), 'loc'); await set('loc', 'fail', t('stLocationFail')); }
    else { my.loc = fix; clearBanner('loc'); await set('loc', 'ok', t('stLocation')); }

    // 2) family alert
    const info = my.info;
    const injured = info.injured !== null ? String(info.injured) : info.many ? t('multiple') : t('unknown');
    my.message = t('alertMsg', { name: S.name || t('someone'), n: injured, link: my.loc ? mapLink(my.loc) : t('locUnavailable'), time: fmtTime(Date.now()) });
    let delivered = false;
    if (S.demo) await set('fam', 'ok', t('stFamilyDemo'));
    else {
      const out = await sendAlert(my.message, 'alert');
      if (my.cancelled) return;
      if (out.r === 'sent') { delivered = true; await set('fam', 'ok', t('stFamily', { n: out.n })); }
      else if (out.r === 'queued') { await set('fam', 'warn', t('stFamilyQueued')); }
      else if (out.r === 'none') await set('fam', 'warn', t('stFamilyNone'));
      else if (out.r === 'nocfg') await set('fam', 'fail', t('stFamilyNoCfg'));
      else await set('fam', 'fail', t('stFamilyFail'));
    }
    if (!S.demo && !delivered) renderLinks($('fb-links'), my.message);

    // 3) 112 ready (never auto-dialled)
    await set('112', 'ok', S.demo ? t('st112Demo') : t('st112'));

    // log + last alert
    my.entryId = String(my.id);
    S.log.unshift({ id: my.entryId, time: new Date().toISOString(), lat: my.loc?.lat ?? null, lng: my.loc?.lng ?? null, injured: info.injured, many: info.many, vehicle: info.vehicle, demo: S.demo, safe: false });
    S.log = S.log.slice(0, 10);
    S.lastAlert = new Date().toISOString();
    persist('log', 'lastAlert'); renderLastAlert();

    await sleep(900);
    if (my.cancelled) return;
    showHelp(my, delivered);
  }

  function showHelp(my, delivered) {
    go('help');
    $('help-demo').textContent = S.demo ? `${t('demoSent')}. ${t('demoCall')}` : t('falseWarn');
    $('guidance').textContent = t('guidance');
    $('help-links').replaceChildren();
    if (!S.demo && !delivered) renderLinks($('help-links'), my.message);
    speak(t('guidance'));
  }

  /** SMS + WhatsApp links the user can tap (fallback when Telegram did not deliver). */
  function renderLinks(box, message) {
    box.replaceChildren();
    if (!S.contacts.length) return;
    const p = document.createElement('p'); p.textContent = t('fallbackTitle'); box.append(p);
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
    for (const c of S.contacts) {
      const sms = document.createElement('a'); sms.className = 'btn'; sms.textContent = t('sendSms', { n: c.name });
      sms.href = `sms:${c.phone}${ios ? '&' : '?'}body=${encodeURIComponent(message)}`;
      const wa = document.createElement('a'); wa.className = 'btn'; wa.textContent = t('sendWa', { n: c.name });
      wa.href = `https://wa.me/91${c.phone.replace(/\D/g, '').slice(-10)}?text=${encodeURIComponent(message)}`; wa.target = '_blank'; wa.rel = 'noopener';
      box.append(sms, wa);
    }
  }

  async function markSafe() {
    const my = E;
    if (!my) { go('home'); return; }
    const msg = t('safeMsg', { name: S.name || t('someone'), time: fmtTime(Date.now()) });
    if (!S.demo) {
      const out = await sendAlert(msg, 'safe');
      if (out.r !== 'sent' && out.r !== 'queued') renderLinks($('help-links'), msg);
    }
    const entry = S.log.find((l) => l.id === my.entryId);
    if (entry) { entry.safe = true; persist('log'); }
    E = null; my.cancelled = true;
    go('home');
    toast(S.demo ? t('demoSent') : t('safeDone'));
    speak(t('safeDone'));
    resumeIdle();
  }

  // ---------- home listening (tap mic and say a trigger phrase) ----------
  let listenTimer = null;
  function onListenBlocked() { if (screen === 'listen') { stopListenScreen(); runEmergency('tap'); } }

  function startListenScreen() {
    if (E) return;
    getFix(10000).then(() => {}); // warm permission + cache a fix
    if (!SR) { setBanner(t('errSpeech'), 'speech'); runEmergency('tap'); return; } // visual tap-through flow
    go('listen');
    $('listen-text').textContent = '';
    Listener.start((txt) => {
      $('listen-text').textContent = txt;
      if (NLU.analyze(txt).trigger) { stopListenScreen(); runEmergency('voice'); }
    });
    clearTimeout(listenTimer); listenTimer = setTimeout(() => { stopListenScreen(); go('home'); }, 60000);
  }
  function stopListenScreen() { clearTimeout(listenTimer); Listener.stop(); }

  const mic = $('mic');
  let pressTimer = null, longFired = false;
  mic.addEventListener('pointerdown', () => { longFired = false; mic.classList.add('pressing'); pressTimer = setTimeout(() => { longFired = true; mic.classList.remove('pressing'); runEmergency('long_press'); }, 700); });
  const endPress = () => { clearTimeout(pressTimer); mic.classList.remove('pressing'); };
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => mic.addEventListener(ev, endPress));
  mic.addEventListener('contextmenu', (e) => e.preventDefault());
  mic.addEventListener('click', () => { if (!longFired) startListenScreen(); });
  $('listen-stop').addEventListener('click', () => { stopListenScreen(); go('home'); });
  $('q-cancel').addEventListener('click', () => cancelEmergency(E));
  $('cd-cancel').addEventListener('click', () => cancelEmergency(E));
  $('safe').addEventListener('click', markSafe);
  $('call112').addEventListener('click', onCallClick);
  $('call-bar').addEventListener('click', onCallClick);

  // ---------- opt-in crash detection (app open) + wake lock ----------
  let checking = false, lastSpike = 0, wake = null;
  const motionSupported = () => 'DeviceMotionEvent' in window;

  function onMotion(e) {
    const a = e.accelerationIncludingGravity;
    if (!a || a.x == null || E || checking) return;
    const mag = Math.hypot(a.x, a.y, a.z);
    if (mag > CRASH_THRESHOLD[S.sens] && Date.now() - lastSpike > 20000) { lastSpike = Date.now(); crashCheck(); }
  }
  async function crashCheck() {
    checking = true;
    stopListenScreen();
    go('ok');
    try { navigator.vibrate?.([300, 150, 300, 150, 300]); } catch { /* ignore */ }
    let resolved = false;
    const outcome = new Promise((resolve) => { $('ok-btn').onclick = () => { resolved = true; resolve('ok'); }; });
    const spoken = (async () => {
      await speak(t('areYouOk'));
      if (resolved) return 'ok';
      if (!voiceOK()) { await sleep(CRASH_REPLY_MS); return 'none'; } // no mic: only the button can answer
      const txt = await listenFor({ ms: CRASH_REPLY_MS });
      if (txt) { const a = NLU.analyze(txt); return a.ok || a.cancel ? 'ok' : 'help'; }
      return 'none';
    })();
    const timeout = sleep(CRASH_REPLY_MS + 3000).then(() => 'none');
    const res = await Promise.race([outcome, spoken, timeout]);
    abortCurrentListen?.(null);
    checking = false;
    if (res === 'ok') { go('home'); resumeIdle(); } else runEmergency('crash');
  }
  async function lockOn() { try { if ('wakeLock' in navigator) { wake = await navigator.wakeLock.request('screen'); wake.addEventListener('release', () => { wake = null; }); } } catch { /* denied */ } }
  function lockOff() { try { wake?.release(); } catch { /* ignore */ } wake = null; }
  function crashStart() { window.addEventListener('devicemotion', onMotion); lockOn(); }
  function crashStop() { window.removeEventListener('devicemotion', onMotion); lockOff(); }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.crash && !wake) lockOn(); });
  function resumeIdle() { /* hook for future idle tasks (flush queue when back home) */ flushQueue(); }

  // ---------- contacts ----------
  const normPhone = (raw) => { let d = String(raw).replace(/\D/g, ''); if (d.length === 12 && d.startsWith('91')) d = d.slice(2); else if (d.length === 11 && d.startsWith('0')) d = d.slice(1); return /^[6-9]\d{9}$/.test(d) ? d : null; };
  function renderContacts() {
    const form = $('contacts-form'); form.replaceChildren();
    for (let i = 0; i < 3; i++) {
      const c = S.contacts[i] || { name: '', phone: '' };
      const box = document.createElement('div'); box.className = 'contact';
      box.innerHTML = `<label class="field"><span></span><input class="cn" maxlength="40" autocomplete="off"></label><label class="field"><span></span><input class="cp" inputmode="tel" autocomplete="off"></label>`;
      const [l1, l2] = box.querySelectorAll('label span'); l1.textContent = `${t('contactName')} ${i + 1}`; l2.textContent = t('contactPhone');
      box.querySelector('.cn').value = c.name; box.querySelector('.cp').value = c.phone;
      form.append(box);
    }
    const b = document.createElement('button'); b.type = 'submit'; b.className = 'btn primary'; b.textContent = t('save'); form.append(b);
  }
  $('contacts-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const out = [];
    for (const box of $('contacts-form').querySelectorAll('.contact')) {
      const name = box.querySelector('.cn').value.trim(), raw = box.querySelector('.cp').value.trim();
      if (!name && !raw) continue;
      const phone = normPhone(raw);
      if (!name || !phone) { toast(t('badPhone')); return; }
      out.push({ name, phone });
    }
    S.contacts = out; persist('contacts'); toast(t('saved'));
  });

  // ---------- family setup ----------
  function ensureCode() {
    if (S.code) return;
    const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789', rnd = new Uint8Array(16);
    crypto.getRandomValues(rnd);
    S.code = Array.from(rnd, (b) => abc[b % abc.length]).join('');
    persist('code');
  }
  const familyLink = () => (botName() ? `https://t.me/${botName()}?start=${S.code}` : '');
  async function renderFamily() {
    ensureCode();
    $('fam-msg').textContent = ''; $('fam-linked').textContent = '';
    if (!botName() && workerBase()) {
      try { const r = await fetch(`${workerBase()}/info`); const j = await r.json(); if (j.bot) { S.bot = j.bot; persist('bot'); } } catch { /* offline */ }
    }
    const link = familyLink();
    $('fam-link').value = link;
    $('qr').replaceChildren(); $('qr').classList.toggle('hidden', !link);
    if (link) { try { $('qr').innerHTML = QR.svg(link); } catch { /* too long */ } }
    else $('fam-msg').textContent = t('needWorker');
  }
  $('fam-copy').addEventListener('click', async () => { const l = $('fam-link').value; if (!l) return toast(t('needWorker')); try { await navigator.clipboard.writeText(l); toast(t('copied')); } catch { $('fam-link').select(); } });
  $('fam-share').addEventListener('click', async () => { const l = $('fam-link').value; if (!l) return toast(t('needWorker')); try { if (navigator.share) await navigator.share({ title: 'Voice Rescue', text: t('familyHelp'), url: l }); else await navigator.clipboard.writeText(l); } catch { /* cancelled */ } });
  $('fam-check').addEventListener('click', async () => {
    if (!workerBase()) return toast(t('needWorker'));
    try { const r = await fetch(`${workerBase()}/status?code=${encodeURIComponent(S.code)}`); const j = await r.json(); $('fam-linked').textContent = t('linkedCount', { n: j.linked ?? 0 }); } catch { toast(t('errOffline')); }
  });
  $('fam-test').addEventListener('click', async () => {
    if (!workerBase()) return toast(t('needWorker'));
    if (S.demo) return toast(t('demoSent'));
    const out = await sendAlert(t('testMsg'), 'test');
    toast(out.r === 'sent' || out.r === 'queued' ? t('testSent') : t('testFail'));
  });

  // ---------- settings ----------
  function renderSettings() {
    $('set-name').value = S.name; $('set-demo').checked = S.demo; $('set-voice').checked = S.voice;
    $('set-crash').checked = S.crash; $('set-sens').value = String(S.sens);
    $('set-worker').value = S.workerUrl; $('set-bot').value = S.bot;
    $('set-crash-note').textContent = motionSupported() ? '' : t('crashUnsupported');
  }
  $('set-name').addEventListener('change', (e) => { S.name = e.target.value.trim(); persist('name'); });
  $('set-voice').addEventListener('change', (e) => { S.voice = e.target.checked; persist('voice'); });
  $('set-sens').addEventListener('change', (e) => { S.sens = Number(e.target.value); persist('sens'); });
  $('set-worker').addEventListener('change', (e) => { S.workerUrl = e.target.value.trim(); persist('workerUrl'); });
  $('set-bot').addEventListener('change', (e) => { S.bot = e.target.value.trim().replace(/^@/, ''); persist('bot'); });
  $('set-demo').addEventListener('change', (e) => {
    if (!e.target.checked && !confirm(t('demoOffConfirm'))) { e.target.checked = true; return; }
    S.demo = e.target.checked; persist('demo'); applyI18n();
  });
  $('set-crash').addEventListener('change', async (e) => {
    if (e.target.checked) {
      if (!motionSupported()) { e.target.checked = false; return toast(t('crashUnsupported')); }
      try { if (typeof DeviceMotionEvent.requestPermission === 'function' && (await DeviceMotionEvent.requestPermission()) !== 'granted') { e.target.checked = false; return; } } catch { e.target.checked = false; return; }
      S.crash = true; crashStart();
    } else { S.crash = false; crashStop(); }
    persist('crash');
  });
  $('set-reset').addEventListener('click', () => { if (confirm(t('resetConfirm'))) { store.clear(); location.reload(); } });

  // ---------- incident log ----------
  function renderLog() {
    const ul = $('log-list'); ul.replaceChildren();
    $('log-clear').classList.toggle('hidden', !S.log.length);
    if (!S.log.length) { const li = document.createElement('li'); li.textContent = t('logEmpty'); ul.append(li); return; }
    for (const e of S.log) {
      const li = document.createElement('li');
      const b = document.createElement('b'); b.textContent = fmtTime(e.time) + (e.demo ? ` · ${t('demoTag')}` : '') + (e.safe ? ' ✓' : '');
      const inj = document.createElement('span'); inj.textContent = t('injuredN', { n: e.injured ?? (e.many ? t('multiple') : t('unknown')) }) + (e.vehicle ? ` · ${vehLabel(e.vehicle)}` : '');
      li.append(b, inj);
      if (e.lat !== null) { const a = document.createElement('a'); a.href = mapLink(e); a.target = '_blank'; a.rel = 'noopener'; a.textContent = `${e.lat}, ${e.lng}`; li.append(a); }
      const del = document.createElement('button'); del.className = 'btn ghost'; del.textContent = t('del');
      del.addEventListener('click', () => { S.log = S.log.filter((x) => x.id !== e.id); persist('log'); renderLog(); });
      li.append(del); ul.append(li);
    }
  }
  $('log-clear').addEventListener('click', () => { S.log = []; persist('log'); renderLog(); });

  // ---------- wiring + boot ----------
  for (const b of document.querySelectorAll('.langs button')) b.addEventListener('click', () => {
    S.lang = b.dataset.lang; persist('lang'); applyI18n();
    if (screen !== 'home') go(screen); // refresh dynamic screens in the new language
  });
  for (const b of document.querySelectorAll('[data-go]')) b.addEventListener('click', () => go(b.dataset.go));
  $('btn-back').addEventListener('click', () => go('home'));

  let installEvt = null;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; $('btn-install').classList.remove('hidden'); });
  $('btn-install').addEventListener('click', async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice.catch(() => {}); installEvt = null; $('btn-install').classList.add('hidden'); });
  window.addEventListener('appinstalled', () => $('btn-install').classList.add('hidden'));

  window.addEventListener('online', flushQueue); // retry queued alerts when back online
  window.addEventListener('offline', () => toast(t('errOffline')));

  function boot() {
    ensureCode();
    applyI18n();
    go('home');
    if (S.crash && motionSupported()) crashStart();
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
    flushQueue();
    if (new URLSearchParams(location.search).get('action') === 'emergency') runEmergency('shortcut'); // manifest shortcut
  }
  boot();
})();

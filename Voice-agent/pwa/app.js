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
    name: '', voiceName: '', demo: true, voice: true, crash: false, sens: 2, workerUrl: '', bot: '',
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
  const EMERGENCY_SCREENS = new Set(['home', 'listen', 'questions', 'countdown', 'status', 'assist']);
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
    if ($('btn-assist')) $('btn-assist').textContent = at('btn');
    fillVoiceSelect();
    $('demo-pill').textContent = S.demo ? `${t('demoMode')} ✓` : t('falseWarn');
    renderLastAlert();
  }
  function renderLastAlert() { $('last-alert').textContent = S.lastAlert ? t('lastAlert', { t: fmtTime(S.lastAlert) }) : t('noAlert'); }

  function go(name) {
    if (name !== 'assist' && A) stopAssistant(); // leaving the assistant screen ends the assistant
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
    const load = () => { voices = speechSynthesis.getVoices(); fillVoiceSelect(); };
    load(); speechSynthesis.addEventListener?.('voiceschanged', load);
  }
  const vLang = (v) => v.lang.replace('_', '-').toLowerCase();
  /** Best-sounding voice for the language: the chosen one, else the highest "natural" score. */
  function pickVoice(lang) {
    const pool = voices.filter((v) => vLang(v).startsWith(lang));
    if (S.voiceName) { const m = pool.find((v) => v.name === S.voiceName); if (m) return m; }
    const tag = TAG[lang].toLowerCase();
    const score = (v) => {
      const n = v.name.toLowerCase(); let sc = 0;
      if (vLang(v) === tag) sc += 5;
      if (/natural|neural|online/.test(n)) sc += 30;
      if (/google/.test(n)) sc += 20;
      if (/enhanced|premium|siri|wavenet/.test(n)) sc += 20;
      if (!v.localService) sc += 10;
      if (/espeak|compact|default/.test(n)) sc -= 30;
      return sc;
    };
    return pool.sort((a, b) => score(b) - score(a))[0] || null;
  }
  function fillVoiceSelect() {
    const sel = $('set-vname'); if (!sel) return;
    $('voice-lbl').textContent = at('voiceLbl');
    sel.replaceChildren(new Option(at('voiceAuto'), ''));
    for (const v of voices.filter((x) => vLang(x).startsWith(S.lang))) sel.append(new Option(v.name, v.name));
    sel.value = [...sel.options].some((o) => o.value === S.voiceName) ? S.voiceName : '';
  }
  /** Speaks sentence by sentence with tiny pauses (sounds more natural, avoids Chrome cutting long text). */
  function speak(text, lang = S.lang, force = false) {
    return new Promise((resolve) => {
      if ((!S.voice && !force) || !text || !('speechSynthesis' in window)) return resolve();
      const id = ++speakId;
      Listener.pause();
      try { speechSynthesis.cancel(); } catch { /* ignore */ }
      const parts = String(text).split(/(?<=[.!?।])\s+/).filter(Boolean);
      let finished = false, i = 0;
      const fin = () => { if (finished) return; finished = true; if (id === speakId) Listener.resume(); resolve(); };
      const next = () => {
        if (id !== speakId || i >= parts.length) return fin();
        const part = parts[i++];
        const u = new SpeechSynthesisUtterance(part);
        u.lang = TAG[lang]; u.voice = pickVoice(lang); u.rate = 0.95; u.pitch = 1;
        let done = false, guard = null;
        const adv = () => { if (done) return; done = true; clearTimeout(guard); setTimeout(next, 120); };
        guard = setTimeout(adv, 2500 + part.length * 130); // some engines never fire onend
        u.onend = adv; u.onerror = adv;
        try { speechSynthesis.speak(u); } catch { adv(); }
      };
      next();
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

  function bubble(kind, text, box = 'chat') {
    const d = document.createElement('div');
    d.className = `bubble ${kind}`; d.textContent = text;
    $(box).append(d);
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
    else { [1, 2, 3, 4].forEach((n) => mk(String(n), { injured: n })); mk('5+', { many: true }); }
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

  // ---------- voice assistant (guides the whole app by asking questions) ----------
  const AST = {
    en: {
      btn: '🎙 Voice assistant',
      voiceLbl: 'Voice (pick the most natural one)', voiceAuto: 'Auto (best available)', voiceTest: 'Hello, this is how I sound.',
      hello: "Hi, I'm your Voice Rescue assistant. I can start an emergency, set up your name and contacts, or tell you about any screen. Say: setup, emergency, contacts, family, settings, or history. What would you like?",
      menu: 'You can say: setup, emergency, contacts, family, settings, history, or stop.',
      didnt: "Sorry, I didn't catch that.",
      bye: 'Okay, closing the assistant. Stay safe.',
      novoice: 'Voice recognition is not available here, so please tap the buttons.',
      emergencyGo: 'Starting the emergency questions now.',
      askName: 'What is your name? Say skip to leave it.',
      gotName: 'Nice to meet you, {n}.',
      askContactName: "Who should I alert in an emergency? Say the contact's name, or say skip.",
      askContactPhone: "Now say {n}'s 10 digit mobile number, one digit at a time.",
      badPhone: "I couldn't get a valid 10 digit number.",
      retryPhone: "Let's try once more. Say the 10 digit number.",
      confirmContact: 'I heard {n}, number {p}. Should I save this contact?',
      savedContact: 'Saved {n} as an emergency contact.',
      notSaved: 'Okay, not saved.',
      tooMany: 'You already have 3 contacts. Delete one in the Contacts screen first.',
      phoneFail: 'I could not get the number. You can type it in the Contacts screen.',
      askDemo: 'Demo mode is currently {s}. In demo mode no real alerts are sent. Should demo mode be on? Say yes or no.',
      onWord: 'on', offWord: 'off',
      demoOn: 'Demo mode is on. No real alerts will be sent.',
      demoOff: 'Demo mode is off. Real alerts will be sent in an emergency.',
      setupIntro: "Let's set up the app in three quick steps: your name, an emergency contact, and demo mode.",
      setupDone: 'Setup finished. Press and hold the big microphone, or tell me emergency, any time.',
      settingsSummary: 'Your name is {n}. Demo mode is {d}. You have {c} emergency contacts. Say name, contact, or demo to change one, or say stop.',
      noName: 'not set',
      logNone: 'You have no saved incidents.',
      logSummary: 'You have {c} saved incidents. The latest was on {t}, with {i} injured.',
      openAsk: 'Do you want me to open that screen?',
      familySummary: 'Family alerts work through Telegram. Your family opens the link from the Family screen, and then they receive your alerts.',
      famLinked: '{n} family members are linked.',
      famNoCfg: 'Family alerts are not set up yet.',
      langDone: 'Okay, I will speak English now.',
      c_setup: 'Setup guide', c_emergency: 'Emergency', c_contacts: 'Add contact', c_family: 'Family', c_settings: 'Settings', c_log: 'History',
      c_yes: 'Yes', c_no: 'No', c_skip: 'Skip', c_name: 'Name', c_demo: 'Demo mode',
    },
    hi: {
      btn: '🎙 वॉइस असिस्टेंट',
      voiceLbl: 'आवाज़ (सबसे स्वाभाविक चुनें)', voiceAuto: 'अपने आप (सबसे अच्छी)', voiceTest: 'नमस्ते, मैं ऐसा सुनाई देता हूँ।',
      hello: 'नमस्ते, मैं आपका वॉइस रेस्क्यू असिस्टेंट हूँ। मैं इमरजेंसी शुरू कर सकता हूँ, आपका नाम और संपर्क सेट कर सकता हूँ, या किसी भी स्क्रीन के बारे में बता सकता हूँ। बोलिए: सेटअप, इमरजेंसी, कॉन्टैक्ट, फैमिली, सेटिंग्स, या हिस्ट्री। आप क्या करना चाहेंगे?',
      menu: 'आप बोल सकते हैं: सेटअप, इमरजेंसी, कॉन्टैक्ट, फैमिली, सेटिंग्स, हिस्ट्री, या स्टॉप।',
      didnt: 'माफ़ कीजिए, मैं समझ नहीं पाया।',
      bye: 'ठीक है, असिस्टेंट बंद कर रहा हूँ। सुरक्षित रहें।',
      novoice: 'यहाँ वॉयस पहचान उपलब्ध नहीं है, कृपया बटन दबाएँ।',
      emergencyGo: 'अभी इमरजेंसी के सवाल शुरू कर रहा हूँ।',
      askName: "आपका नाम क्या है? छोड़ने के लिए 'स्किप' बोलिए।",
      gotName: 'आपसे मिलकर खुशी हुई, {n}।',
      askContactName: "इमरजेंसी में मुझे किसे अलर्ट करना चाहिए? संपर्क का नाम बोलिए, या 'स्किप' बोलिए।",
      askContactPhone: '{n} का 10 अंकों का मोबाइल नंबर एक-एक अंक करके बोलिए।',
      badPhone: 'मुझे सही 10 अंकों का नंबर नहीं मिला।',
      retryPhone: 'एक बार फिर कोशिश करते हैं। 10 अंकों का नंबर बोलिए।',
      confirmContact: 'मैंने सुना {n}, नंबर {p}। क्या यह संपर्क सेव कर दूँ?',
      savedContact: '{n} को इमरजेंसी संपर्क के रूप में सेव कर दिया।',
      notSaved: 'ठीक है, सेव नहीं किया।',
      tooMany: 'आपके पास पहले से 3 संपर्क हैं। पहले संपर्क स्क्रीन से एक हटाइए।',
      phoneFail: 'मैं नंबर नहीं समझ पाया। आप इसे संपर्क स्क्रीन में टाइप कर सकते हैं।',
      askDemo: 'डेमो मोड अभी {s} है। डेमो मोड में असली अलर्ट नहीं भेजे जाते। क्या डेमो मोड चालू रहे? हाँ या नहीं बोलिए।',
      onWord: 'चालू', offWord: 'बंद',
      demoOn: 'डेमो मोड चालू है। कोई असली अलर्ट नहीं भेजा जाएगा।',
      demoOff: 'डेमो मोड बंद है। इमरजेंसी में असली अलर्ट भेजे जाएंगे।',
      setupIntro: 'आइए तीन आसान चरणों में ऐप सेट करें: आपका नाम, एक इमरजेंसी संपर्क, और डेमो मोड।',
      setupDone: 'सेटअप पूरा हुआ। बड़े माइक को दबाकर रखिए, या मुझसे कभी भी इमरजेंसी बोलिए।',
      settingsSummary: 'आपका नाम {n} है। डेमो मोड {d} है। आपके {c} इमरजेंसी संपर्क हैं। बदलने के लिए नाम, कॉन्टैक्ट या डेमो बोलिए, या स्टॉप बोलिए।',
      noName: 'सेट नहीं है',
      logNone: 'कोई सेव की हुई घटना नहीं है।',
      logSummary: 'आपकी {c} घटनाएँ सेव हैं। सबसे ताज़ा {t} को थी, जिसमें {i} घायल थे।',
      openAsk: 'क्या मैं वह स्क्रीन खोल दूँ?',
      familySummary: 'फैमिली अलर्ट टेलीग्राम से काम करते हैं। आपका परिवार फैमिली स्क्रीन का लिंक खोलकर जुड़ता है, फिर उन्हें आपके अलर्ट मिलते हैं।',
      famLinked: '{n} परिवार के सदस्य जुड़े हैं।',
      famNoCfg: 'फैमिली अलर्ट अभी सेट नहीं हैं।',
      langDone: 'ठीक है, अब मैं हिन्दी में बोलूँगा।',
      c_setup: 'सेटअप गाइड', c_emergency: 'इमरजेंसी', c_contacts: 'कॉन्टैक्ट जोड़ें', c_family: 'फैमिली', c_settings: 'सेटिंग्स', c_log: 'हिस्ट्री',
      c_yes: 'हाँ', c_no: 'नहीं', c_skip: 'स्किप', c_name: 'नाम', c_demo: 'डेमो मोड',
    },
    te: {
      btn: '🎙 వాయిస్ అసిస్టెంట్',
      voiceLbl: 'వాయిస్ (అత్యంత సహజమైనది ఎంచుకోండి)', voiceAuto: 'ఆటో (ఉత్తమమైనది)', voiceTest: 'నమస్కారం, నా గొంతు ఇలా ఉంటుంది.',
      hello: 'నమస్కారం, నేను మీ వాయిస్ రెస్క్యూ అసిస్టెంట్‌ని. నేను ఎమర్జెన్సీ ప్రారంభించగలను, మీ పేరు మరియు కాంటాక్ట్‌లు సెట్ చేయగలను, లేదా ఏ స్క్రీన్ గురించైనా చెప్పగలను. చెప్పండి: సెటప్, ఎమర్జెన్సీ, కాంటాక్ట్, ఫ్యామిలీ, సెట్టింగ్స్, లేదా హిస్టరీ. మీకు ఏం కావాలి?',
      menu: 'మీరు చెప్పవచ్చు: సెటప్, ఎమర్జెన్సీ, కాంటాక్ట్, ఫ్యామిలీ, సెట్టింగ్స్, హిస్టరీ, లేదా స్టాప్.',
      didnt: 'క్షమించండి, నాకు అర్థం కాలేదు.',
      bye: 'సరే, అసిస్టెంట్‌ని మూసేస్తున్నాను. జాగ్రత్తగా ఉండండి.',
      novoice: 'ఇక్కడ వాయిస్ గుర్తింపు అందుబాటులో లేదు, దయచేసి బటన్లు నొక్కండి.',
      emergencyGo: 'ఇప్పుడు ఎమర్జెన్సీ ప్రశ్నలు ప్రారంభిస్తున్నాను.',
      askName: "మీ పేరు ఏమిటి? వదిలేయడానికి 'స్కిప్' అనండి.",
      gotName: 'మిమ్మల్ని కలవడం సంతోషం, {n}.',
      askContactName: "ఎమర్జెన్సీలో నేను ఎవరిని అలర్ట్ చేయాలి? కాంటాక్ట్ పేరు చెప్పండి, లేదా 'స్కిప్' అనండి.",
      askContactPhone: '{n} 10 అంకెల మొబైల్ నంబర్‌ను ఒక్కో అంకె చొప్పున చెప్పండి.',
      badPhone: 'నాకు సరైన 10 అంకెల నంబర్ అందలేదు.',
      retryPhone: 'మరోసారి ప్రయత్నిద్దాం. 10 అంకెల నంబర్ చెప్పండి.',
      confirmContact: 'నాకు వినిపించింది {n}, నంబర్ {p}. ఈ కాంటాక్ట్‌ను సేవ్ చేయమంటారా?',
      savedContact: '{n}ని ఎమర్జెన్సీ కాంటాక్ట్‌గా సేవ్ చేశాను.',
      notSaved: 'సరే, సేవ్ చేయలేదు.',
      tooMany: 'మీకు ఇప్పటికే 3 కాంటాక్ట్‌లు ఉన్నాయి. ముందు కాంటాక్ట్స్ స్క్రీన్‌లో ఒకటి తొలగించండి.',
      phoneFail: 'నేను నంబర్ అర్థం చేసుకోలేకపోయాను. కాంటాక్ట్స్ స్క్రీన్‌లో టైప్ చేయవచ్చు.',
      askDemo: 'డెమో మోడ్ ప్రస్తుతం {s}. డెమో మోడ్‌లో నిజమైన అలర్ట్‌లు పంపబడవు. డెమో మోడ్ ఆన్‌లో ఉండాలా? అవును లేదా కాదు అనండి.',
      onWord: 'ఆన్', offWord: 'ఆఫ్',
      demoOn: 'డెమో మోడ్ ఆన్‌లో ఉంది. నిజమైన అలర్ట్‌లు పంపబడవు.',
      demoOff: 'డెమో మోడ్ ఆఫ్‌లో ఉంది. ఎమర్జెన్సీలో నిజమైన అలర్ట్‌లు పంపబడతాయి.',
      setupIntro: 'మూడు సులభమైన దశల్లో యాప్‌ను సెట్ చేద్దాం: మీ పేరు, ఒక ఎమర్జెన్సీ కాంటాక్ట్, మరియు డెమో మోడ్.',
      setupDone: 'సెటప్ పూర్తయింది. పెద్ద మైక్‌ను నొక్కి పట్టుకోండి, లేదా ఎప్పుడైనా నాకు ఎమర్జెన్సీ అని చెప్పండి.',
      settingsSummary: 'మీ పేరు {n}. డెమో మోడ్ {d}. మీకు {c} ఎమర్జెన్సీ కాంటాక్ట్‌లు ఉన్నాయి. మార్చడానికి పేరు, కాంటాక్ట్ లేదా డెమో అనండి, లేదా స్టాప్ అనండి.',
      noName: 'సెట్ చేయలేదు',
      logNone: 'సేవ్ చేసిన సంఘటనలు ఏవీ లేవు.',
      logSummary: 'మీకు {c} సంఘటనలు సేవ్ అయ్యాయి. తాజాది {t} న, {i} గాయపడ్డారు.',
      openAsk: 'ఆ స్క్రీన్ తెరవమంటారా?',
      familySummary: 'ఫ్యామిలీ అలర్ట్‌లు టెలిగ్రామ్ ద్వారా పనిచేస్తాయి. మీ కుటుంబం ఫ్యామిలీ స్క్రీన్‌లోని లింక్ తెరిచి కనెక్ట్ అవుతారు, అప్పుడు వారికి మీ అలర్ట్‌లు వస్తాయి.',
      famLinked: '{n} కుటుంబ సభ్యులు కనెక్ట్ అయ్యారు.',
      famNoCfg: 'ఫ్యామిలీ అలర్ట్‌లు ఇంకా సెట్ కాలేదు.',
      langDone: 'సరే, ఇప్పుడు తెలుగులో మాట్లాడతాను.',
      c_setup: 'సెటప్ గైడ్', c_emergency: 'ఎమర్జెన్సీ', c_contacts: 'కాంటాక్ట్ జోడించు', c_family: 'ఫ్యామిలీ', c_settings: 'సెట్టింగ్స్', c_log: 'హిస్టరీ',
      c_yes: 'అవును', c_no: 'కాదు', c_skip: 'స్కిప్', c_name: 'పేరు', c_demo: 'డెమో మోడ్',
    },
  };
  const at = (key, vars = {}) => String(AST[S.lang]?.[key] ?? AST.en[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? `{${k}}`);

  // Words the assistant understands (English, Hindi and Telugu, Latin or native script)
  const KW = {
    stop: ['stop', 'exit', 'quit', 'home', 'back', 'close', 'bye', 'बंद', 'रुको', 'स्टॉप', 'होम', 'वापस', 'ఆపు', 'స్టాప్', 'హోమ్', 'వెనుక'],
    hindi: ['hindi', 'हिंदी', 'हिन्दी', 'హిందీ'],
    telugu: ['telugu', 'तेलुगु', 'తెలుగు'],
    english: ['english', 'अंग्रेज़ी', 'अंग्रेजी', 'इंग्लिश', 'ఇంగ్లీష్'],
    setup: ['setup', 'set up', 'guide', 'walkthrough', 'tour', 'सेटअप', 'गाइड', 'సెటప్', 'గైడ్'],
    contacts: ['contact', 'कॉन्टैक्ट', 'संपर्क', 'कांटेक्ट', 'కాంటాక్ట్', 'సంప్రదింపు'],
    family: ['family', 'telegram', 'परिवार', 'फैमिली', 'ఫ్యామిలీ', 'కుటుంబం'],
    settings: ['setting', 'सेटिंग', 'సెట్టింగ్'],
    log: ['history', 'incident', 'हिस्ट्री', 'इतिहास', 'हिस्टरी', 'హిస్టరీ', 'చరిత్ర'],
    repeat: ['repeat', 'options', 'what can', 'again', 'दोबारा', 'फिर से', 'మళ్లీ'],
    emergency: ['emergency', 'accident', 'help me', 'help', 'sos', 'crash', 'इमरजेंसी', 'आपातकाल', 'दुर्घटना', 'एक्सीडेंट', 'मदद', 'ఎమర్జెన్సీ', 'ప్రమాదం', 'యాక్సిడెంట్', 'సహాయం'],
    name: ['name', 'naam', 'नाम', 'పేరు'],
    demo: ['demo', 'डेमो', 'డెమో'],
  };
  const YES = ['yes', 'yeah', 'yep', 'sure', 'ok', 'okay', 'haan', 'han', 'haa', 'ji', 'हाँ', 'हां', 'हा', 'जी', 'ठीक', 'అవును', 'ఔను', 'సరే'];
  const NO = ['no', 'nope', 'nahi', 'nahin', 'नहीं', 'नही', 'ना', 'కాదు', 'వద్దు', 'లేదు'];
  const SKIP = ['skip', 'स्किप', 'छोड़ो', 'छोड़', 'స్కిప్', 'వదిలేయి'];
  const words = (txt) => String(txt).toLowerCase().split(/[\s,.!?।]+/).filter(Boolean);
  const isSkip = (txt) => words(txt).some((w) => SKIP.includes(w));
  const yesNo = (txt) => { const w = words(txt); if (w.some((x) => NO.includes(x))) return 'no'; if (w.some((x) => YES.includes(x))) return 'yes'; return null; };
  function parseCmd(txt, keys) {
    const s = String(txt).toLowerCase();
    for (const k of keys) if (KW[k].some((w) => s.includes(w))) return k;
    return null;
  }
  const MAIN_CMDS = ['stop', 'hindi', 'telugu', 'english', 'setup', 'contacts', 'family', 'settings', 'log', 'repeat'];
  const NUM_WORDS = { zero: 0, oh: 0, one: 1, won: 1, two: 2, to: 2, too: 2, three: 3, four: 4, for: 4, five: 5, six: 6, seven: 7, eight: 8, ate: 8, nine: 9 };
  function digitsOf(s) {
    return String(s).toLowerCase()
      .replace(/[०-९]/g, (c) => String(c.charCodeAt(0) - 0x966)) // Devanagari digits
      .replace(/[౦-౯]/g, (c) => String(c.charCodeAt(0) - 0xC66)) // Telugu digits
      .split(/[^a-z0-9]+/).map((w) => (w in NUM_WORDS ? String(NUM_WORDS[w]) : /^\d+$/.test(w) ? w : '')).join('');
  }
  const cleanName = (s) => String(s).replace(/^(my name is|i am|i'm|this is|mera naam|मेरा नाम|నా పేరు)\s+/i, '').replace(/\s+(hai|है)$/i, '').replace(/[^\p{L}\p{M}\s.'-]/gu, '').trim().slice(0, 40);

  let A = null; // active assistant session

  function mountAssistantUI() {
    const sec = document.createElement('section');
    sec.id = 's-assist'; sec.className = 'screen hidden';
    sec.innerHTML = '<div id="a-chat" class="chat" aria-live="polite"></div><div id="a-chips" class="chips"></div>' +
      '<div id="a-listen" class="listenrow off"><i></i><span id="a-live"></span></div>' +
      '<button id="a-stop" class="btn cancel" data-i18n="stop"></button>';
    document.querySelector('main').append(sec);
    const btn = document.createElement('button');
    btn.id = 'btn-assist'; btn.className = 'btn primary';
    $('s-home').querySelector('.grid').before(btn);
    btn.addEventListener('click', runAssistant);
    const lab = document.createElement('label'); lab.className = 'field';
    lab.innerHTML = '<span id="voice-lbl"></span><select id="set-vname"></select>';
    $('set-voice').closest('label').after(lab);
    $('set-vname').addEventListener('change', (e) => { S.voiceName = e.target.value; persist('voiceName'); speak(at('voiceTest'), S.lang, true); });
    $('a-stop').addEventListener('click', () => { stopAssistant(); go('home'); });
  }

  function stopAssistant() {
    const my = A; if (!my) return;
    my.on = false; A = null; speakId++;
    abortCurrentListen?.(null); my.chipResolve?.(null);
    try { speechSynthesis.cancel(); } catch { /* ignore */ }
    $('a-listen').classList.add('off');
  }

  const aBubble = (kind, text) => bubble(kind, text, 'a-chat');
  async function aSay(my, text) {
    if (!my.on) return;
    aBubble('bot', text);
    await speak(text, S.lang, true); // the assistant always speaks, even if "voice replies" is off
  }
  function renderAChips(my, cmds) {
    const box = $('a-chips'); box.replaceChildren();
    for (const c of cmds) {
      const b = document.createElement('button'); b.type = 'button'; b.textContent = at(`c_${c}`);
      b.addEventListener('click', () => my.chipResolve?.(c));
      box.append(b);
    }
  }
  /** Wait for a spoken answer or a chip tap. Resolves text, or null on silence. */
  function aHear(my, ms = 9000) {
    return new Promise((resolve) => {
      if (!my.on) return resolve(null);
      let done = false;
      const canVoice = voiceOK();
      const fin = (v) => { if (done) return; done = true; my.chipResolve = null; clearTimeout(cap); abortCurrentListen?.(null); $('a-listen').classList.add('off'); resolve(v); };
      const cap = setTimeout(() => fin(null), canVoice ? ms + 3000 : 60000);
      my.chipResolve = fin;
      $('a-live').textContent = '';
      if (canVoice) {
        $('a-listen').classList.remove('off');
        listenFor({ ms, onText: (x) => { $('a-live').textContent = x; } }).then((txt) => fin(txt ? String(txt) : null));
      }
    });
  }
  async function askYesNo(my, prompt) {
    for (let i = 0; i < 2 && my.on; i++) {
      await aSay(my, i ? at('didnt') + ' ' + prompt : prompt);
      renderAChips(my, ['yes', 'no']);
      const txt = await aHear(my, 7000);
      if (!my.on) return null;
      if (txt) { aBubble('me', txt); const yn = yesNo(txt); if (yn) return yn; }
    }
    return null;
  }
  async function offerOpen(my, name) {
    if ((await askYesNo(my, at('openAsk'))) === 'yes') { stopAssistant(); go(name); }
  }

  async function askName(my) {
    await aSay(my, at('askName')); renderAChips(my, ['skip']);
    const txt = await aHear(my, 10000);
    if (!my.on || !txt) return;
    aBubble('me', txt);
    if (isSkip(txt)) return;
    const name = cleanName(txt); if (!name) return;
    S.name = name; persist('name');
    await aSay(my, at('gotName', { n: name }));
  }
  async function addContact(my) {
    if (S.contacts.length >= 3) { await aSay(my, at('tooMany')); return; }
    await aSay(my, at('askContactName')); renderAChips(my, ['skip']);
    const nm = await aHear(my, 10000);
    if (!my.on || !nm) return;
    aBubble('me', nm);
    if (isSkip(nm)) return;
    const name = cleanName(nm); if (!name) return;
    let phone = null;
    for (let i = 0; i < 2 && !phone && my.on; i++) {
      await aSay(my, i ? at('retryPhone') : at('askContactPhone', { n: name })); renderAChips(my, ['skip']);
      const ph = await aHear(my, 12000);
      if (!my.on) return;
      if (ph) { aBubble('me', ph); if (isSkip(ph)) return; phone = normPhone(digitsOf(ph)); }
      if (!phone) await aSay(my, at('badPhone'));
    }
    if (!phone) { await aSay(my, at('phoneFail')); return; }
    const yn = await askYesNo(my, at('confirmContact', { n: name, p: phone.split('').join(' ') }));
    if (yn === 'yes') { S.contacts.push({ name, phone }); persist('contacts'); await aSay(my, at('savedContact', { n: name })); }
    else await aSay(my, at('notSaved'));
  }
  async function askDemo(my) {
    const yn = await askYesNo(my, at('askDemo', { s: S.demo ? at('onWord') : at('offWord') }));
    if (!yn) return;
    if (yn === 'yes') { S.demo = true; persist('demo'); applyI18n(); await aSay(my, at('demoOn')); return; }
    if (!S.demo) { await aSay(my, at('demoOff')); return; }
    if ((await askYesNo(my, t('demoOffConfirm'))) === 'yes') { S.demo = false; persist('demo'); applyI18n(); await aSay(my, at('demoOff')); }
    else await aSay(my, at('demoOn'));
  }

  async function doSetup(my) {
    await aSay(my, at('setupIntro'));
    await askName(my); if (!my.on) return;
    await addContact(my); if (!my.on) return;
    await askDemo(my); if (!my.on) return;
    await aSay(my, at('setupDone'));
  }
  async function doFamily(my) {
    await aSay(my, at('familySummary'));
    if (!my.on) return;
    if (workerBase()) {
      try {
        const r = await fetch(`${workerBase()}/status?code=${encodeURIComponent(S.code)}`);
        const j = await r.json();
        await aSay(my, at('famLinked', { n: j.linked ?? 0 }));
      } catch { await aSay(my, t('errOffline')); }
    } else await aSay(my, at('famNoCfg'));
    if (my.on) await offerOpen(my, 'family');
  }
  async function doSettings(my) {
    await aSay(my, at('settingsSummary', { n: S.name || at('noName'), d: S.demo ? at('onWord') : at('offWord'), c: S.contacts.length }));
    renderAChips(my, ['name', 'contacts', 'demo']);
    const txt = await aHear(my, 9000);
    if (!my.on) return;
    if (!txt) { await offerOpen(my, 'settings'); return; }
    aBubble('me', txt);
    const k = parseCmd(txt, ['stop', 'name', 'contacts', 'demo']);
    if (k === 'name') await askName(my);
    else if (k === 'contacts') await addContact(my);
    else if (k === 'demo') await askDemo(my);
    else if (k !== 'stop') await offerOpen(my, 'settings');
  }
  async function doLog(my) {
    if (!S.log.length) { await aSay(my, at('logNone')); return; }
    const e = S.log[0];
    const when = new Date(e.time).toLocaleString(TAG[S.lang], { dateStyle: 'medium', timeStyle: 'short' });
    await aSay(my, at('logSummary', { c: S.log.length, t: when, i: e.injured ?? (e.many ? t('multiple') : t('unknown')) }));
    if (my.on) await offerOpen(my, 'log');
  }

  async function runAssistant() {
    if (E || A) return;
    stopListenScreen();
    const my = A = { on: true, chipResolve: null };
    $('a-chat').replaceChildren(); $('a-chips').replaceChildren();
    go('assist');
    if (!voiceOK()) { if (!SR) setBanner(t('errSpeech'), 'speech'); aBubble('sys', at('novoice')); }
    await aSay(my, at('hello'));
    let misses = 0;
    while (my.on) {
      renderAChips(my, ['setup', 'emergency', 'contacts', 'family', 'settings', 'log']);
      const txt = await aHear(my, 9000);
      if (!my.on) return;
      if (!txt) {
        if (++misses >= 3) { await aSay(my, at('bye')); stopAssistant(); go('home'); return; }
        await aSay(my, at('didnt') + ' ' + at('menu'));
        continue;
      }
      misses = 0;
      aBubble('me', txt);
      let cmd = parseCmd(txt, MAIN_CMDS);
      if (!cmd && (parseCmd(txt, ['emergency']) || NLU.analyze(txt).trigger)) cmd = 'emergency';
      if (cmd === 'emergency') { await aSay(my, at('emergencyGo')); if (!my.on) return; stopAssistant(); runEmergency('assistant'); return; }
      if (cmd === 'stop') { await aSay(my, at('bye')); stopAssistant(); go('home'); return; }
      if (cmd === 'hindi' || cmd === 'telugu' || cmd === 'english') {
        S.lang = { hindi: 'hi', telugu: 'te', english: 'en' }[cmd]; persist('lang'); applyI18n();
        await aSay(my, at('langDone')); continue;
      }
      if (cmd === 'setup') await doSetup(my);
      else if (cmd === 'contacts') await addContact(my);
      else if (cmd === 'family') await doFamily(my);
      else if (cmd === 'settings') await doSettings(my);
      else if (cmd === 'log') await doLog(my);
      else if (cmd === 'repeat') { await aSay(my, at('menu')); continue; }
      else { await aSay(my, at('didnt') + ' ' + at('menu')); continue; }
      if (my.on) await aSay(my, at('menu'));
    }
  }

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
    mountAssistantUI();
    applyI18n();
    go('home');
    if (S.crash && motionSupported()) crashStart();
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
    flushQueue();
    if (new URLSearchParams(location.search).get('action') === 'emergency') runEmergency('shortcut'); // manifest shortcut
  }
  boot();
})();
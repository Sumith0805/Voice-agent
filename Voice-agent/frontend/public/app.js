/* Voice Rescue - frontend. Thin voice/TTS view over the backend state machine (see docs/ARCHITECTURE.md). */
(() => {
  'use strict';
  const API = window.VR_API || '';
  const $ = (id) => document.getElementById(id);
  const LANG_TAG = { en: 'en-IN', hi: 'hi-IN', te: 'te-IN' };
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

  const TRIGGER_RE = /accident|एक्सीडेंट|एक्सिडेंट|दुर्घटना|हादसा|\bhelp\b|मदद|बचाओ|bachao|madad|emergency|ప్రమాదం|యాక్సిడెంట్|సహాయం|సాయం|కాపాడండి/i;
  const CANCEL_RE = /cancel|stop|ruko|rukiye|band karo|कैंसिल|रुको|रुकिए|रद्द|बंद|క్యాన్సిల్|ఆపండి|ఆపు|వద్దు|\bno\b|nahi|नहीं|नही/i;

  // ---- UI + setup copy (spoken prompts for the incident flow come from the backend) ----
  const UI = {
    en: { start: 'Start setup', setup: 'Setup', cancel: 'CANCEL', safe: "I'M SAFE", call: 'Call 112', log: 'Incident log', back: 'Back', ok: 'OK', none: 'No incidents yet.', listening: 'Listening…', tap: 'Tap the mic to listen', mic_ok: 'Microphone allowed', mic_bad: 'Microphone blocked', geo_ok: 'Location allowed', geo_bad: 'Location blocked', offline: 'No connection to the server. Call 112 now.', nospeech: 'Voice not supported in this browser. Type your answer.', to: 'To' },
    hi: { start: 'सेटअप शुरू करें', setup: 'सेटअप', cancel: 'रद्द करें', safe: 'मैं सुरक्षित हूँ', call: '112 पर कॉल करें', log: 'घटना लॉग', back: 'वापस', ok: 'ठीक है', none: 'अभी कोई घटना नहीं।', listening: 'सुन रहा हूँ…', tap: 'सुनने के लिए माइक दबाएं', mic_ok: 'माइक्रोफोन की अनुमति मिली', mic_bad: 'माइक्रोफोन बंद है', geo_ok: 'लोकेशन की अनुमति मिली', geo_bad: 'लोकेशन बंद है', offline: 'सर्वर से कनेक्शन नहीं। अभी 112 पर कॉल करें।', nospeech: 'इस ब्राउज़र में आवाज़ समर्थित नहीं। जवाब टाइप करें।', to: 'को' },
    te: { start: 'సెటప్ ప్రారంభించండి', setup: 'సెటప్', cancel: 'రద్దు', safe: 'నేను సురక్షితం', call: '112కి కాల్ చేయండి', log: 'ఘటనల లాగ్', back: 'వెనుకకు', ok: 'సరే', none: 'ఇంకా ఘటనలు లేవు.', listening: 'వింటున్నాను…', tap: 'వినడానికి మైక్ నొక్కండి', mic_ok: 'మైక్రోఫోన్ అనుమతి ఉంది', mic_bad: 'మైక్రోఫోన్ బ్లాక్ అయింది', geo_ok: 'లొకేషన్ అనుమతి ఉంది', geo_bad: 'లొకేషన్ బ్లాక్ అయింది', offline: 'సర్వర్‌తో కనెక్షన్ లేదు. వెంటనే 112కి కాల్ చేయండి.', nospeech: 'ఈ బ్రౌజర్‌లో వాయిస్ లేదు. సమాధానం టైప్ చేయండి.', to: 'కి' },
  };
  const SETUP = {
    en: { welcome: 'Welcome. I will ask a few questions. Please answer by voice.', askName: 'Please say your name.', askContactName: 'Say the name of an emergency contact.', askPhone: 'Now say their phone number.', confirmPhone: 'I heard {digits}. Is that correct?', askMore: 'Add another contact?', retry: 'Sorry, I did not catch that.', done: 'All set. In an emergency say Accident ho gaya, or Help.' },
    hi: { welcome: 'स्वागत है। मैं कुछ सवाल पूछूंगा। कृपया बोलकर जवाब दें।', askName: 'कृपया अपना नाम बताएं।', askContactName: 'आपातकालीन संपर्क का नाम बताएं।', askPhone: 'अब उनका फ़ोन नंबर बोलें।', confirmPhone: 'मैंने सुना {digits}। क्या यह सही है?', askMore: 'क्या एक और संपर्क जोड़ें?', retry: 'माफ़ कीजिए, समझ नहीं आया।', done: 'सब तैयार है। आपातकाल में बोलें: Accident ho gaya, या Help।' },
    te: { welcome: 'స్వాగతం. నేను కొన్ని ప్రశ్నలు అడుగుతాను. దయచేసి మాటల ద్వారా సమాధానం ఇవ్వండి.', askName: 'దయచేసి మీ పేరు చెప్పండి.', askContactName: 'అత్యవసర కాంటాక్ట్ పేరు చెప్పండి.', askPhone: 'ఇప్పుడు వారి ఫోన్ నంబర్ చెప్పండి.', confirmPhone: 'నాకు {digits} వినిపించింది. ఇది సరైనదేనా?', askMore: 'మరో కాంటాక్ట్ జోడించాలా?', retry: 'క్షమించండి, అర్థం కాలేదు.', done: 'అంతా సిద్ధం. అత్యవసరంలో Accident ho gaya లేదా Help అనండి.' },
  };

  // ---- state ----
  const ls = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
    del: (k) => { try { localStorage.removeItem(k); } catch { /* ignore */ } },
  };
  let token = ls.get('vr_token');
  let user = null;
  let prompts = null;
  let lang = ls.get('vr_lang') || (/^te/i.test(navigator.language) ? 'te' : /^hi/i.test(navigator.language) ? 'hi' : 'en');
  let fix = null; // last geolocation fix {lat,lng,accuracy,at}
  let geoWatch = null;
  let em = null; // active emergency session
  let setupRunning = false;

  const ui = (k) => (UI[lang] ?? UI.en)[k];
  const str = (k, l = lang) => prompts?.[l]?.strings?.[k] ?? k;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function api(method, path, body) {
    const res = await fetch(API + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error?.message ?? 'Request failed'), { status: res.status });
    return data;
  }
  const nlu = (expect, text) => api('POST', '/api/nlu/parse', { expect, text });

  // ---- screens + labels ----
  function show(name) {
    for (const s of document.querySelectorAll('.screen')) s.classList.toggle('hidden', s.id !== `screen-${name}`);
  }

  function applyLabels() {
    document.documentElement.lang = lang;
    for (const b of document.querySelectorAll('.langs button')) b.setAttribute('aria-pressed', String(b.dataset.lang === lang));
    $('setup-start').textContent = ui('start');
    $('setup-title').textContent = ui('setup');
    $('em-cancel').textContent = ui('cancel');
    $('em-safe').textContent = ui('safe');
    $('fallback-call').textContent = ui('call');
    $('fallback-dismiss').textContent = ui('ok');
    $('open-log').textContent = ui('log');
    $('log-title').textContent = ui('log');
    $('log-back').textContent = ui('back');
    $('manual-input').placeholder = ui('ok');
    $('main-say').textContent = prompts ? str('ready') : 'Say: Accident ho gaya';
    $('demo-note').textContent = prompts ? str('demo_note') : 'Demo: no real emergency call is made';
  }

  async function setLang(l) {
    lang = l;
    ls.set('vr_lang', l);
    applyLabels();
    if (user) api('PUT', '/api/users/me', { language: l }).then((r) => (user = r.user)).catch(() => {});
    if (Listener.want) { Listener.stop(); Listener.start(Listener.handler); }
  }

  // ---- text-to-speech ----
  let speakId = 0;
  let voices = [];
  if ('speechSynthesis' in window) {
    const load = () => (voices = speechSynthesis.getVoices());
    load();
    speechSynthesis.addEventListener?.('voiceschanged', load);
  }
  function speak(text, l = lang) {
    return new Promise((resolve) => {
      if (!('speechSynthesis' in window) || !text) return resolve();
      const id = ++speakId;
      Listener.pause();
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = LANG_TAG[l];
      u.voice = voices.find((v) => v.lang.replace('_', '-').toLowerCase() === u.lang.toLowerCase()) ?? voices.find((v) => v.lang.toLowerCase().startsWith(l)) ?? null;
      u.rate = 0.95;
      let done = false;
      const fin = () => {
        if (done) return;
        done = true;
        if (id === speakId) Listener.resume(); // only the newest utterance resumes the mic
        resolve();
      };
      u.onend = fin;
      u.onerror = fin;
      setTimeout(fin, 2500 + text.length * 130); // safety: some engines never fire onend
      speechSynthesis.speak(u);
    });
  }

  // ---- speech recognition ----
  const Listener = {
    rec: null, want: false, paused: false, handler: null,
    start(h) { this.handler = h; this.want = true; this._run(); setListening(true); },
    stop() { this.want = false; this._kill(); setListening(false); },
    pause() { this.paused = true; this._kill(); },
    resume() { this.paused = false; if (this.want) this._run(); },
    _kill() {
      const r = this.rec;
      this.rec = null;
      if (r) { r.onend = null; try { r.abort(); } catch { /* ignore */ } }
    },
    _run() {
      if (!SR || this.paused || this.rec || !this.want) return;
      const r = new SR();
      r.lang = LANG_TAG[lang];
      r.continuous = true;
      r.interimResults = true;
      r.onresult = (e) => {
        let interim = '', fin = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const t = e.results[i][0].transcript;
          if (e.results[i].isFinal) fin += t; else interim += t;
        }
        const text = (fin || interim).trim();
        if (text) this.handler?.(text, !!fin);
      };
      r.onerror = (e) => {
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { this.want = false; setListening(false); onMicFail(e.error); }
      };
      r.onend = () => { this.rec = null; if (this.want && !this.paused) setTimeout(() => this._run(), 250); };
      try { r.start(); this.rec = r; } catch { /* already started */ }
    },
  };

  function setListening(on) {
    $('mic').classList.toggle('listening', on && !em);
    $('em-listen').classList.toggle('off', !on);
    $('main-state').textContent = on ? ui('listening') : ui('tap');
  }

  /** One-shot recognition (setup questions). Resolves with text or null. */
  function listenOnce(ms = 9000) {
    return new Promise((resolve) => {
      if (!SR) return resolve(null);
      const r = new SR();
      r.lang = LANG_TAG[lang];
      r.interimResults = false;
      let out = null;
      const timer = setTimeout(() => { try { r.stop(); } catch { /* ignore */ } }, ms);
      r.onresult = (e) => { out = e.results[0][0].transcript; };
      r.onerror = (e) => { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') out = null; };
      r.onend = () => { clearTimeout(timer); resolve(out); };
      try { r.start(); } catch { clearTimeout(timer); resolve(null); }
    });
  }

  // ---- permissions + location ----
  async function askMic() {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      s.getTracks().forEach((t) => t.stop());
      return true;
    } catch { return false; }
  }
  const getPos = (opts) => new Promise((res, rej) => (navigator.geolocation ? navigator.geolocation.getCurrentPosition(res, rej, opts) : rej(new Error('unsupported'))));
  const setFix = (p) => { fix = { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy, at: Date.now() }; };
  function watchGeo() {
    if (geoWatch !== null || !navigator.geolocation) return;
    geoWatch = navigator.geolocation.watchPosition(setFix, () => {}, { enableHighAccuracy: true, maximumAge: 15000, timeout: 20000 });
  }
  const fixBody = () => (fix && Date.now() - fix.at < 5 * 60e3 ? { lat: fix.lat, lng: fix.lng, accuracy: fix.accuracy } : undefined);

  // ---- fallback overlay ----
  function showFallback(msg) {
    $('fallback-msg').textContent = msg;
    $('fallback').classList.remove('hidden');
    speak(msg);
  }
  $('fallback-dismiss').addEventListener('click', () => $('fallback').classList.add('hidden'));

  function onMicFail() {
    if (em) api('POST', `/api/incidents/${em.id}/client-error`, { kind: 'mic' }).catch(() => {});
    showFallback(str('mic_error'));
  }

  // ---- SETUP (voice-guided) ----
  const manualForm = $('setup-manual');
  function manual() {
    return new Promise((resolve) => {
      manualForm.classList.remove('hidden');
      $('manual-input').value = '';
      $('manual-input').focus();
      manualForm.onsubmit = (e) => {
        e.preventDefault();
        const v = $('manual-input').value.trim();
        if (!v) return;
        manualForm.classList.add('hidden');
        manualForm.onsubmit = null;
        resolve(v);
      };
    });
  }

  /** Ask a question by voice, parse the reply, retry; typed fallback if speech keeps failing. */
  async function askField(prompt, parse, tries = 3) {
    const S = SETUP[lang];
    for (let i = 0; i < tries; i++) {
      $('setup-say').textContent = prompt;
      await speak(prompt);
      let text = SR ? await listenOnce() : null;
      if (!text && (!SR || i >= 1)) { $('setup-say').textContent = SR ? prompt : ui('nospeech'); text = await manual(); }
      $('setup-heard').textContent = text ?? '';
      if (text) {
        const v = await parse(text);
        if (v !== undefined) return v;
      }
      await speak(S.retry);
    }
    return undefined;
  }

  async function runSetup() {
    if (setupRunning) return;
    setupRunning = true;
    $('setup-start').classList.add('hidden');
    const S = () => SETUP[lang];
    try {
      // 1) permissions (needs a user gesture: the Start tap)
      const [mic, geo] = await Promise.all([SR ? askMic() : false, getPos({ timeout: 12000, enableHighAccuracy: true }).then((p) => (setFix(p), true)).catch(() => false)]);
      const perms = $('setup-perms');
      perms.replaceChildren();
      for (const [ok, a, b] of [[mic, 'mic_ok', 'mic_bad'], [geo, 'geo_ok', 'geo_bad']]) {
        const li = document.createElement('li');
        li.className = ok ? 'ok' : 'bad';
        li.textContent = ui(ok ? a : b);
        perms.append(li);
      }
      await speak(S().welcome);

      // 2) name
      const name = await askField(S().askName, async (t) => (await nlu('name', t)).name ?? undefined);
      // 3) contacts (1-3)
      const contacts = [];
      const list = $('setup-contacts');
      while (contacts.length < 3) {
        const cname = await askField(S().askContactName, async (t) => (await nlu('name', t)).name ?? undefined);
        const phone = await askField(S().askPhone, async (t) => {
          const p = (await nlu('phone', t)).phone;
          if (!p) return undefined;
          const digits = p.slice(3).split('').join(' ');
          const yes = await askField(S().confirmPhone.replace('{digits}', digits), async (a) => (await nlu('yesno', a)).answer ?? undefined, 2);
          return yes ? p : undefined;
        });
        if (cname && phone) {
          contacts.push({ name: cname, phone });
          const li = document.createElement('li');
          li.textContent = `${cname} · ${phone}`;
          list.append(li);
        }
        if (contacts.length >= 3) break;
        if (contacts.length === 0) continue; // at least one required
        const more = await askField(S().askMore, async (a) => (await nlu('yesno', a)).answer ?? undefined, 2);
        if (!more) break;
      }
      // 4) save
      const res = await api('POST', '/api/users', { name: name ?? 'User', language: lang, contacts });
      token = res.token;
      user = res.user;
      ls.set('vr_token', token);
      await speak(S().done);
      showMain();
    } catch (e) {
      $('setup-say').textContent = ui('offline');
      $('setup-start').classList.remove('hidden');
    } finally {
      setupRunning = false;
    }
  }

  // ---- MAIN ----
  function showMain() {
    show('main');
    $('transcript').textContent = '';
    applyLabels();
    watchGeo();
    if (SR) Listener.start(onMainHeard);
    else { setListening(false); $('main-state').textContent = ui('nospeech'); }
  }

  function onMainHeard(text) {
    $('transcript').textContent = text;
    if (TRIGGER_RE.test(text)) trigger('voice', text);
  }

  const mic = $('mic');
  let pressTimer = null;
  let longFired = false;
  mic.addEventListener('pointerdown', () => {
    longFired = false;
    mic.classList.add('pressing');
    pressTimer = setTimeout(() => { longFired = true; mic.classList.remove('pressing'); trigger('long_press'); }, 700);
  });
  const endPress = () => { clearTimeout(pressTimer); mic.classList.remove('pressing'); };
  mic.addEventListener('pointerup', endPress);
  mic.addEventListener('pointerleave', endPress);
  mic.addEventListener('pointercancel', endPress);
  mic.addEventListener('contextmenu', (e) => e.preventDefault());
  mic.addEventListener('click', (e) => {
    if (longFired) return;
    if (e.detail === 0) return trigger('button'); // keyboard activation
    if (!Listener.want) { if (SR) { Listener.start(onMainHeard); askMic(); } else showFallback(str('mic_error')); }
  });

  // ---- EMERGENCY ----
  async function trigger(kind, text) {
    if (em) return;
    Listener.stop();
    show('emergency');
    renderBlank();
    try {
      const r = await api('POST', '/api/incidents', { trigger: kind, transcript: text, language: lang, location: fixBody() });
      beginEmergency(r.incident);
    } catch {
      showFallback(ui('offline'));
      show('main');
      if (SR) Listener.start(onMainHeard);
    }
  }

  function renderBlank() {
    $('em-prompt').textContent = '…';
    for (const id of ['em-countdown', 'em-cancel', 'em-steps', 'em-sms', 'em-guidance', 'em-safe']) $(id).classList.add('hidden');
    $('em-summary').textContent = '';
    $('em-transcript').textContent = '';
  }

  function beginEmergency(inc) {
    em = { id: inc.id, inc, spokenKey: null, skew: 0, ending: false, es: null, tick: null, guide: null, lastSent: '', fallbackShown: new Set() };
    $('mic').classList.remove('listening');
    // live updates (SSE)
    em.es = new EventSource(`${API}/api/incidents/${inc.id}/events?token=${encodeURIComponent(token)}`);
    em.es.addEventListener('incident', (e) => update(JSON.parse(e.data)));
    em.tick = setInterval(renderCountdown, 100);
    // fresh location in the background (also covers "no fix yet")
    getPos({ enableHighAccuracy: true, timeout: 8000, maximumAge: 10000 })
      .then((p) => { setFix(p); return api('POST', `/api/incidents/${inc.id}/location`, { lat: fix.lat, lng: fix.lng, accuracy: fix.accuracy }); })
      .catch((err) => { if (!fix) api('POST', `/api/incidents/${inc.id}/location`, { error: err?.code === 1 ? 'denied' : 'unavailable' }).catch(() => {}); });
    if (SR) Listener.start(onEmergencyHeard);
    else onMicFail('unsupported');
    update(inc);
  }

  function onEmergencyHeard(text, final) {
    if (!em) return;
    $('em-transcript').textContent = text;
    const state = em.inc.state;
    const quick = state === 'COUNTDOWN' && CANCEL_RE.test(text); // act on interim "cancel" immediately
    if (!final && !quick) return;
    if (text === em.lastSent) return;
    em.lastSent = text;
    api('POST', `/api/incidents/${em.id}/answer`, { text }).then((r) => update(r.incident)).catch(() => {});
  }

  const STEP_ICON = { done: '✓', failed: '✕', skipped: '–', pending: '…' };

  function update(inc) {
    if (!em || inc.id !== em.id) return;
    em.inc = inc;
    em.skew = inc.serverNow - Date.now();
    const s = inc.state;
    const cancellable = s === 'ASK_WHAT' || s === 'ASK_INJURED' || s === 'COUNTDOWN';
    const dispatched = s === 'DISPATCHING' || s === 'ACTIVE';

    $('em-summary').textContent = inc.summary.vehicle || inc.summary.injured !== null ? inc.summary.text : '';
    $('em-prompt').textContent = inc.prompt && !dispatched ? inc.prompt.text : '';
    $('em-countdown').classList.toggle('hidden', s !== 'COUNTDOWN');
    $('em-cancel').classList.toggle('hidden', !cancellable);
    $('em-safe').classList.toggle('hidden', !dispatched);
    $('em-steps').classList.toggle('hidden', !dispatched);
    renderCountdown();

    if (dispatched) {
      $('em-steps').replaceChildren(...inc.dispatch.steps.map((st) => {
        const li = document.createElement('li');
        li.className = st.status;
        const tick = document.createElement('span');
        tick.className = 'tick';
        tick.textContent = STEP_ICON[st.status] ?? '…';
        const label = document.createElement('span');
        label.textContent = st.label;
        li.append(tick, label);
        return li;
      }));
      const msgs = inc.messages.filter((m) => m.kind === 'alert');
      $('em-sms').classList.toggle('hidden', !msgs.length);
      $('em-sms').replaceChildren(...msgs.map((m) => {
        const d = document.createElement('div');
        d.className = 'msg';
        const b = document.createElement('b');
        b.textContent = `SMS ${ui('to')} ${m.contactName} (${m.to})`;
        d.append(b, document.createTextNode(m.body));
        return d;
      }));
    }
    const guide = $('em-guidance');
    guide.classList.toggle('hidden', s !== 'ACTIVE');
    if (s === 'ACTIVE') guide.textContent = inc.guidance.join(' ');

    if (inc.fallback && !em.fallbackShown.has(inc.fallback.reason)) {
      em.fallbackShown.add(inc.fallback.reason);
      showFallback(inc.fallback.message);
    }
    speakFor(inc);
  }

  function speakFor(inc) {
    const s = inc.state;
    if ((s === 'CANCELLED' || s === 'RESOLVED') && !em.ending) {
      em.ending = true;
      speak(inc.prompt?.text, inc.language).then(() => sleep(s === 'RESOLVED' ? 1500 : 600)).then(endEmergency);
      return;
    }
    if (s === 'ACTIVE' && !em.guide) {
      const say = () => em && speak(inc.guidance.join(' '), inc.language);
      say();
      em.guide = setInterval(say, 30000); // repeat calm guidance while help is on the way
      em.spokenKey = 'guidance';
      return;
    }
    if (inc.prompt && s !== 'ACTIVE' && s !== 'DISPATCHING' && inc.prompt.key !== em.spokenKey) {
      em.spokenKey = inc.prompt.key;
      speak(inc.prompt.text, inc.language);
    }
  }

  function renderCountdown() {
    if (!em || em.inc.state !== 'COUNTDOWN') return;
    const left = em.inc.countdownEndsAt - (Date.now() + em.skew);
    $('em-count').textContent = String(Math.max(0, Math.ceil(left / 1000)));
  }

  function endEmergency() {
    if (!em) return;
    em.es?.close();
    clearInterval(em.tick);
    clearInterval(em.guide);
    em = null;
    Listener.stop();
    speechSynthesis?.cancel?.();
    $('fallback').classList.add('hidden');
    showMain();
  }

  $('em-cancel').addEventListener('click', () => em && api('POST', `/api/incidents/${em.id}/cancel`).then((r) => update(r.incident)).catch(() => {}));
  $('em-safe').addEventListener('click', () => em && api('POST', `/api/incidents/${em.id}/safe`).then((r) => update(r.incident)).catch(() => {}));

  // ---- LOG ----
  $('open-log').addEventListener('click', async () => {
    Listener.stop();
    show('log');
    const ul = $('log-list');
    ul.replaceChildren();
    try {
      const { incidents } = await api('GET', '/api/incidents');
      if (!incidents.length) { const li = document.createElement('li'); li.textContent = ui('none'); ul.append(li); }
      for (const i of incidents) {
        const li = document.createElement('li');
        const b = document.createElement('b');
        b.textContent = new Date(i.time).toLocaleString();
        li.append(b, document.createTextNode(`${i.summary} · ${i.state}`));
        if (i.location) {
          li.append(document.createElement('br'));
          const a = document.createElement('a');
          a.href = i.location.mapLink; a.target = '_blank'; a.rel = 'noopener';
          a.textContent = `${i.location.lat}, ${i.location.lng}`;
          li.append(a);
        }
        ul.append(li);
      }
    } catch { const li = document.createElement('li'); li.textContent = ui('offline'); ul.append(li); }
  });
  $('log-back').addEventListener('click', showMain);

  // ---- wiring + boot ----
  for (const b of document.querySelectorAll('.langs button')) b.addEventListener('click', () => setLang(b.dataset.lang));
  $('setup-start').addEventListener('click', runSetup);

  async function boot() {
    applyLabels();
    try { prompts = await api('GET', '/api/prompts'); } catch { showFallback(UI[lang].offline); show('setup'); return; }
    if (token) {
      try { user = (await api('GET', '/api/users/me')).user; lang = user.language; ls.set('vr_lang', lang); }
      catch (e) { if (e.status === 401) { token = null; ls.del('vr_token'); } }
    }
    applyLabels();
    if (!user) return show('setup');
    const active = await api('GET', '/api/incidents/active').catch(() => ({ incident: null }));
    if (active.incident) { show('emergency'); beginEmergency(active.incident); }
    else showMain();
  }
  boot();
})();

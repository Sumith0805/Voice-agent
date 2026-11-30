/* Voice Rescue - rule-based intent detection for noisy, code-mixed speech
 * (Hindi / Telugu / English, Latin or native script). No AI API, works offline.
 * Pure functions; attaches to window.VR_NLU (and globalThis for Node tests). */
(function (root) {
  'use strict';

  const toAscii = (s) =>
    s.replace(/[०-९]/g, (c) => String(c.charCodeAt(0) - 0x966)) // Devanagari digits
     .replace(/[౦-౯]/g, (c) => String(c.charCodeAt(0) - 0xc66)); // Telugu digits

  function normalize(text) {
    return toAscii(String(text || '').normalize('NFC').toLowerCase())
      .replace(/[^\p{L}\p{N}\p{M}\s+]/gu, ' ').replace(/\s+/g, ' ').trim();
  }

  const isLatin = (s) => /^[a-z0-9 +]+$/.test(s);
  // Latin keywords: exact token (+plural s). Indic keywords: prefix match (handles suffixes).
  const tokMatch = (tok, kw) => (isLatin(kw) ? tok === kw || tok === kw + 's' : kw.length >= 3 ? tok.startsWith(kw) : tok === kw);

  /** Index of the first token matching any keyword, or -1. Multi-word keywords match as phrases. */
  function findAny(norm, tokens, list) {
    let best = -1;
    for (const kw of list) {
      let idx = -1;
      if (kw.includes(' ')) {
        const p = norm.indexOf(kw);
        if (p >= 0) idx = norm.slice(0, p).split(' ').filter(Boolean).length;
      } else idx = tokens.findIndex((t) => tokMatch(t, kw));
      if (idx >= 0 && (best < 0 || idx < best)) best = idx;
    }
    return best;
  }

  const TRIGGER = [
    'accident', 'ho gaya', 'hogaya', 'help', 'bachao', 'bachaao', 'madad', 'emergency', 'sos',
    'एक्सीडेंट', 'एक्सिडेंट', 'दुर्घटना', 'हादसा', 'मदद', 'बचाओ', 'सहायता', 'हो गया',
    'ప్రమాదం', 'యాక్సిడెంట్', 'సహాయం', 'సాయం', 'కాపాడండి',
  ];
  const CANCEL = [
    'cancel', 'stop', 'ruko', 'rukiye', 'ruk', 'band karo', 'aapandi', 'vaddu', 'raddu',
    'कैंसल', 'कैंसिल', 'कैन्सल', 'रुको', 'रुकिए', 'रद्द', 'बंद करो',
    'రద్దు', 'క్యాన్సెల్', 'క్యాన్సిల్', 'ఆపండి', 'ఆపు', 'వద్దు',
  ];
  const OK = [
    'ok', 'okay', 'fine', 'safe', 'theek', 'thik', 'all good', 'main theek hoon',
    'सुरक्षित', 'ठीक', 'బాగున్నాను', 'బాగానే', 'సురక్షితం', 'సురక్షితంగా',
  ];

  const VEHICLES = {
    bike: ['bike', 'motorcycle', 'motorbike', 'scooter', 'scooty', 'activa', 'bullet', 'moped', 'two wheeler', 'बाइक', 'बाईक', 'मोटरसाइकिल', 'स्कूटर', 'स्कूटी', 'బైక్', 'బైకు', 'స్కూటర్'],
    auto: ['auto', 'rickshaw', 'riksha', 'tuktuk', 'tuk tuk', 'ऑटो', 'रिक्शा', 'ఆటో', 'రిక్షా'],
    truck: ['truck', 'lorry', 'tanker', 'trailer', 'container', 'ट्रक', 'लॉरी', 'टैंकर', 'ట్రక్', 'లారీ', 'ట్యాంకర్'],
    bus: ['bus', 'बस', 'బస్సు', 'బస్'],
    car: ['car', 'jeep', 'suv', 'taxi', 'cab', 'van', 'gaadi', 'gadi', 'four wheeler', 'कार', 'गाड़ी', 'गाडी', 'जीप', 'टैक्सी', 'కారు', 'కార్', 'జీప్', 'గాడి'],
  };
  const FLAGS = {
    bleeding: ['bleeding', 'blood', 'khoon', 'खून', 'रक्त', 'రక్తం', 'రక్త'],
    unconscious: ['unconscious', 'behosh', 'बेहोश', 'స్పృహ'],
    fire: ['fire', 'aag', 'आग', 'మంటలు', 'మంట'],
  };
  const NUM_WORDS = {
    0: ['zero', 'shunya', 'sifar', 'शून्य', 'సున్నా'],
    1: ['one', 'ek', 'okati', 'okkaru', 'एक', 'ఒకటి', 'ఒకరు'],
    2: ['two', 'do', 'rendu', 'iddaru', 'दो', 'రెండు', 'ఇద్దరు'],
    3: ['three', 'teen', 'moodu', 'mugguru', 'तीन', 'మూడు', 'ముగ్గురు'],
    4: ['four', 'char', 'chaar', 'nalugu', 'चार', 'నాలుగు'],
    5: ['five', 'paanch', 'panch', 'aidu', 'पांच', 'पाँच', 'ఐదు'],
    6: ['six', 'chhe', 'chheh', 'chhah', 'aaru', 'छह', 'छः', 'ఆరు'],
    7: ['seven', 'saat', 'edu', 'सात', 'ఏడు'],
    8: ['eight', 'aath', 'enimidi', 'आठ', 'ఎనిమిది'],
    9: ['nine', 'nau', 'tommidi', 'नौ', 'తొమ్మిది'],
    10: ['ten', 'das', 'padi', 'दस', 'పది'],
  };
  const WORD_NUM = new Map();
  for (const [n, ws] of Object.entries(NUM_WORDS)) for (const w of ws) WORD_NUM.set(w, Number(n));
  function numOf(tok) {
    if (WORD_NUM.has(tok)) return WORD_NUM.get(tok);
    for (const [w, n] of WORD_NUM) if (!isLatin(w) && w.length >= 3 && tok.startsWith(w)) return n;
    return undefined;
  }
  const NONE = ['no one', 'nobody', 'none', 'koi nahi', 'koi nahin', 'कोई नहीं', 'कोई नही', 'ఎవరూ లేరు', 'ఎవరు లేరు'];
  const SELF = ['only me', 'just me', 'myself', 'main akela', 'sirf main', 'मैं अकेला', 'सिर्फ मैं'];
  const MANY = ['many', 'several', 'multiple', 'bahut', 'kai', 'kaafi', 'बहुत', 'कई', 'काफी', 'చాలా'];

  function parseCount(text) {
    const norm = normalize(text), tokens = norm.split(' ').filter(Boolean);
    if (findAny(norm, tokens, NONE) >= 0) return { count: 0, many: false }; // before number words: "no one" != "one"
    if (findAny(norm, tokens, SELF) >= 0) return { count: 1, many: false };
    const d = norm.match(/(?<![\d+])\d{1,2}(?!\d)/);
    if (d) return { count: Math.min(Number(d[0]), 99), many: false };
    for (const t of tokens) { const n = numOf(t); if (n !== undefined) return { count: n, many: false }; }
    if (findAny(norm, tokens, MANY) >= 0) return { count: null, many: true };
    return { count: null, many: false };
  }

  function parseVehicle(text) {
    const norm = normalize(text), tokens = norm.split(' ').filter(Boolean);
    const hits = Object.entries(VEHICLES).map(([k, kws]) => [k, findAny(norm, tokens, kws)])
      .filter(([, i]) => i >= 0).sort((a, b) => a[1] - b[1]).map(([k]) => k);
    return hits[0] || null; // first mentioned wins
  }

  function parseFlags(text) {
    const norm = normalize(text), tokens = norm.split(' ').filter(Boolean);
    return Object.entries(FLAGS).filter(([, kws]) => findAny(norm, tokens, kws) >= 0).map(([f]) => f);
  }

  function analyze(text) {
    const norm = normalize(text), tokens = norm.split(' ').filter(Boolean);
    const c = parseCount(text);
    return {
      trigger: findAny(norm, tokens, TRIGGER) >= 0,
      cancel: findAny(norm, tokens, CANCEL) >= 0,
      ok: findAny(norm, tokens, OK) >= 0,
      vehicle: parseVehicle(text),
      injured: c.count,
      many: c.many,
      flags: parseFlags(text),
    };
  }

  root.VR_NLU = { normalize, analyze, parseCount, parseVehicle, parseFlags };
})(typeof window !== 'undefined' ? window : globalThis);

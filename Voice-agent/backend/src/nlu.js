/**
 * Lightweight rule-based NLU for noisy, code-mixed speech-recognition output
 * (Hindi / Telugu / English, Latin or native script). Deterministic, offline,
 * and fast - appropriate for an emergency path where an LLM round-trip is a risk.
 */

const toAsciiDigits = (s) =>
  s
    .replace(/[०-९]/g, (c) => String(c.charCodeAt(0) - 0x966)) // Devanagari
    .replace(/[౦-౯]/g, (c) => String(c.charCodeAt(0) - 0xc66)); // Telugu

export function normalize(text = '') {
  return toAsciiDigits(String(text).normalize('NFC').toLowerCase())
    .replace(/[^\p{L}\p{N}\p{M}\s+]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const isLatin = (s) => /^[a-z0-9 +]+$/.test(s);

/** Does token/text match keyword? Latin: exact (+plural s). Indic: prefix (handles suffixes). */
function tokenMatches(token, kw) {
  if (isLatin(kw)) return token === kw || token === `${kw}s`;
  return kw.length >= 3 ? token.startsWith(kw) : token === kw;
}

/** Index of first token matching any keyword, or -1. Multi-word keywords match on the phrase. */
function findAny(norm, tokens, list) {
  let best = -1;
  for (const kw of list) {
    let idx = -1;
    if (kw.includes(' ')) {
      const p = norm.indexOf(kw);
      if (p >= 0) idx = norm.slice(0, p).split(' ').filter(Boolean).length;
    } else {
      idx = tokens.findIndex((t) => tokenMatches(t, kw));
    }
    if (idx >= 0 && (best < 0 || idx < best)) best = idx;
  }
  return best;
}

// ---------- keyword tables ----------
const TRIGGER = [
  'accident', 'accidents', 'help', 'emergency', 'bachao', 'bachaao', 'madad', 'sos',
  'एक्सीडेंट', 'एक्सिडेंट', 'दुर्घटना', 'हादसा', 'मदद', 'बचाओ', 'सहायता',
  'ప్రమాదం', 'యాక్సిడెంట్', 'సహాయం', 'సాయం', 'కాపాడండి',
];
const CANCEL_STRONG = [
  'cancel', 'stop', 'ruko', 'rukiye', 'ruk', 'band karo', 'mistake', 'galti', 'false alarm', 'aapandi', 'vaddu',
  'कैंसिल', 'रुको', 'रुकिए', 'रद्द', 'बंद करो', 'गलती',
  'క్యాన్సిల్', 'ఆపండి', 'ఆపు', 'వద్దు',
];
const CANCEL_WEAK = ['no', 'nahi', 'nahin', 'mat', 'नहीं', 'नही', 'मत', 'వద్దు', 'కాదు'];
const SAFE = ['safe', 'theek', 'thik', 'fine', 'ok', 'okay', 'सुरक्षित', 'ठीक', 'సురక్షితం', 'సురక్షితంగా', 'బాగున్నాను'];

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
  trapped: ['trapped', 'stuck', 'fasa', 'फंस', 'ఇరుక్కు'],
};

const NUM_WORDS = {
  0: ['zero', 'shunya', 'sifar', 'शून्य', 'सिफर', 'సున్నా'],
  1: ['one', 'ek', 'okati', 'okkaru', 'एक', 'ఒకటి', 'ఒకరు'],
  2: ['two', 'do', 'rendu', 'iddaru', 'दो', 'రెండు', 'ఇద్దరు'],
  3: ['three', 'teen', 'moodu', 'mugguru', 'तीन', 'మూడు', 'ముగ్గురు'],
  4: ['four', 'char', 'chaar', 'nalugu', 'चार', 'నాలుగు'],
  5: ['five', 'paanch', 'panch', 'aidu', 'पांच', 'पाँच', 'ఐదు'],
  6: ['six', 'chhe', 'chheh', 'che', 'chhah', 'aaru', 'छह', 'छः', 'ఆరు'],
  7: ['seven', 'saat', 'edu', 'सात', 'ఏడు'],
  8: ['eight', 'aath', 'enimidi', 'आठ', 'ఎనిమిది'],
  9: ['nine', 'nau', 'tommidi', 'नौ', 'తొమ్మిది'],
  10: ['ten', 'das', 'padi', 'दस', 'పది'],
};
const WORD_TO_NUM = new Map();
for (const [n, words] of Object.entries(NUM_WORDS)) for (const w of words) WORD_TO_NUM.set(w, Number(n));
const numOfToken = (tok) => {
  if (WORD_TO_NUM.has(tok)) return WORD_TO_NUM.get(tok);
  for (const [w, n] of WORD_TO_NUM) if (!isLatin(w) && w.length >= 3 && tok.startsWith(w)) return n;
  return undefined;
};

const NONE = ['no one', 'nobody', 'none', 'koi nahi', 'koi nahin', 'कोई नहीं', 'कोई नही', 'ఎవరూ లేరు', 'ఎవరు లేరు', 'nobody'];
const SELF = ['only me', 'just me', 'myself', 'main akela', 'sirf main', 'मैं अकेला', 'सिर्फ मैं'];
const MANY = ['many', 'several', 'multiple', 'bahut', 'kai', 'kaafi', 'बहुत', 'कई', 'काफी', 'చాలా'];
const MULTIPLIER = { double: 2, dabal: 2, डबल: 2, triple: 3, ट्रिपल: 3 };

// ---------- extractors ----------
export function parseCount(text) {
  const norm = normalize(text);
  const tokens = norm.split(' ').filter(Boolean);
  // Phrases first: "no one" must not be read as "one".
  if (findAny(norm, tokens, NONE) >= 0) return { count: 0, many: false };
  if (findAny(norm, tokens, SELF) >= 0) return { count: 1, many: false };
  const digit = norm.match(/(?<![\d+])\d{1,2}(?!\d)/);
  if (digit) return { count: Math.min(Number(digit[0]), 99), many: false };
  for (const t of tokens) {
    const n = numOfToken(t);
    if (n !== undefined) return { count: n, many: false };
  }
  if (findAny(norm, tokens, MANY) >= 0) return { count: null, many: true };
  return { count: null, many: false };
}

export function parseVehicle(text) {
  const norm = normalize(text);
  const tokens = norm.split(' ').filter(Boolean);
  const hits = Object.entries(VEHICLES)
    .map(([type, kws]) => [type, findAny(norm, tokens, kws)])
    .filter(([, i]) => i >= 0)
    .sort((a, b) => a[1] - b[1])
    .map(([type]) => type);
  return { vehicle: hits[0] ?? null, vehicles: hits };
}

export function parseFlags(text) {
  const norm = normalize(text);
  const tokens = norm.split(' ').filter(Boolean);
  return Object.entries(FLAGS)
    .filter(([, kws]) => findAny(norm, tokens, kws) >= 0)
    .map(([f]) => f);
}

/** Normalise an Indian mobile number to +91XXXXXXXXXX, or null. Accepts raw strings. */
export function normalizePhone(raw) {
  let d = toAsciiDigits(String(raw ?? '')).replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? `+91${d}` : null;
}

/** Extract a phone number from speech: "98765 43210", "nine eight seven...", "double nine". */
export function parsePhone(text) {
  const tokens = normalize(text).split(' ').filter(Boolean);
  let digits = '';
  let mult = 1;
  for (const tok of tokens) {
    if (MULTIPLIER[tok]) { mult = MULTIPLIER[tok]; continue; }
    if (/^\+?\d+$/.test(tok)) { digits += tok.replace('+', ''); mult = 1; continue; }
    const n = numOfToken(tok);
    if (n !== undefined && n <= 9) { digits += String(n).repeat(mult); mult = 1; }
  }
  return normalizePhone(digits);
}

export function parseName(text) {
  let s = String(text ?? '').normalize('NFC').trim();
  s = s
    .replace(/^(my name is|my name's|i am|i'm|this is|name is|mera naam|mera nam|mera name|naa peru|na peru|నా పేరు|मेरा नाम)\s+/i, '')
    .replace(/\s+(hai|hoon|hun|ante|అండి|है|हूं|हूँ)$/i, '')
    .replace(/[^\p{L}\p{M}\s.'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = s.split(' ').filter(Boolean).slice(0, 4);
  if (!words.length) return null;
  const name = words.map((w) => (isLatin(w.toLowerCase()) ? w[0].toUpperCase() + w.slice(1) : w)).join(' ');
  return name.length <= 60 ? name : null;
}

export function parseYesNo(text) {
  const norm = normalize(text);
  const tokens = norm.split(' ').filter(Boolean);
  const yes = findAny(norm, tokens, ['yes', 'yeah', 'yep', 'haan', 'han', 'ha', 'haa', 'ok', 'okay', 'sahi', 'correct', 'avunu', 'avnu', 'हां', 'हाँ', 'हा', 'सही', 'అవును', 'సరే']);
  const no = findAny(norm, tokens, ['no', 'nope', 'nahi', 'nahin', 'kaadu', 'नहीं', 'नही', 'కాదు', 'లేదు', 'cancel']);
  if (yes < 0 && no < 0) return null;
  if (yes >= 0 && (no < 0 || yes < no)) return true;
  return false;
}

export function parseLanguage(text) {
  const norm = normalize(text);
  const tokens = norm.split(' ').filter(Boolean);
  if (findAny(norm, tokens, ['hindi', 'hinglish', 'हिंदी', 'हिन्दी', 'హిందీ']) >= 0) return 'hi';
  if (findAny(norm, tokens, ['telugu', 'తెలుగు', 'तेलुगु']) >= 0) return 'te';
  if (findAny(norm, tokens, ['english', 'angrezi', 'अंग्रेजी', 'अंग्रेज़ी', 'इंग्लिश', 'ఇంగ్లీష్']) >= 0) return 'en';
  return null;
}

export function detectScript(text) {
  if (/[ఀ-౿]/.test(text)) return 'te';
  if (/[ऀ-ॿ]/.test(text)) return 'hi';
  return null;
}

/** Full analysis of one utterance. */
export function analyze(text) {
  const norm = normalize(text);
  const tokens = norm.split(' ').filter(Boolean);
  const { vehicle, vehicles } = parseVehicle(text);
  const { count, many } = parseCount(text);
  return {
    text: String(text ?? ''),
    normalized: norm,
    script: detectScript(String(text ?? '')),
    trigger: findAny(norm, tokens, TRIGGER) >= 0,
    cancel: {
      strong: findAny(norm, tokens, CANCEL_STRONG) >= 0,
      weak: findAny(norm, tokens, CANCEL_WEAK) >= 0,
    },
    safe: findAny(norm, tokens, SAFE) >= 0,
    vehicle,
    vehicles,
    injured: { count, many },
    flags: parseFlags(text),
  };
}

/** Intent-targeted parse used by POST /api/nlu/parse (setup flow etc.). */
export function parseFor(expect, text) {
  switch (expect) {
    case 'trigger': return { match: analyze(text).trigger };
    case 'cancel': { const a = analyze(text); return { match: a.cancel.strong || a.cancel.weak }; }
    case 'vehicle': return parseVehicle(text);
    case 'count': return parseCount(text);
    case 'phone': return { phone: parsePhone(text) };
    case 'name': return { name: parseName(text) };
    case 'yesno': return { answer: parseYesNo(text) };
    case 'language': return { language: parseLanguage(text) };
    default: return analyze(text);
  }
}

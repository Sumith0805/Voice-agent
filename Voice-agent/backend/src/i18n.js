/**
 * Single source of truth for every spoken / displayed string, so the frontend
 * never hard-codes copy. Templates use {placeholders}.
 */
export const LANGUAGES = ['hi', 'te', 'en'];
export const TTS_LANG = { en: 'en-IN', hi: 'hi-IN', te: 'te-IN' };

const STRINGS = {
  en: {
    ready: "Say: Accident ho gaya",
    q_what: 'What happened?',
    q_injured: 'How many people are injured?',
    countdown: "Calling 112 in {n}... Say 'cancel' to stop.",
    cancelled: 'Cancelled. Back to the main screen.',
    step_call112: 'Connecting to 112 (simulated)',
    step_location: 'Live location shared',
    step_location_failed: 'Location unavailable',
    step_sms: 'Family contacts alerted by SMS',
    step_sms_none: 'No family contacts saved',
    sms_alert: 'Accident reported. Location: {link}. Injured: {injured}.',
    sms_alert_nolocation: 'Accident reported. Location: unavailable. Injured: {injured}.',
    sms_location_update: 'Location update: {link}',
    sms_safe: '{name} has marked themselves safe. The emergency is over.',
    guidance_1: 'Stay calm.',
    guidance_2: "Don't move the injured person.",
    guidance_3: 'Press a clean cloth on any bleeding.',
    guidance_4: 'Help is coming.',
    safe_done: 'Glad you are safe. Your contacts have been told.',
    mic_error: 'Microphone is not working. Please call 112.',
    location_error: 'Could not get your location. Please call 112.',
    unknown: 'unknown',
    multiple: 'multiple',
    demo_note: 'Demo: no real emergency call is made',
  },
  hi: {
    ready: 'बोलें: Accident ho gaya',
    q_what: 'क्या हुआ?',
    q_injured: 'कितने लोग घायल हैं?',
    countdown: "{n} सेकंड में 112 पर कॉल हो रही है... रोकने के लिए 'कैंसिल' बोलें।",
    cancelled: 'रद्द किया गया। मुख्य स्क्रीन पर वापस।',
    step_call112: '112 से जुड़ रहे हैं (डेमो)',
    step_location: 'लाइव लोकेशन भेजी गई',
    step_location_failed: 'लोकेशन उपलब्ध नहीं',
    step_sms: 'परिवार को SMS से सूचित किया गया',
    step_sms_none: 'कोई पारिवारिक संपर्क सेव नहीं है',
    sms_alert: 'दुर्घटना की सूचना। लोकेशन: {link}। घायल: {injured}।',
    sms_alert_nolocation: 'दुर्घटना की सूचना। लोकेशन: उपलब्ध नहीं। घायल: {injured}।',
    sms_location_update: 'लोकेशन अपडेट: {link}',
    sms_safe: '{name} सुरक्षित हैं। आपातकाल समाप्त।',
    guidance_1: 'शांत रहें।',
    guidance_2: 'घायल व्यक्ति को हिलाएं नहीं।',
    guidance_3: 'खून बह रहा हो तो साफ कपड़ा दबाकर रखें।',
    guidance_4: 'मदद आ रही है।',
    safe_done: 'अच्छा है कि आप सुरक्षित हैं। आपके संपर्कों को बता दिया गया है।',
    mic_error: 'माइक्रोफोन काम नहीं कर रहा। कृपया 112 पर कॉल करें।',
    location_error: 'आपकी लोकेशन नहीं मिली। कृपया 112 पर कॉल करें।',
    unknown: 'पता नहीं',
    multiple: 'कई',
    demo_note: 'डेमो: कोई असली आपातकालीन कॉल नहीं की जाती',
  },
  te: {
    ready: 'చెప్పండి: Accident ho gaya',
    q_what: 'ఏమైంది?',
    q_injured: 'ఎంత మంది గాయపడ్డారు?',
    countdown: "{n} సెకన్లలో 112కి కాల్ చేస్తున్నాం... ఆపడానికి 'క్యాన్సిల్' అనండి.",
    cancelled: 'రద్దు చేయబడింది. ప్రధాన స్క్రీన్‌కు తిరిగి వెళ్తున్నాం.',
    step_call112: '112కి కనెక్ట్ అవుతోంది (డెమో)',
    step_location: 'లైవ్ లొకేషన్ షేర్ చేయబడింది',
    step_location_failed: 'లొకేషన్ అందుబాటులో లేదు',
    step_sms: 'కుటుంబ సభ్యులకు SMS ద్వారా తెలియజేయబడింది',
    step_sms_none: 'కుటుంబ సభ్యుల నంబర్లు సేవ్ చేయలేదు',
    sms_alert: 'ప్రమాదం నివేదించబడింది. లొకేషన్: {link}. గాయపడినవారు: {injured}.',
    sms_alert_nolocation: 'ప్రమాదం నివేదించబడింది. లొకేషన్: అందుబాటులో లేదు. గాయపడినవారు: {injured}.',
    sms_location_update: 'లొకేషన్ అప్‌డేట్: {link}',
    sms_safe: '{name} సురక్షితంగా ఉన్నారు. అత్యవసర పరిస్థితి ముగిసింది.',
    guidance_1: 'ప్రశాంతంగా ఉండండి.',
    guidance_2: 'గాయపడిన వ్యక్తిని కదిలించకండి.',
    guidance_3: 'రక్తస్రావం అవుతుంటే శుభ్రమైన గుడ్డతో నొక్కి ఉంచండి.',
    guidance_4: 'సహాయం వస్తోంది.',
    safe_done: 'మీరు సురక్షితంగా ఉన్నందుకు సంతోషం. మీ కాంటాక్ట్‌లకు తెలియజేశాం.',
    mic_error: 'మైక్రోఫోన్ పనిచేయడం లేదు. దయచేసి 112కి కాల్ చేయండి.',
    location_error: 'మీ లొకేషన్ దొరకలేదు. దయచేసి 112కి కాల్ చేయండి.',
    unknown: 'తెలియదు',
    multiple: 'చాలా మంది',
    demo_note: 'డెమో: నిజమైన అత్యవసర కాల్ చేయబడదు',
  },
};

export const isLanguage = (l) => LANGUAGES.includes(l);

/** Translate with {var} interpolation; falls back to English. */
export function t(lang, key, vars = {}) {
  const tpl = STRINGS[lang]?.[key] ?? STRINGS.en[key] ?? key;
  return tpl.replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? `{${k}}`));
}

export const guidanceLines = (lang) => [1, 2, 3, 4].map((i) => t(lang, `guidance_${i}`));

/** Full bundle for a language, served to the frontend. */
export function bundle(lang) {
  return { lang, ttsLang: TTS_LANG[lang], strings: STRINGS[lang] };
}

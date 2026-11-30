import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { bad, conflict, notFound } from './errors.js';
import { TTS_LANG, guidanceLines, isLanguage, t } from './i18n.js';
import { analyze } from './nlu.js';

/**
 * Incident state machine (server-authoritative; the client is a view).
 *
 *   ASK_WHAT -> ASK_INJURED -> COUNTDOWN -> DISPATCHING -> ACTIVE -> RESOLVED
 *        \___________\____________\--> CANCELLED   (voice "cancel" / Cancel button)
 *
 * Every question has a deadline: no answer in `answerTimeoutMs` => continue with
 * what is known. Timers live in-process and are re-armed from persisted
 * deadlines on boot (see recover()).
 */
export const STATE = Object.freeze({
  ASK_WHAT: 'ASK_WHAT',
  ASK_INJURED: 'ASK_INJURED',
  COUNTDOWN: 'COUNTDOWN',
  DISPATCHING: 'DISPATCHING',
  ACTIVE: 'ACTIVE',
  CANCELLED: 'CANCELLED',
  RESOLVED: 'RESOLVED',
});
const TERMINAL = new Set([STATE.CANCELLED, STATE.RESOLVED]);
const CANCELLABLE = new Set([STATE.ASK_WHAT, STATE.ASK_INJURED, STATE.COUNTDOWN]);
const VEHICLE_LABEL = { bike: 'Bike', car: 'Car', auto: 'Auto', truck: 'Truck', bus: 'Bus' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const mapLink = (lat, lng) => `https://maps.google.com/?q=${lat},${lng}`;

export class IncidentService {
  constructor({ store, config, emergency, sms }) {
    this.store = store;
    this.config = config;
    this.emergency = emergency;
    this.sms = sms;
    this.bus = new EventEmitter();
    this.bus.setMaxListeners(0);
    this.timers = new Map();
  }

  // ---------- queries ----------
  get(id, userId) {
    const inc = this.store.get('incidents', id);
    if (!inc || inc.userId !== userId) throw notFound('Incident not found');
    return inc;
  }

  list(userId) {
    return this.store
      .list('incidents', (i) => i.userId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((i) => this.logEntry(i));
  }

  active(userId) {
    return this.store.list('incidents', (i) => i.userId === userId && !TERMINAL.has(i.state))[0] ?? null;
  }

  /** Simple incident-log row: time, location, summary. */
  logEntry(i) {
    return {
      id: i.id,
      time: i.createdAt,
      endedAt: i.endedAt,
      state: i.state,
      location: i.location ? { lat: i.location.lat, lng: i.location.lng, mapLink: i.location.mapLink } : null,
      summary: i.summary.text,
      vehicle: i.summary.vehicle,
      injured: i.summary.injured,
    };
  }

  view(i) {
    return { ...i, serverNow: Date.now(), demo: this.config.demo, disclaimer: t(i.language, 'demo_note') };
  }

  // ---------- lifecycle ----------
  create(user, { trigger = 'voice', transcript, language, location } = {}) {
    const existing = this.active(user.id);
    if (existing) return this.view(existing); // idempotent: double-trigger is safe
    const lang = isLanguage(language) ? language : user.language;
    const now = Date.now();
    const inc = {
      id: randomUUID(),
      userId: user.id,
      state: STATE.ASK_WHAT,
      trigger: ['voice', 'long_press', 'button'].includes(trigger) ? trigger : 'voice',
      language: lang,
      prompt: null,
      answers: { what: null, injured: null },
      retries: { injured: 0 },
      summary: { vehicle: null, injured: null, injuredMany: false, flags: [], text: '' },
      location: null,
      locationError: null,
      countdownEndsAt: null,
      dispatch: { steps: [], reference: null },
      guidance: [],
      messages: [],
      fallback: null,
      events: [],
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      endedAt: null,
    };
    if (transcript) this.#applyInfo(inc, analyze(transcript)); // "bike accident ho gaya, 2 log"
    if (location) this.#setLocationRaw(inc, location);
    this.#ask(inc, STATE.ASK_WHAT, 'q_what');
    this.#save(inc, 'created', { trigger: inc.trigger, transcript: transcript ?? null });
    return this.view(inc);
  }

  /** A spoken answer (text) or a timeout. */
  answer(inc, { text, timeout } = {}) {
    const a = text ? analyze(text) : null;
    switch (inc.state) {
      case STATE.ASK_WHAT:
        if (a?.cancel.strong) return this.cancel(inc, 'voice');
        if (a) { inc.answers.what = text; this.#applyInfo(inc, a); }
        if (a || timeout) this.#afterWhat(inc);
        break;
      case STATE.ASK_INJURED:
        if (a?.cancel.strong) return this.cancel(inc, 'voice');
        if (a) {
          inc.answers.injured = text;
          this.#applyInfo(inc, a);
          const gotCount = a.injured.count !== null || a.injured.many;
          if (!gotCount && inc.retries.injured < 1) { // misheard: ask once more
            inc.retries.injured++;
            this.#ask(inc, STATE.ASK_INJURED, 'q_injured');
            return this.view(this.#save(inc, 'reask', { step: 'injured' }));
          }
        }
        if (a || timeout) this.#startCountdown(inc);
        break;
      case STATE.COUNTDOWN:
        if (a && (a.cancel.strong || a.cancel.weak)) return this.cancel(inc, 'voice');
        break;
      case STATE.ACTIVE:
        if (a?.safe) return this.safe(inc);
        break;
      default:
        break; // DISPATCHING / terminal: ignore
    }
    return this.view(inc);
  }

  cancel(inc, via = 'button') {
    if (TERMINAL.has(inc.state)) return this.view(inc); // idempotent
    if (!CANCELLABLE.has(inc.state)) throw conflict('Help is already being dispatched; use "I\'m safe" to end the emergency');
    this.#clearTimer(inc.id);
    inc.state = STATE.CANCELLED;
    inc.endedAt = new Date().toISOString();
    inc.prompt = this.#prompt(inc, 'cancelled', null);
    inc.countdownEndsAt = null;
    return this.view(this.#save(inc, 'cancelled', { via }));
  }

  /** "I'm safe": ends the emergency and notifies contacts. */
  async safe(inc) {
    if (TERMINAL.has(inc.state)) return this.view(inc);
    this.#clearTimer(inc.id);
    const dispatched = inc.state === STATE.DISPATCHING || inc.state === STATE.ACTIVE;
    inc.state = dispatched ? STATE.RESOLVED : STATE.CANCELLED;
    inc.endedAt = new Date().toISOString();
    inc.prompt = this.#prompt(inc, 'safe_done', null);
    this.#save(inc, 'safe', { dispatched });
    if (dispatched) {
      const user = this.store.get('users', inc.userId);
      await this.#smsAll(inc, user, 'safe', t(inc.language, 'sms_safe', { name: user.name }));
      this.#save(inc, 'contacts_notified_safe');
    }
    return this.view(inc);
  }

  setLocation(inc, body) {
    if (body?.error) {
      inc.locationError = String(body.error).slice(0, 40);
      inc.fallback = { reason: 'location', callNumber: this.config.emergencyNumber, message: t(inc.language, 'location_error') };
      return this.view(this.#save(inc, 'location_error', { error: inc.locationError }));
    }
    const hadNoLocation = !inc.location;
    this.#setLocationRaw(inc, body);
    this.#save(inc, 'location', { lat: inc.location.lat, lng: inc.location.lng });
    // Location arrived late (after dispatch tried without it): fix the step and follow up.
    const step = inc.dispatch.steps.find((s) => s.key === 'location');
    if (hadNoLocation && step?.status === 'failed') {
      step.status = 'done';
      step.label = t(inc.language, 'step_location');
      step.at = new Date().toISOString();
      step.detail = inc.location.mapLink;
      inc.fallback = inc.fallback?.reason === 'location' ? null : inc.fallback;
      this.#save(inc, 'location_late_shared');
      const user = this.store.get('users', inc.userId);
      this.#smsAll(inc, user, 'location_update', t(inc.language, 'sms_location_update', { link: inc.location.mapLink }))
        .then(() => this.#save(inc, 'location_update_sent')).catch(() => {});
    }
    return this.view(inc);
  }

  clientError(inc, { kind, detail }) {
    if (!['mic', 'location', 'tts'].includes(kind)) throw bad('kind must be mic, location or tts');
    if (kind === 'mic' || kind === 'location') {
      inc.fallback = {
        reason: kind,
        callNumber: this.config.emergencyNumber,
        message: t(inc.language, kind === 'mic' ? 'mic_error' : 'location_error'),
      };
    }
    // The flow keeps going on defaults (timeouts) so help still gets dispatched.
    return this.view(this.#save(inc, 'client_error', { kind, detail: String(detail ?? '').slice(0, 200) }));
  }

  /** Re-arm timers after a restart. */
  recover() {
    for (const inc of this.store.list('incidents', (i) => !TERMINAL.has(i.state))) {
      if (inc.state === STATE.ASK_WHAT || inc.state === STATE.ASK_INJURED) this.#armPrompt(inc);
      else if (inc.state === STATE.COUNTDOWN) this.#armCountdown(inc);
      else if (inc.state === STATE.DISPATCHING) this.#dispatch(inc);
    }
  }

  stop() {
    for (const id of [...this.timers.keys()]) this.#clearTimer(id);
  }

  // ---------- internals ----------
  #afterWhat(inc) {
    const s = inc.summary;
    if (s.injured !== null || s.injuredMany) this.#startCountdown(inc); // already known: don't re-ask
    else {
      this.#ask(inc, STATE.ASK_INJURED, 'q_injured');
      this.#save(inc, 'ask', { step: 'injured' });
    }
  }

  #ask(inc, state, key) {
    inc.state = state;
    inc.prompt = this.#prompt(inc, key, Date.now() + this.config.answerTimeoutMs);
    this.#armPrompt(inc);
  }

  #prompt(inc, key, deadlineAt) {
    return { key, text: t(inc.language, key), ttsLang: TTS_LANG[inc.language], deadlineAt };
  }

  #armPrompt(inc) {
    const wait = Math.max(0, (inc.prompt?.deadlineAt ?? 0) - Date.now());
    this.#arm(inc.id, wait, () => {
      if (inc.state !== STATE.ASK_WHAT && inc.state !== STATE.ASK_INJURED) return;
      this.#save(inc, 'timeout', { step: inc.state });
      this.answer(inc, { timeout: true });
    });
  }

  #startCountdown(inc) {
    inc.state = STATE.COUNTDOWN;
    inc.countdownEndsAt = Date.now() + this.config.countdownMs;
    inc.prompt = {
      key: 'countdown',
      text: t(inc.language, 'countdown', { n: Math.ceil(this.config.countdownMs / 1000) }),
      ttsLang: TTS_LANG[inc.language],
      deadlineAt: inc.countdownEndsAt,
    };
    this.#armCountdown(inc);
    this.#save(inc, 'countdown_started', { endsAt: inc.countdownEndsAt, summary: inc.summary.text });
  }

  #armCountdown(inc) {
    this.#arm(inc.id, Math.max(0, inc.countdownEndsAt - Date.now()), () => {
      if (inc.state === STATE.COUNTDOWN) this.#dispatch(inc);
    });
  }

  /** Status screen pipeline: 112 -> location -> SMS; each step ticks in turn. */
  async #dispatch(inc) {
    const lang = inc.language;
    if (inc.state !== STATE.DISPATCHING) {
      inc.state = STATE.DISPATCHING;
      inc.countdownEndsAt = null;
      inc.prompt = null;
      inc.dispatch.steps = ['call112', 'location', 'sms'].map((key) => ({ key, label: t(lang, `step_${key}`), status: 'pending', at: null, detail: null }));
      this.#save(inc, 'dispatch_started');
    }
    const user = this.store.get('users', inc.userId);
    const alive = () => inc.state === STATE.DISPATCHING;
    const mark = (step, status, label, detail = null) => {
      step.status = status;
      step.at = new Date().toISOString();
      if (label) step.label = label;
      step.detail = detail;
      this.#save(inc, `step_${step.key}_${status}`);
    };
    const step = (k) => inc.dispatch.steps.find((s) => s.key === k);

    try {
      if (step('call112').status === 'pending') {
        await sleep(this.config.stepDelayMs);
        if (!alive()) return;
        const r = await this.emergency.call({ incident: inc, user });
        inc.dispatch.reference = r.reference;
        mark(step('call112'), 'done', null, r.reference);
      }
      if (step('location').status === 'pending') {
        await sleep(this.config.stepDelayMs);
        if (!alive()) return;
        if (inc.location) mark(step('location'), 'done', null, inc.location.mapLink);
        else {
          inc.fallback ??= { reason: 'location', callNumber: this.config.emergencyNumber, message: t(lang, 'location_error') };
          mark(step('location'), 'failed', t(lang, 'step_location_failed'));
        }
      }
      if (step('sms').status === 'pending') {
        await sleep(this.config.stepDelayMs);
        if (!alive()) return;
        if (!user.contacts.length) mark(step('sms'), 'skipped', t(lang, 'step_sms_none'));
        else {
          await this.#smsAll(inc, user, 'alert', this.alertText(inc));
          mark(step('sms'), 'done', null, `${user.contacts.length}`);
        }
      }
      if (!alive()) return;
      inc.state = STATE.ACTIVE;
      inc.guidance = guidanceLines(lang);
      inc.prompt = { key: 'guidance', text: inc.guidance.join(' '), ttsLang: TTS_LANG[lang], deadlineAt: null };
      this.#save(inc, 'active');
    } catch (e) {
      inc.fallback = { reason: 'dispatch', callNumber: this.config.emergencyNumber, message: t(lang, 'mic_error') };
      this.#save(inc, 'dispatch_error', { message: String(e.message).slice(0, 200) });
    }
  }

  alertText(inc) {
    const lang = inc.language;
    const s = inc.summary;
    const injured = s.injured !== null ? String(s.injured) : s.injuredMany ? t(lang, 'multiple') : t(lang, 'unknown');
    return inc.location
      ? t(lang, 'sms_alert', { link: inc.location.mapLink, injured })
      : t(lang, 'sms_alert_nolocation', { injured });
  }

  async #smsAll(inc, user, kind, body) {
    for (const c of user.contacts) {
      const msg = { id: randomUUID(), kind, to: c.phone, contactName: c.name, body, status: 'sent', at: new Date().toISOString(), simulated: true };
      try {
        const r = await this.sms.send({ to: c.phone, body });
        msg.providerId = r.id;
      } catch (e) {
        msg.status = 'failed';
      }
      inc.messages.push(msg);
    }
    this.#save(inc, `sms_${kind}`, { count: user.contacts.length });
  }

  #applyInfo(inc, a) {
    const s = inc.summary;
    if (a.vehicle && !s.vehicle) s.vehicle = a.vehicle;
    if (a.injured.count !== null) { s.injured = a.injured.count; s.injuredMany = false; }
    else if (a.injured.many && s.injured === null) s.injuredMany = true;
    s.flags = [...new Set([...s.flags, ...a.flags])];
    s.text = this.#summaryText(s);
  }

  #summaryText(s) {
    const v = s.vehicle ? `${VEHICLE_LABEL[s.vehicle]} accident` : 'Accident';
    const n = s.injured !== null ? `${s.injured} injured` : s.injuredMany ? 'multiple injured' : 'injured: unknown';
    return [v, n, ...s.flags].join(', ');
  }

  #setLocationRaw(inc, { lat, lng, accuracy }) {
    const la = Number(lat), lo = Number(lng);
    if (!Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) throw bad('Invalid lat/lng');
    inc.location = {
      lat: +la.toFixed(6),
      lng: +lo.toFixed(6),
      accuracy: Number.isFinite(Number(accuracy)) ? Number(accuracy) : null,
      mapLink: mapLink(+la.toFixed(6), +lo.toFixed(6)),
      capturedAt: new Date().toISOString(),
    };
    inc.locationError = null;
    if (inc.fallback?.reason === 'location') inc.fallback = null;
  }

  #save(inc, type, data) {
    inc.updatedAt = new Date().toISOString();
    if (type) inc.events.push({ at: inc.updatedAt, type, ...(data ? { data } : {}) });
    if (inc.events.length > 200) inc.events.splice(0, inc.events.length - 200);
    this.store.put('incidents', inc);
    this.bus.emit(inc.id, this.view(inc));
    return inc;
  }

  #arm(id, ms, fn) {
    this.#clearTimer(id);
    const h = setTimeout(() => { this.timers.delete(id); try { fn(); } catch { /* keep process alive */ } }, ms);
    h.unref?.();
    this.timers.set(id, h);
  }

  #clearTimer(id) {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
  }
}

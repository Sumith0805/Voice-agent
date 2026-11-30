import { randomBytes } from 'node:crypto';

/**
 * Outbound-integration adapters. Only SIMULATED implementations exist: nothing
 * here places a real call or sends a real SMS. To go live, implement the same
 * two interfaces (e.g. a CAD/112 gateway and an SMS API) and inject them into
 * createApp({ emergency, sms }).
 *
 *   emergency.call({ incident, user }) -> { provider, reference, real }
 *   sms.send({ to, body })             -> { provider, id, real }
 */
export function createSimulatedEmergency({ latencyMs = 0 } = {}) {
  return {
    async call({ incident }) {
      if (latencyMs) await new Promise((r) => setTimeout(r, latencyMs));
      return {
        provider: 'simulated-112',
        reference: `DEMO-${incident.id.slice(0, 6).toUpperCase()}`,
        real: false,
      };
    },
  };
}

export function createSimulatedSms() {
  const outbox = []; // inspectable in tests / dev
  return {
    outbox,
    async send({ to, body }) {
      const rec = { provider: 'simulated-sms', id: `sms_${randomBytes(4).toString('hex')}`, real: false, to, body };
      outbox.push(rec);
      return rec;
    },
  };
}

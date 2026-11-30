import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const num = (v, d) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);

/** Central configuration. Env vars override defaults; `overrides` (used by tests) win over both. */
export function loadConfig(env = process.env, overrides = {}) {
  return {
    port: num(env.PORT, 4000),
    // null => in-memory store (tests)
    dataFile: env.DATA_FILE ?? path.join(here, '..', 'data', 'db.json'),
    publicDir: env.PUBLIC_DIR ?? path.join(here, '..', '..', 'frontend', 'public'),
    corsOrigin: env.CORS_ORIGIN ?? '*',
    rateLimitPerMin: num(env.RATE_LIMIT_PER_MIN, 240),
    maxBodyBytes: 64 * 1024,

    // Emergency flow timings (server-authoritative)
    answerTimeoutMs: num(env.ANSWER_TIMEOUT_MS, 5000), // "no answer in 5s -> continue"
    countdownMs: num(env.COUNTDOWN_MS, 5000), // "Calling 112 in 5..."
    stepDelayMs: num(env.STEP_DELAY_MS, 1200), // pacing between status ticks

    maxContacts: 3,
    emergencyNumber: '112',
    demo: true, // providers are simulated; nothing real is ever called or sent
    ...overrides,
  };
}

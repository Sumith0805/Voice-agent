# Voice Rescue — System Architecture

Voice-first emergency assistant for road accidents in India. **Demo build: the 112 call and SMS are simulated; nothing real is ever called or sent.**

## 1. Design principles

| Principle | Consequence |
|---|---|
| Users are in shock; no typing, little reading | Everything is voice-driven; the **server owns the flow**, the client is a thin voice/TTS view |
| Help must go out even if the user goes silent | Every question has a server-side 5 s deadline; on expiry the flow continues with what is known |
| Phones lose signal / tabs get killed | State is persisted; timers re-arm from stored deadlines on restart (`recover()`) |
| Noisy, code-mixed speech ("Bhai accident ho gaya") | Deterministic rule-based NLU (hi/te/en, Latin + native scripts) — no LLM round-trip on the emergency path |
| Mic / GPS can fail | Failure is reported to the server, which returns a `fallback` (big "Call 112" button); dispatch still proceeds |
| Real integrations later | 112 and SMS sit behind two small adapter interfaces |

## 2. Component view

```mermaid
flowchart LR
  subgraph Phone["Mobile browser (frontend - next step)"]
    SR[Web Speech Recognition]
    TTS[Speech Synthesis]
    GEO[Geolocation]
    UI[Setup / Main / Emergency screens]
    LS[(localStorage: token)]
  end
  subgraph Backend["Node backend (zero deps)"]
    RT[HTTP router + auth + rate limit]
    US[UserService]
    IS[IncidentService - state machine + timers]
    NLU[NLU: trigger/cancel/vehicle/count/phone/name]
    I18N[i18n bundles hi/te/en]
    BUS[Event bus -> SSE]
    ST[(Store: JSON file, atomic writes)]
  end
  subgraph Ext["Adapters (simulated)"]
    E112[emergency.call]
    SMS[sms.send]
  end
  SR --> UI --> RT
  GEO --> UI
  RT --> US & IS
  IS --> NLU & I18N
  IS --> E112 & SMS
  IS --> ST
  US --> ST
  IS --> BUS --> UI
  UI --> TTS
```

## 3. Backend layout (`backend/src`)

| File | Responsibility |
|---|---|
| `app.js` | Composition root, routing, bearer auth, JSON body limit, rate limit, SSE, static hosting of `/frontend` |
| `incidents.js` | **Incident state machine**, timers, dispatch pipeline, SMS fan-out, late-location handling |
| `users.js` | Profile + 1–3 emergency contacts, token auth (SHA-256 hashed) |
| `nlu.js` | Intent/entity extraction for noisy hi/te/en speech |
| `i18n.js` | All spoken/displayed strings (served to the client via `/api/prompts`) |
| `providers.js` | `emergency.call()` / `sms.send()` simulated adapters |
| `store.js` | Collections persisted to one JSON file (swap for SQLite/Postgres, same interface) |
| `config.js` | Env-driven config (timings, port, CORS, paths) |

## 4. Incident state machine

```mermaid
stateDiagram-v2
  [*] --> ASK_WHAT: trigger (voice "Accident ho gaya"/"Help", long-press)
  ASK_WHAT --> ASK_INJURED: answered or 5s timeout
  ASK_WHAT --> COUNTDOWN: answer already gave injured count
  ASK_INJURED --> ASK_INJURED: unintelligible (re-ask once)
  ASK_INJURED --> COUNTDOWN: answered or 5s timeout
  COUNTDOWN --> DISPATCHING: 5s elapsed, not cancelled
  ASK_WHAT --> CANCELLED: "cancel"
  ASK_INJURED --> CANCELLED: "cancel"
  COUNTDOWN --> CANCELLED: "cancel"/Cancel button
  DISPATCHING --> ACTIVE: 112 ✓ → location ✓ → SMS ✓
  DISPATCHING --> RESOLVED: "I'm safe"
  ACTIVE --> RESOLVED: "I'm safe" (SMS contacts)
  CANCELLED --> [*]
  RESOLVED --> [*]
```

Key rules
- **Server-authoritative timing**: `prompt.deadlineAt` and `countdownEndsAt` are absolute epoch-ms; the client animates the countdown from them (use `serverNow` to correct clock skew).
- **One active incident per user**; a second trigger returns the existing one (double-tap / repeated "help" is safe).
- **No cancel after dispatch** (409) — the user ends it with "I'm safe".
- **Dispatch pipeline** ticks steps one by one with `stepDelayMs` pacing: `call112` → `location` → `sms`. Each step: `pending → done | failed | skipped`.
- **Degraded paths**: no location ⇒ step `failed`, `fallback = {reason:"location", callNumber:"112"}`, SMS says "Location: unavailable"; if the location arrives later, the step flips to `done` and a follow-up SMS with the link goes out. Mic failure ⇒ `fallback.reason = "mic"`, flow continues on timeouts. No contacts ⇒ SMS step `skipped`.

## 5. REST API

Auth: `Authorization: Bearer <token>` (token returned once by `POST /api/users`). `?token=` is accepted for SSE (EventSource can't set headers). Errors: `{ "error": { "code", "message" } }`.

| Method & path | Purpose |
|---|---|
| `GET /api/health` | liveness |
| `GET /api/prompts[?lang=hi\|te\|en]` | all UI/TTS strings + `ttsLang` (`hi-IN`, `te-IN`, `en-IN`) |
| `POST /api/nlu/parse` `{text, expect?}` | parse speech; `expect` ∈ `trigger, cancel, vehicle, count, phone, name, yesno, language` (for the voice-guided setup) |
| `POST /api/users` `{name, language, contacts[]}` → `{user, token}` | setup |
| `GET/PUT /api/users/me` | read / update name, language |
| `POST /api/users/me/contacts` `{name, phone}` · `DELETE …/contacts/:id` | max 3, Indian mobiles normalised to `+91XXXXXXXXXX` |
| `POST /api/incidents` `{trigger, transcript?, language?, location?}` | start (201; 200 if one already active) |
| `GET /api/incidents/active` · `GET /api/incidents/:id` | current state |
| `POST /api/incidents/:id/answer` `{text}` or `{timeout:true}` | spoken answer; also handles voice "cancel" and "I'm safe" |
| `POST /api/incidents/:id/location` `{lat,lng,accuracy}` or `{error}` | geolocation result |
| `POST /api/incidents/:id/cancel` | Cancel button (before dispatch) |
| `POST /api/incidents/:id/safe` | "I'm safe": ends emergency, SMS contacts |
| `POST /api/incidents/:id/client-error` `{kind: mic\|location\|tts, detail}` | trigger large-message + Call-112 fallback |
| `GET /api/incidents/:id/events` | **SSE**: pushes full incident snapshot on every change |
| `GET /api/incidents` | incident log: `{time, location{lat,lng,mapLink}, summary, state, vehicle, injured}` |

### Incident object (abridged)
```jsonc
{
  "id": "…", "state": "COUNTDOWN", "language": "hi",
  "prompt": { "key": "countdown", "text": "5 सेकंड में 112 …", "ttsLang": "hi-IN", "deadlineAt": 1764300000000 },
  "summary": { "vehicle": "bike", "injured": 2, "injuredMany": false, "flags": ["bleeding"], "text": "Bike accident, 2 injured, bleeding" },
  "location": { "lat": 17.385, "lng": 78.4867, "mapLink": "https://maps.google.com/?q=17.385,78.4867" },
  "countdownEndsAt": 1764300005000,
  "dispatch": { "reference": "DEMO-1A2B3C", "steps": [{ "key": "call112", "label": "…", "status": "done" }, …] },
  "messages": [{ "to": "+9198…", "contactName": "Maa", "body": "Accident reported. Location: … Injured: 2.", "kind": "alert", "simulated": true }],
  "guidance": ["Stay calm.", "Don't move the injured person.", "Press a clean cloth on any bleeding.", "Help is coming."],
  "fallback": null,               // or { reason: "mic|location|dispatch", callNumber: "112", message }
  "demo": true, "disclaimer": "Demo: no real emergency call is made",
  "serverNow": 1764299995000
}
```

## 6. Frontend contract (next step)

1. **Setup**: read prompts from `/api/prompts`; speak each question with TTS; run recognition; use `/api/nlu/parse` (`name`, `phone`, `yesno`, `language`) to interpret; `POST /api/users`; keep `token` in `localStorage`. Request mic + geolocation permissions; if denied → `client-error` / show Call 112.
2. **Main**: continuous recognition; on `parse(expect:"trigger")` match or 800 ms long-press → `POST /api/incidents` (with `location` if already cached), then open the SSE stream.
3. **Emergency**: render whatever `state`/`prompt` says; speak `prompt.text` with `prompt.ttsLang` when `prompt.key` changes; forward each recognised utterance to `/answer`; drive the countdown ring from `countdownEndsAt`; show `dispatch.steps` ticks and `messages[].body`; speak `guidance` once `ACTIVE`.
4. **Fallback**: if `incident.fallback` is set, show a full-screen message and a `tel:112` button.
5. **Log**: `GET /api/incidents`.

## 7. Security & privacy notes

- Tokens are random 192-bit values stored only as SHA-256 hashes; every incident route is scoped to its owner (others get 404).
- Body size capped at 64 KB; per-IP rate limit; strict JSON parsing; static serving blocks path traversal.
- Location and contacts are personal data: JSON file is for demo only — use an encrypted DB, TLS, and retention limits before any real deployment.
- **Production path (not built):** replace `providers.js` with a regulated 112/ERSS gateway integration and a licensed SMS provider (DLT-registered in India); add consent flows, abuse prevention (accidental/false triggers), and an audit trail.

## 8. Known limits (demo)

- Web Speech API recognition quality for Telugu/Hindi varies by browser (Chrome/Android best); the NLU is tolerant but rule-based.
- Single-process timers; horizontal scaling needs a shared store + job queue.
- Incident log is per-user, server-side; the spec's "browser storage" for contacts is satisfied by the token + server profile (frontend may also cache the profile locally).

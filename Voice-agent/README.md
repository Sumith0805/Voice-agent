# Voice Rescue

Voice-first emergency assistant for road accidents in India. **Demo: no real emergency call or SMS is made.**

> **Use `pwa/`** — the free, installable version (GitHub Pages + Cloudflare Worker + Telegram). See [pwa/README.md](pwa/README.md).
> `backend/` + `frontend/` below are the earlier prototype (Node server, simulated 112/SMS), kept for reference.

```
Voice agent/
├─ pwa/        ★ Installable PWA + Cloudflare Worker (Telegram alerts)   node tools/test.mjs
├─ backend/    Node API + incident state machine (port 4000)   npm start · npm test
├─ frontend/   Mobile-first voice UI, static (port 4200)       npm start
└─ docs/ARCHITECTURE.md
```

## Run
```
cd backend  && npm start      # http://localhost:4000
cd frontend && npm start      # http://localhost:4200  (API_URL=… to point at another backend)
```
Open the frontend in **Chrome (Android or desktop)**. Speech recognition and TTS use the browser's Web Speech API.
Microphone and location require a secure context: `localhost` works; on a phone use HTTPS (e.g. a tunnel such as `ngrok http 4200`, then set `API_URL` to a tunnel for the backend too).

The backend also serves the frontend itself at http://localhost:4000 (same origin, no CORS), if you prefer a single process.

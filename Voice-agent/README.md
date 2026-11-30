# Voice Rescue

Voice-first emergency assistant for road accidents in India. Speak in **Hindi, Telugu or English**; no typing needed in an emergency.

**Live prototype:** https://voice-agent-eight-lovat.vercel.app/ (open in **Chrome on Android** for the full voice experience)

> **Prototype / demo.** The app ships in **Demo mode (ON)**: no real alert or SMS is sent and 112 is **never auto-dialled**. The 112 call is always a tap on the screen. False emergency calls are an offence in India, so keep Demo mode on unless you are really using it. This app is not a replacement for calling 112.

## What it does

1. **Trigger:** tap the mic and say *accident ho gaya / help / bachao / एक्सीडेंट / मदद / ప్రమాదం*, or long-press the mic.
2. **Two voice questions:** "What happened?" (vehicle) and "How many people are injured?" (tap buttons **1, 2, 3, 4, 5+** also shown, so it works without a mic).
3. **5-second countdown** with voice or tap **Cancel**.
4. **Status:** location captured, family alert, 112 ready.
5. **Help screen:** big **Tap to call 112** button, spoken first-aid guidance, and **I AM SAFE**.

### Voice assistant (new)
Tap **🎙 Voice assistant** on the home screen. It guides you through the whole app by asking questions, and you can answer by voice or by tapping buttons.

| Say | What happens |
|---|---|
| **setup** | Asks your name, then an emergency contact (name + 10-digit number, read back for yes/no), then whether Demo mode should be on |
| **emergency** | Starts the emergency questions |
| **contacts** | Adds an emergency contact by voice |
| **family** | Explains family alerts and tells you how many family members are linked |
| **settings** | Reads your settings; say *name*, *contact* or *demo* to change one |
| **history** | Reads the latest saved incident |
| **Hindi / Telugu / English** | Switches the assistant's language |
| **stop** | Closes the assistant |

For a more natural voice, open **Settings → Voice** and pick the best-sounding voice on your phone (the app also picks the most natural one automatically). On Android, install **Speech Services by Google** and download the Hindi, Telugu and English (India) voices.

## Project layout

```
Voice-agent/
├─ pwa/        ★ The deployed app: installable PWA (plain HTML/CSS/JS, no build step)
│   ├─ index.html  style.css  app.js  i18n.js  nlu.js  qr.js
│   ├─ sw.js  manifest.webmanifest  icons/
│   ├─ worker/     Cloudflare Worker for Telegram family alerts (optional)
│   └─ tools/test.mjs   offline tests
├─ backend/    Earlier prototype: Node API + incident state machine (kept for reference)
├─ frontend/   Earlier prototype: static voice UI (kept for reference)
└─ docs/ARCHITECTURE.md
```

Full details for the family-alert setup (Telegram bot + Cloudflare Worker) are in [pwa/README.md](pwa/README.md).

## Commands

Run these from the project folder (`Voice-agent`) in a terminal.

**Check the code for syntax errors**
```
cd pwa
node --check app.js
```

**Run the offline tests**
```
cd pwa
node tools/test.mjs
```

**Run locally** (needs a working microphone to test voice; `localhost` counts as a secure context)
```
cd pwa
npx serve .
```
Then open the `http://localhost:3000` link it prints, in Chrome.

**Save changes to GitHub**
```
git add pwa/app.js
git commit -m "Describe your change here"
git push
```

**Deploy to Vercel** (from the `pwa` folder; you must be logged in to Vercel)
```
cd pwa
npx vercel --prod
```
It prints an `Aliased` line with the live link when it is done. Optional: run `npx vercel git connect` once to make Vercel deploy automatically on every push.

After a deploy, open the site, close the tab and open it again: the service worker caches files, so the first load can still show the old version. If you change files the service worker caches, bump `CACHE` in `pwa/sw.js`.

## Known limits (honest)

- **Voice recognition** uses the browser's Web Speech API: it works best in Chrome on Android, needs internet, and Hindi/Telugu accuracy varies. Tap buttons are always available as a fallback.
- **Voices** are the phone's built-in text-to-speech voices; quality depends on the phone.
- **Family alerts** need the optional Telegram + Cloudflare Worker setup (see `pwa/README.md`). Until that is configured, the app shows "not set up" and uses tap-to-send SMS/WhatsApp links as the fallback.
- **Crash detection** (opt-in) only works while the app is open and the screen is on; a web app cannot run in the background.
- **iPhone / Safari:** speech recognition is unreliable or missing; the tap flow and 112 button are the dependable path.

## Privacy

Your name, contacts, family code and the last 10 incidents are stored on your own phone only (`localStorage`). No analytics, no tracking. **Settings → Erase all data** wipes everything. Never put API keys or tokens in the app or in Git; they belong only in the Worker's secrets.
# Voice Rescue (PWA)

A free, installable, voice-first emergency assistant for road accidents in India.
Speak in **Hindi, Telugu or English** (mixed speech such as "Bhai accident ho gaya" works). The app asks two short questions
by voice, counts down 5 seconds, sends the live location to family on **Telegram**, and puts a **one-tap 112 button** on screen.
No typing is needed during an emergency.

Everything runs on free tiers: GitHub Pages (app) + Cloudflare Workers/KV (alert relay) + Telegram Bot API.
No build step, no paid AI, no analytics.

```
pwa/
├─ index.html  style.css  app.js  i18n.js      app (plain HTML/CSS/JS)
├─ nlu.js      qr.js                            rule-based intent detection; offline QR generator
├─ sw.js  manifest.webmanifest  icons/          PWA: offline shell, install, shortcut
├─ worker/index.js  worker/wrangler.toml        Cloudflare Worker (Telegram relay + KV)
└─ tools/make-icons.mjs  tools/test.mjs         icon generator; offline tests (node tools/test.mjs)
```

> **Safety first.** The app ships in **Demo mode (ON)**: nothing is sent and 112 is never dialled; the screen says
> "Demo: nothing was sent". **False emergency calls are an offence in India.** Turn Demo mode off only for real use.
> The app never auto-dials: the 112 call is always a tap on `tel:112`.

## How it works
1. **Trigger:** tap the mic and say *accident / ho gaya / help / bachao / एक्सीडेंट / मदद / ప్రమాదం / సహాయం* (or long-press the mic, use the home-screen shortcut, or opt in to crash detection).
2. **Questions:** "Kya hua?" then "Kitne log injured hain?" Answers are parsed for the **vehicle** and **number injured**. Big tap buttons are shown too (works without a mic). No answer in 6 s → continues with what is known.
3. **Countdown:** 5 → 1. Say *cancel / stop / ruko / कैंसल / రద్దు / క్యాన్సెల్* or tap **Cancel**.
4. **Status:** ticks for location captured → family alerted on Telegram → 112 ready.
5. **Help:** full-width **Tap to call 112**, spoken first-aid guidance, then **I AM SAFE**, which tells family you are safe.

If the Worker/network fails you get **SMS** and **WhatsApp** buttons (one per contact, message pre-filled) that you tap yourself. Alerts made offline are queued and retried when you are back online.

## Setup

### 1. Create the Telegram bot (BotFather)
1. In Telegram, open **@BotFather** and send `/newbot`.
2. Choose a name and a username ending in `bot` (e.g. `MyVoiceRescueBot`).
3. Copy the **token** (looks like `123456789:AA…`). Treat it like a password; it goes only into the Worker as a secret, never into the app or Git.

### 2. Deploy the Worker (free)
Install [Node 20+](https://nodejs.org), then from `pwa/worker`:
```bash
npm i -g wrangler
wrangler login
wrangler kv namespace create FAMILY          # prints an id -> paste it into wrangler.toml (kv_namespaces.id)
```
Edit `wrangler.toml`: set `BOT_USERNAME` (no `@`) and `ALLOWED_ORIGIN` to your Pages **origin** only, e.g. `https://yourname.github.io` (no path, no trailing slash).
Then set secrets and deploy:
```bash
wrangler secret put BOT_TOKEN                # paste the BotFather token
wrangler secret put WEBHOOK_SECRET           # any long random string (also used in step 3)
wrangler deploy                              # prints https://voice-rescue-worker.<you>.workers.dev
```
*Dashboard alternative:* Workers & Pages → Create → paste `worker/index.js`; Settings → Variables (`BOT_USERNAME`, `ALLOWED_ORIGIN`, secrets `BOT_TOKEN`, `WEBHOOK_SECRET`); Settings → Bindings → KV namespace `FAMILY`.

Check: opening `https://<worker-url>/info` shows `{"bot":"MyVoiceRescueBot"}`.

### 3. Set the Telegram webhook
Replace the three values and open this URL in a browser (or use `curl`):
```
https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://<worker-url>/telegram&secret_token=<WEBHOOK_SECRET>
```
You should get `{"ok":true,"result":true,"description":"Webhook was set"}`.

### 4. Publish the app on GitHub Pages
1. Create a GitHub repo and push the contents of `pwa/` (the files above, at the repo root or in a `/docs` folder).
2. Repo → **Settings → Pages** → deploy from branch `main` (root or `/docs`).
3. In `app.js` set `WORKER_URL` (and optionally `BOT_USERNAME`) at the top, commit, push.
   *No-code alternative:* leave them empty and enter them in the app under **Settings → Advanced** (stored on that phone only).
4. Make sure `ALLOWED_ORIGIN` in the Worker equals your Pages origin (`https://<user>.github.io`).

All paths are relative, so it works from a sub-path like `https://user.github.io/voice-rescue/`. HTTPS is required for the mic, location and install, and GitHub Pages provides it.

### 5. Install on Android
Open the Pages URL in **Chrome** → menu ⋮ → **Add to Home screen / Install app**. Long-press the app icon for the **Emergency help** shortcut. In-app, **Settings** shows an *Install app* button when Chrome offers it. On iPhone: Safari → Share → *Add to Home Screen*.

### 6. Test safely with two phones (Demo mode)
1. **Phone A (you):** open the app, **Contacts** → add yourself/a friend, **Settings** → enter your name. Leave **Demo mode ON**.
2. **Phone A:** **Family setup** → shows a link + QR. **Phone B (family):** scan/open it → Telegram opens → press **Start** → bot replies "Linked". On Phone A press **Check** → "1 family member(s) linked".
3. **Phone A:** say "Accident ho gaya", answer the two questions, watch the countdown, the ticks and the Help screen. Demo mode shows "Demo: nothing was sent"; the 112 button only shows a toast.
4. To test the Telegram path *without* 112: **Settings → Demo mode OFF**, then **Family setup → Send test message** (the alert path sends only to your own linked phone). Real alerts also message linked family; 112 is only dialled if you tap the button, so **do not tap it** while testing. Turn Demo mode back ON afterwards.
5. Test failure paths: airplane mode (alert is queued, then sent when back online), deny the mic (large message + tap flow + 112 bar stays visible).

### 7. Optional next step: free APK with Capacitor
Wrap the same files with [Capacitor](https://capacitorjs.com) (`npm i @capacitor/core @capacitor/cli`, `npx cap add android`, point `webDir` at `pwa/`). This unlocks what a browser cannot do: native calling and SMS, background/foreground services, hardware key triggers (see below) and a signed APK for sideloading. It is free; only Play Store publishing costs a one-time fee.

## Triggers: what works and what does not (honest limits)
| Trigger | Works? |
|---|---|
| Tap mic, say a trigger phrase | Yes (Chrome on Android; needs mic + internet, since Chrome's speech engine is online). |
| Long-press mic / home-screen shortcut | Yes. The shortcut starts the flow immediately; the countdown lets you cancel. |
| **Crash detection** (Settings, opt-in) | **Only while the app is open and the screen is on**, using DeviceMotion plus the Screen Wake Lock. A web app cannot run in the background or with the screen off. After a spike it asks "Are you okay?"; no reply in 10 s starts the flow. Dropping the phone or a bumpy road can trigger it: tune **Sensitivity** (Low = about 4.6 g, Medium = 3.6 g, High = 2.7 g) and keep Demo mode on while tuning. It is not a certified crash sensor. |
| **Power-key / lock-screen / voice-while-locked trigger** | **Not possible in a PWA.** Needs a native Android wrapper (step 7) with a foreground service and key-event or accessibility handling. |
| iPhone / Safari | App, offline shell, text-to-speech, location and the tap-through flow work. Speech recognition is unreliable or missing, crash detection needs a permission prompt, and wake lock is limited, so the tap flow and 112 button are the dependable path. |

Other limits:
- **Telegram needs one-time linking.** A bot can only message people who pressed **Start** on it, so each family member must open the link once. The family code is a random secret kept on the phone and in the Worker's KV.
- **Worker security is deterrence, not authentication.** The code is a bearer secret; the Worker checks the `Origin`, CORS is limited to your app, and alerts are rate-limited (5 alerts/hour per code). Do not publish your family link.
- **Speech quality varies:** Hindi/Telugu recognition depends on Chrome and network. Intent detection is keyword rules, tolerant of mixed speech, but not perfect; the tap buttons are always there.
- **Location accuracy** depends on the phone's GPS; the link is a snapshot at alert time, not a live track.
- This is a demo-grade tool, **not a replacement for calling 112**, and is not connected to any emergency service.

## Privacy
Nothing leaves the device except the alert message you trigger (to your Worker, then Telegram). Name, contacts, family code and the last-10 incident log are stored in `localStorage` on this phone only (all access is wrapped in try/catch, with an in-memory fallback). No analytics, no tracking, no third-party QR service (the QR code is drawn locally). **Settings → Erase all data** wipes everything.

## Development
```bash
node tools/test.mjs          # NLU, i18n, QR, Worker logic (fake KV + stubbed Telegram), manifest checks
node tools/make-icons.mjs    # regenerate PNG icons
npx serve .                  # or: python -m http.server 8080  (localhost counts as a secure context)
```
When you change files that the service worker caches, bump `CACHE` in `sw.js`.

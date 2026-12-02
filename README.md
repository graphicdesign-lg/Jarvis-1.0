# JARVIS 1.0

A private, voice-first personal AI assistant. Claude or ChatGPT is the brain, the console runs in any phone or laptop browser, and it is locked behind your own password.

- **Voice in:** push-to-talk button, or always-on wake word "Jarvis" (while the page is open).
- **Voice out:** OpenAI text-to-speech with a calm British butler delivery, or the browser's own British voice as fallback.
- **Brains:** switch between Claude and ChatGPT with one tap.
- **Manual control:** typing, quick-command chips, brain switch, mute, timers, lock button. Voice is never required.
- **Local commands** (time, date, timers, mute, clear) work instantly, even with no API keys.

## 1. Run it on your laptop

```powershell
cd "C:\Users\Leather Gallery\Desktop\Jarvis"
copy .env.example .env
notepad .env        # fill in ACCESS_PASSWORD, ANTHROPIC_API_KEY, OPENAI_API_KEY
node server.js
```

Open http://localhost:3000 and sign in with your `ACCESS_PASSWORD`. Requires Node.js 18 or newer. There are no packages to install.

## 2. Make it live for your phone (HTTPS)

Phone browsers only allow microphone access over HTTPS, so host it on a platform that provides HTTPS:

1. Push this repo to GitHub (already set up: `graphicdesign-lg/Jarvis-1.0`).
2. On [render.com](https://render.com): **New > Blueprint**, pick the repo. It reads `render.yaml`.
3. When prompted, enter `ACCESS_PASSWORD`, `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`. `SESSION_SECRET` is generated for you.
4. Once live, open the `onrender.com` URL on your phone. Add it to your home screen (Share > Add to Home Screen).
5. Set `PUBLIC_URL` to that address in Render's environment settings so cookies are marked Secure.

Free hosting sleeps after inactivity, so the first request can take about 30 seconds to wake.

## Keys and privacy

- API keys live only on the server (`.env` locally, Render's secret settings when hosted). The browser never receives them.
- `.env` is git-ignored. Never paste keys into chat or commit them.
- The console is private: one password, a 30-day session cookie (HttpOnly, SameSite=Strict), and a slow-down on wrong passwords.
- Your conversation is held in server memory and clears on restart or when you tap Clear.

## Using it

| Want to... | Do this |
|---|---|
| Talk | Tap **Talk**, speak, tap **Stop** (or let it finish) |
| Hands-free | Tick **Wake word "Jarvis"**, then say "Jarvis, what time is it?" |
| Switch brain | Tap **Claude** or **ChatGPT** |
| Silence the voice | Tap **Voice replies** off, or say "mute" |
| Timer | Say or type "set a timer for 10 minutes" |
| Open a site | Ask "open the Google homepage". JARVIS shows a button; you tap it. |

Wake-word listening needs the page open and the screen on, because phones pause the microphone when locked. Browsers also need a tap before they allow the microphone the first time.

## Customising

Edit `.env`: `ASSISTANT_NAME`, `USER_TITLE`, `TIMEZONE`, `OPENAI_VOICE` (try `onyx`, `echo`, `fable`, `ash`), `CLAUDE_MODEL`, `OPENAI_MODEL`.

## Layout

```
server.js          private server, login, API routes, static files
lib/brain.js       Claude + ChatGPT adapters, validated device actions, text to speech
public/index.html  console layout
public/app.js      voice in/out, wake word, local commands, timers
public/styles.css  HUD theme, responsive, phone-safe
render.yaml        hosting blueprint
```

## Roadmap ideas (from the reference projects)

- Persistent memory across restarts (store notes in a database, as M.I.L.E.S does).
- Server-side speech-to-text (Whisper) for better accuracy than the browser's recogniser.
- Local model fallback via Ollama, the "local-first" idea from OpenJarvis.
- More device tools (weather, calculator, reminders), each added to the validated action list, as in the JARVIS desktop project's "the AI proposes, the app enforces" design.

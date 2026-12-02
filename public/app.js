// JARVIS console: voice in/out, wake word, manual controls, timers.
(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const els = {
    login: $('#login'), loginForm: $('#loginForm'), pw: $('#pw'), loginErr: $('#loginErr'),
    app: $('#app'), logout: $('#logout'), brandName: $('#brandName'), brainLabel: $('#brainLabel'),
    orb: $('#orb'), state: $('#state'), mic: $('#micBtn'), wake: $('#wake'),
    speakToggle: $('#speakToggle'), log: $('#log'), composer: $('#composer'), text: $('#text'),
    timers: $('#timers'),
  };

  // Per-device preferences only (no secrets). Safe to fail.
  const prefs = { brain: 'claude', speak: true, wake: false };
  try { Object.assign(prefs, JSON.parse(localStorage.getItem('jarvis-prefs') || '{}')); } catch { /* ignore */ }
  const savePrefs = () => { try { localStorage.setItem('jarvis-prefs', JSON.stringify(prefs)); } catch { /* ignore */ } };

  let serverVoice = false;      // true when OpenAI TTS is configured on the server
  let speaking = false;         // true while JARVIS is talking (ignore own voice)
  let currentAudio = null;
  let listening = null;         // null | 'ptt' | 'wake'
  let recognizer = null;
  let wakeTimer = null;
  let awakeUntil = 0;           // conversation stays open for a few seconds after a reply
  let micNotice = '';

  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

  // ---------- UI state ----------
  function setOrb(mode, label) {
    els.orb.className = 'orb ' + mode;
    els.state.textContent = label;
  }

  function refreshUI() {
    if (speaking) return;
    if (micNotice) { setOrb('idle', micNotice); micNotice = ''; return; }
    if (listening === 'ptt') setOrb('listening', 'Listening');
    else if (listening === 'wake') setOrb('idle', 'Listening for "Jarvis"');
    else setOrb('idle', 'Standing by');
    els.mic.setAttribute('aria-pressed', String(listening === 'ptt'));
    els.mic.textContent = listening === 'ptt' ? 'Stop' : 'Talk';
  }

  function applyPrefs() {
    document.querySelectorAll('[data-brain]').forEach((b) =>
      b.setAttribute('aria-pressed', String(b.dataset.brain === prefs.brain)));
    els.brainLabel.textContent = prefs.brain === 'openai' ? 'CHATGPT' : 'CLAUDE';
    els.speakToggle.checked = prefs.speak;
    els.wake.checked = prefs.wake;
  }

  function showLogin(message) {
    stopEverything();
    els.app.hidden = true;
    els.login.hidden = false;
    els.loginErr.textContent = message || '';
  }

  function showApp() {
    els.login.hidden = true;
    els.app.hidden = false;
  }

  function addMsg(role, text, extras) {
    const div = document.createElement('div');
    div.className = 'msg ' + role;
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = role === 'user' ? 'You' : els.brandName.textContent;
    const body = document.createElement('p');
    body.textContent = text; // textContent only: model output is never treated as HTML
    div.append(who, body);
    if (extras && extras.length) div.append(...extras);
    els.log.append(div);
    els.log.scrollTop = els.log.scrollHeight;
  }

  function linkButton(url) {
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.className = 'btn small link';
    a.textContent = 'Open ' + new URL(url).hostname;
    return a;
  }

  // ---------- networking ----------
  async function api(path, body) {
    const res = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 401 && path !== '/api/login') {
      showLogin('Session expired. Authenticate again.');
      throw new Error('unauthorised');
    }
    return res;
  }

  // ---------- speech out ----------
  function plain(t) {
    return t.replace(/<[^>]+>/g, '').replace(/[*_`#]+/g, '').replace(/\s+/g, ' ').trim();
  }

  function pickVoice() {
    const vs = window.speechSynthesis.getVoices();
    const gb = vs.filter((v) => /^en[-_]GB/i.test(v.lang));
    return gb.find((v) => /male|george|ryan|daniel|arthur/i.test(v.name))
      || gb.find((v) => /google/i.test(v.name))
      || gb[0]
      || vs.find((v) => /^en/i.test(v.lang))
      || null;
  }

  function speakBrowser(text) {
    return new Promise((resolve) => {
      if (!('speechSynthesis' in window)) return resolve();
      const u = new SpeechSynthesisUtterance(text);
      const v = pickVoice();
      if (v) u.voice = v;
      u.lang = v ? v.lang : 'en-GB';
      u.rate = 0.95;
      u.pitch = 0.85;
      u.onend = u.onerror = () => resolve();
      window.speechSynthesis.speak(u);
    });
  }

  function playUrl(url) {
    return new Promise((resolve, reject) => {
      const a = new Audio(url);
      currentAudio = a;
      const done = () => { URL.revokeObjectURL(url); if (currentAudio === a) currentAudio = null; resolve(); };
      a.onended = done;
      a.onerror = done;
      a.play().catch((err) => { done(); reject(err); });
    });
  }

  function stopSpeaking() {
    if (currentAudio) { currentAudio.pause(); currentAudio = null; }
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    speaking = false;
  }

  async function speak(raw) {
    const text = plain(raw);
    if (!text || !prefs.speak) return;
    stopSpeaking();
    speaking = true;
    setOrb('speaking', 'Speaking');
    try {
      if (serverVoice) {
        const r = await api('/api/speak', { text });
        if (r.ok) { await playUrl(URL.createObjectURL(await r.blob())); return; }
      }
    } catch { /* fall through to the browser voice */ }
    try { await speakBrowser(text); } finally { speaking = false; }
  }

  // ---------- speech in ----------
  function scheduleWake() {
    clearTimeout(wakeTimer);
    wakeTimer = setTimeout(() => {
      if (prefs.wake && !recognizer && !els.app.hidden) startListening('wake');
    }, 400);
  }

  function stopRecognizer() {
    clearTimeout(wakeTimer);
    const r = recognizer;
    recognizer = null;
    listening = null;
    if (r) { try { r.abort(); } catch { /* ignore */ } }
  }

  function startListening(mode) {
    if (!SR) {
      micNotice = 'Voice input not supported in this browser. Type instead.';
      refreshUI();
      return false;
    }
    stopRecognizer();
    const rec = new SR();
    rec.lang = 'en-GB';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.continuous = mode === 'wake';

    rec.onresult = (e) => {
      const r = e.results[e.results.length - 1];
      if (r.isFinal && !speaking) handleHeard(r[0].transcript);
    };
    rec.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        micNotice = 'Microphone permission denied.';
        prefs.wake = false;
        els.wake.checked = false;
        savePrefs();
      }
    };
    rec.onend = () => {
      if (recognizer !== rec) return; // superseded or stopped on purpose
      recognizer = null;
      listening = null;
      if (prefs.wake) return scheduleWake();
      refreshUI();
    };

    try {
      rec.start();
    } catch {
      micNotice = 'Could not start the microphone.';
      refreshUI();
      return false;
    }
    recognizer = rec;
    listening = mode;
    refreshUI();
    return true;
  }

  function handleHeard(raw) {
    const t = raw.trim();
    if (!t) return;
    if (listening !== 'wake') return submit(t); // push-to-talk: everything is a command

    const m = t.match(/\bjarvis\b[\s,.:!?-]*/i);
    let cmd;
    if (m) cmd = t.slice(m.index + m[0].length).trim();
    else if (Date.now() < awakeUntil) cmd = t; // follow-up within the open conversation window
    else return;                               // background chatter: ignore

    if (!cmd) {
      awakeUntil = Date.now() + 10000;
      speak('Yes, sir?').then(refreshUI);
      return;
    }
    submit(cmd);
  }

  // ---------- local commands (work instantly, even with no API keys) ----------
  function localCommand(text) {
    const s = text.toLowerCase().replace(/[’']/g, '').replace(/[?.!,]/g, '').trim();
    if (/^(what(s| is)( the)? time|time|current time)( is it| now)?$/.test(s)) {
      return `It is ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}, sir.`;
    }
    if (/^(what(s| is)( the)? date|what day is it|todays date|date)( today)?$/.test(s)) {
      return `Today is ${new Date().toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}.`;
    }
    const t = s.match(/(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b/);
    if (t && /timer|remind/.test(s)) {
      const n = Number(t[1]);
      const unit = t[2][0]; // s, m or h
      const secs = n * (unit === 's' ? 1 : unit === 'm' ? 60 : 3600);
      if (secs > 0 && secs <= 86400) {
        const word = unit === 's' ? 'second' : unit === 'm' ? 'minute' : 'hour';
        const label = `${n} ${word}${n === 1 ? '' : 's'}`;
        startTimer(secs, label);
        return `Timer set for ${label}, sir.`;
      }
    }
    if (/^(clear|reset) (the )?(chat|conversation|log)$/.test(s)) {
      els.log.textContent = '';
      api('/api/clear', {}).catch(() => {});
      return 'Conversation cleared.';
    }
    if (/^(mute|silence|be quiet|voice off)$/.test(s)) {
      setSpeak(false);
      return 'Voice replies muted. Typing only, sir.';
    }
    if (/^(unmute|voice on|talk to me)$/.test(s)) {
      setSpeak(true);
      return 'Voice replies restored.';
    }
    if (/^(stop|stop talking|quiet|shut up|enough)$/.test(s)) {
      stopSpeaking();
      return '';
    }
    return null;
  }

  function setSpeak(on) {
    prefs.speak = on;
    els.speakToggle.checked = on;
    savePrefs();
    if (!on) stopSpeaking();
  }

  // ---------- timers ----------
  function fmt(s) {
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  function notify(msg) {
    try {
      if ('Notification' in window && Notification.permission === 'granted') new Notification('JARVIS', { body: msg });
    } catch { /* ignore */ }
  }

  function startTimer(seconds, label) {
    const name = label || 'timer';
    const endAt = Date.now() + seconds * 1000;
    const row = document.createElement('div');
    row.className = 'timer';
    const title = document.createElement('span');
    title.textContent = name;
    const left = document.createElement('span');
    left.className = 'left';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn small ghost';
    cancel.textContent = 'Cancel';
    row.append(title, left, cancel);
    els.timers.append(row);

    const tick = () => { left.textContent = fmt(Math.max(0, Math.round((endAt - Date.now()) / 1000))); };
    tick();
    const ticker = setInterval(tick, 1000);
    const finish = () => { clearInterval(ticker); clearTimeout(alarm); row.remove(); };
    const alarm = setTimeout(() => {
      finish();
      const msg = `Sir, your ${name} has finished.`;
      addMsg('assistant', msg);
      notify(msg);
      speak(msg).then(refreshUI);
    }, seconds * 1000);
    cancel.addEventListener('click', finish);
  }

  // ---------- main flow ----------
  async function submit(rawText) {
    const text = rawText.slice(0, 4000);
    awakeUntil = Date.now() + 15000;
    addMsg('user', text);

    const local = localCommand(text);
    if (local !== null) {
      if (local) { addMsg('assistant', local); await speak(local); }
      refreshUI();
      return;
    }

    setOrb('thinking', 'Thinking');
    try {
      const r = await api('/api/chat', { message: text, brain: prefs.brain });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || 'Request failed.');
      els.brainLabel.textContent = data.brain === 'openai' ? 'CHATGPT' : 'CLAUDE';
      const extras = (data.actions || []).filter((a) => a.type === 'open_url').map((a) => linkButton(a.url));
      addMsg('assistant', data.reply, extras);
      for (const a of data.actions || []) {
        if (a.type === 'set_timer') startTimer(a.seconds, a.label);
      }
      await speak(data.reply);
    } catch (err) {
      if (err.message !== 'unauthorised') addMsg('assistant', 'I am afraid that did not work, sir: ' + err.message);
    } finally {
      refreshUI();
    }
  }

  // ---------- events ----------
  els.loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    els.loginErr.textContent = '';
    let r;
    try {
      r = await fetch('/api/login', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: els.pw.value }),
      });
    } catch {
      els.loginErr.textContent = 'Cannot reach JARVIS. Check your connection.';
      return;
    }
    if (r.ok) { els.pw.value = ''; boot(); }
    else { els.loginErr.textContent = 'Access denied.'; els.pw.select(); }
  });

  els.logout.addEventListener('click', async () => {
    await fetch('/api/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
    els.log.textContent = '';
    showLogin('Locked.');
  });

  els.composer.addEventListener('submit', (e) => {
    e.preventDefault();
    const t = els.text.value.trim();
    if (!t) return;
    els.text.value = '';
    submit(t);
  });

  els.mic.addEventListener('click', () => {
    if (listening === 'ptt') { stopRecognizer(); refreshUI(); if (prefs.wake) scheduleWake(); return; }
    if (startListening('ptt') === false) return;
  });

  els.wake.addEventListener('change', () => {
    prefs.wake = els.wake.checked;
    savePrefs();
    if (prefs.wake) {
      if (!startListening('wake')) { prefs.wake = false; els.wake.checked = false; savePrefs(); }
    } else {
      stopRecognizer();
      refreshUI();
    }
  });

  els.speakToggle.addEventListener('change', () => setSpeak(els.speakToggle.checked));

  document.querySelectorAll('[data-brain]').forEach((b) => b.addEventListener('click', () => {
    prefs.brain = b.dataset.brain;
    savePrefs();
    applyPrefs();
  }));

  document.querySelectorAll('[data-cmd]').forEach((b) => b.addEventListener('click', () => submit(b.dataset.cmd)));

  function stopEverything() {
    stopRecognizer();
    stopSpeaking();
  }

  // ---------- boot ----------
  async function boot() {
    let s;
    try {
      s = await (await fetch('/api/status', { credentials: 'same-origin' })).json();
    } catch {
      showLogin('Cannot reach JARVIS. Check your connection.');
      return;
    }
    if (!s.authed) return showLogin();
    serverVoice = Boolean(s.voice);
    if (s.assistant) { els.brandName.textContent = s.assistant; document.title = s.assistant; }
    if (prefs.brain === 'claude' && !s.brains.claude && s.brains.openai) prefs.brain = 'openai';
    applyPrefs();
    showApp();
    addMsg('assistant', 'Systems online. How may I help you, sir?');
    refreshUI();
    if (prefs.wake) startListening('wake');
  }

  document.addEventListener('visibilitychange', () => {
    // Phone browsers stop the microphone when the screen locks; re-arm on return.
    if (!document.hidden && prefs.wake && !recognizer && !els.app.hidden) scheduleWake();
  });

  boot();
})();

// JARVIS server: private, password-locked web portal and API.
// Zero npm dependencies. Requires Node 18+.
import http from 'node:http';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ask, speak, brainStatus, extractActions, MAX_HISTORY } from './lib/brain.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

function loadEnv(file) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}
loadEnv(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT) || 3000;
const PASSWORD = process.env.ACCESS_PASSWORD || '';
if (!PASSWORD) {
  console.error('ACCESS_PASSWORD is not set. JARVIS refuses to start without a lock. See .env.example.');
  process.exit(1);
}
const SECRET =
  process.env.SESSION_SECRET ||
  crypto.createHash('sha256').update('jarvis-session:' + PASSWORD).digest('hex');
const SESSION_DAYS = 30;
const COOKIE = 'jarvis_session';

// Single-user assistant: one shared conversation held in server memory.
const history = [];

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    "media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// ---------- auth ----------
const sign = (value) => crypto.createHmac('sha256', SECRET).update(value).digest('hex');

function makeToken() {
  const v = String(Date.now() + SESSION_DAYS * 86400 * 1000);
  return `${v}.${sign(v)}`;
}

function validToken(tok) {
  if (!tok || !tok.includes('.')) return false;
  const [v, sig] = tok.split('.');
  const expected = sign(v);
  if (!sig || sig.length !== expected.length) return false;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false;
  return Number(v) > Date.now();
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

const isAuthed = (req) => validToken(parseCookies(req)[COOKIE]);

function passwordOk(candidate) {
  // Compare fixed-length digests so the check does not leak the password length.
  const a = crypto.createHash('sha256').update(String(candidate || '')).digest();
  const b = crypto.createHash('sha256').update(PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

const isHttps = (req) =>
  req.headers['x-forwarded-proto'] === 'https' || (process.env.PUBLIC_URL || '').startsWith('https');

// ---------- helpers ----------
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('Payload too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJSON(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

// ---------- API ----------
async function handleApi(req, res, url) {
  const p = url.pathname;
  const m = req.method;

  if (m === 'GET' && p === '/api/health') return sendJSON(res, 200, { ok: true });

  if (m === 'GET' && p === '/api/status') {
    return sendJSON(res, 200, { authed: isAuthed(req), ...brainStatus() });
  }

  if (m === 'POST' && p === '/api/login') {
    const { password } = await readBody(req);
    if (!passwordOk(password)) {
      await new Promise((r) => setTimeout(r, 1200)); // slow down guessing
      return sendJSON(res, 401, { error: 'Access denied.' });
    }
    const secure = isHttps(req) ? '; Secure' : '';
    res.setHeader(
      'set-cookie',
      `${COOKIE}=${makeToken()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${secure}`,
    );
    return sendJSON(res, 200, { ok: true });
  }

  if (m === 'POST' && p === '/api/logout') {
    res.setHeader('set-cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    return sendJSON(res, 200, { ok: true });
  }

  // Everything below requires a valid session.
  if (!isAuthed(req)) return sendJSON(res, 401, { error: 'Not signed in.' });

  if (m === 'POST' && p === '/api/chat') {
    const body = await readBody(req);
    const text = String(body.message || '').trim().slice(0, 4000);
    if (!text) return sendJSON(res, 400, { error: 'Empty message.' });

    history.push({ role: 'user', content: text });
    while (history.length > MAX_HISTORY) history.splice(0, 2);

    try {
      const { reply, actions, brain } = await ask(body.brain, history);
      history.push({ role: 'assistant', content: reply });
      return sendJSON(res, 200, { reply, actions, brain });
    } catch (err) {
      history.pop(); // drop the unanswered user turn so history stays valid
      throw err;
    }
  }

  if (m === 'POST' && p === '/api/clear') {
    history.length = 0;
    return sendJSON(res, 200, { ok: true });
  }

  if (m === 'POST' && p === '/api/speak') {
    const body = await readBody(req);
    const text = extractActions(String(body.text || '')).reply.slice(0, 4000);
    if (!text) return sendJSON(res, 400, { error: 'Nothing to say.' });
    const audio = await speak(text);
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'no-store' });
    return res.end(audio);
  }

  return sendJSON(res, 404, { error: 'Unknown endpoint.' });
}

// ---------- static files ----------
async function serveStatic(res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  try {
    const data = await readFile(file);
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return await serveStatic(res, url);
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error('[jarvis]', err.message);
    if (!res.headersSent) {
      sendJSON(res, status, { error: status === 500 ? 'Internal error.' : err.message });
    }
  }
});

server.listen(PORT, () => {
  console.log(`JARVIS online at http://localhost:${PORT}`);
  console.log('Claude:', process.env.ANTHROPIC_API_KEY ? 'ready' : 'no key', '| ChatGPT:', process.env.OPENAI_API_KEY ? 'ready' : 'no key');
});

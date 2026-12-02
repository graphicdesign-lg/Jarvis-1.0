// Brain adapters: Claude (Anthropic) and ChatGPT (OpenAI), plus text-to-speech.
// All API keys stay on the server. The browser never sees them.

export const MAX_HISTORY = 40; // must be even: history is trimmed in user/assistant pairs

const ASSISTANT = process.env.ASSISTANT_NAME || 'JARVIS';
const TITLE = process.env.USER_TITLE || 'sir';
const TZ = process.env.TIMEZONE || 'Africa/Johannesburg';
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o';
const TTS_MODEL = process.env.OPENAI_TTS_MODEL || 'gpt-4o-mini-tts';
const TTS_VOICE = process.env.OPENAI_VOICE || 'onyx';
const TTS_STYLE =
  'Speak as a calm, dignified British AI butler: measured pace, dry warmth, precise diction.';

const hasClaude = () => Boolean(process.env.ANTHROPIC_API_KEY);
const hasOpenAI = () => Boolean(process.env.OPENAI_API_KEY);

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

export function brainStatus() {
  return {
    assistant: ASSISTANT,
    brains: { claude: hasClaude(), openai: hasOpenAI() },
    voice: hasOpenAI(),
  };
}

function systemPrompt() {
  const now = new Date().toLocaleString('en-ZA', {
    timeZone: TZ,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `You are ${ASSISTANT}, a personal AI assistant for one user. Your manner is modelled on the calm, witty, highly capable British AI butler of the Iron Man films. Address the user as "${TITLE}" now and then, not in every sentence.

Style: concise and precise. Replies are often read aloud, so use short, speakable sentences. No markdown, no bullet symbols, no emojis unless asked. Dry wit is welcome; never sarcasm at the user's expense.

Current local time: ${now} (${TZ}).

Device actions: only when the user clearly asks you to open a website, set a timer or give a link, add one action tag at the very end of your reply, in exactly this form:
<action>{"type":"open_url","url":"https://example.com"}</action>
<action>{"type":"set_timer","seconds":300,"label":"tea"}</action>
Never add actions the user did not ask for. You cannot read the user's files, email, calendar or accounts. Say so plainly if asked.`;
}

// Pull <action> tags out of the reply and validate them. Anything unknown is dropped.
export function extractActions(text) {
  const actions = [];
  const reply = text.replace(/<action>([\s\S]*?)<\/action>/g, (_, body) => {
    try {
      const a = JSON.parse(body.trim());
      if (a.type === 'open_url' && /^https?:\/\/[^\s]+$/.test(a.url)) {
        actions.push({ type: 'open_url', url: a.url });
      } else if (a.type === 'set_timer') {
        const seconds = Math.round(Number(a.seconds));
        if (seconds > 0 && seconds <= 86400) {
          actions.push({ type: 'set_timer', seconds, label: String(a.label || '').slice(0, 60) });
        }
      }
    } catch {
      /* malformed tag: ignore */
    }
    return '';
  });
  return { reply: reply.replace(/\n{3,}/g, '\n\n').trim(), actions };
}

async function callClaude(history) {
  if (!hasClaude()) throw httpError(503, 'Claude is not configured (ANTHROPIC_API_KEY missing).');
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 1024,
      system: systemPrompt(),
      messages: history,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw httpError(502, `Claude error: ${data.error?.message || res.status}`);
  return data.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
}

async function callOpenAI(history) {
  if (!hasOpenAI()) throw httpError(503, 'ChatGPT is not configured (OPENAI_API_KEY missing).');
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: OPENAI_MODEL,
      max_completion_tokens: 1024,
      messages: [{ role: 'system', content: systemPrompt() }, ...history],
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw httpError(502, `ChatGPT error: ${data.error?.message || res.status}`);
  return data.choices?.[0]?.message?.content || '';
}

// history: [{role:'user'|'assistant', content}], always starting with a user turn.
export async function ask(requested, history) {
  let which = requested === 'openai' ? 'openai' : 'claude';
  if (which === 'claude' && !hasClaude() && hasOpenAI()) which = 'openai';
  if (which === 'openai' && !hasOpenAI() && hasClaude()) which = 'claude';
  const raw = which === 'openai' ? await callOpenAI(history) : await callClaude(history);
  const { reply, actions } = extractActions(raw);
  return { reply: reply || 'Nothing further to add, sir.', actions, brain: which };
}

// Text to speech via OpenAI. Returns an MP3 buffer.
export async function speak(text) {
  if (!hasOpenAI()) throw httpError(501, 'Server voice is not configured.');
  const res = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
    },
    body: JSON.stringify({
      model: TTS_MODEL,
      voice: TTS_VOICE,
      input: text.slice(0, 4000),
      instructions: TTS_STYLE,
      response_format: 'mp3',
    }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw httpError(502, `Voice error: ${data.error?.message || res.status}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

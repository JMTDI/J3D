// AI calls go through the J3D server so "localhost" means the computer running the model, also when the
// app is open on an iPad. Any OpenAI-compatible endpoint works.
export async function aiFetch({ url, key }, path, body, { method = 'POST', timeout = 300000, signal } = {}) {
  const res = await fetch('/api/ai', {
    method: 'POST', signal: signal || AbortSignal.timeout(timeout),
    body: JSON.stringify({ url, key, path, method, body }),
  });
  return res;
}

// localhost, private and Tailscale addresses, and names that only work on a home network (ai.local, nas)
export function isLocal(url) {
  let host;
  try { host = new URL(url).hostname; } catch { return false; }
  return /^(localhost$|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\[::1\]|\[f[cde])/.test(host)
    || /\.(local|lan|internal|home\.arpa|ts\.net)$/.test(host) || /^[a-z0-9-]*[a-z][a-z0-9-]*$/.test(host);
}

// Thinking is switched off on local models (llama.cpp / Qwen style servers): it only slows the answer down
// and can use up the whole reply limit before anything is written.
async function complete(ai, body, signal) {
  if (!isLocal(ai.url)) return aiFetch(ai, '/chat/completions', body, { signal });
  const res = await aiFetch(ai, '/chat/completions', { ...body, chat_template_kwargs: { enable_thinking: false } }, { signal });
  return res.status === 400 ? aiFetch(ai, '/chat/completions', body, { signal }) : res;
}

export async function aiChat(ai, messages, { temperature = 0.3 } = {}) {
  const res = await complete(ai, { ...(ai.model ? { model: ai.model } : {}), temperature, messages });
  if (!res.ok) throw new Error(`AI request failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).choices?.[0]?.message?.content ?? '';
}

// Streams the reply so the caller can show progress and stop it.
export async function aiChatStream(ai, messages, { temperature = 0.2, maxTokens = 8000, signal, onProgress } = {}) {
  const res = await complete(ai, { ...(ai.model ? { model: ai.model } : {}), temperature, max_tokens: maxTokens, messages, stream: true }, signal);
  if (!res.ok) {
    let msg = await res.text();
    try { msg = JSON.parse(msg).error?.message || JSON.parse(msg).error || msg; } catch { /* plain text */ }
    throw new Error(`${res.status === 502 ? '' : `AI request failed (${res.status}): `}${String(msg).slice(0, 240)}`);
  }
  if (!/event-stream/.test(res.headers.get('content-type') || '')) return (await res.json()).choices?.[0]?.message?.content ?? '';
  const dec = new TextDecoder();
  let buf = '', text = '', reasoning = 0, finish = '';
  // Safari before 27 can't `for await` a response body, so read it by hand
  const reader = res.body.getReader();
  for (;;) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith('data:') || line.includes('[DONE]')) continue;
      try {
        const choice = JSON.parse(line.slice(5)).choices?.[0], d = choice?.delta || {};
        finish = choice?.finish_reason || finish;
        if (d.content) text += d.content;
        else if (d.reasoning_content || d.reasoning) reasoning++;
        onProgress?.({ chars: text.length, thinking: reasoning });
      } catch { /* partial line */ }
    }
  }
  if (!text.trim() && reasoning && finish === 'length') throw new Error('the model returned an empty answer: it used its whole reply limit thinking. Turn thinking off on the AI server, or pick another model');
  return text;
}

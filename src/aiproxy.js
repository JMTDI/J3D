// AI calls go through the J3D server so "localhost" means the computer running the model, also when the
// app is open on an iPad. Any OpenAI-compatible endpoint works.
export async function aiFetch({ url, key }, path, body, { method = 'POST', timeout = 300000, signal } = {}) {
  const res = await fetch('/api/ai', {
    method: 'POST', signal: signal || AbortSignal.timeout(timeout),
    body: JSON.stringify({ url, key, path, method, body }),
  });
  return res;
}

export async function aiChat(ai, messages, { temperature = 0.3 } = {}) {
  const res = await aiFetch(ai, '/chat/completions', { ...(ai.model ? { model: ai.model } : {}), temperature, messages });
  if (!res.ok) throw new Error(`AI request failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).choices?.[0]?.message?.content ?? '';
}

const isLocal = u => /^https?:\/\/(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1)/i.test(u || '');

// Streams the reply so the caller can show progress and stop it. Thinking is switched off on local models
// (llama.cpp / Qwen style servers), where it only slows the answer down.
export async function aiChatStream(ai, messages, { temperature = 0.2, maxTokens = 3000, signal, onProgress } = {}) {
  const base = { ...(ai.model ? { model: ai.model } : {}), temperature, max_tokens: maxTokens, messages, stream: true };
  let res = await aiFetch(ai, '/chat/completions', isLocal(ai.url) ? { ...base, chat_template_kwargs: { enable_thinking: false } } : base, { signal });
  if (res.status === 400 && isLocal(ai.url)) res = await aiFetch(ai, '/chat/completions', base, { signal });
  if (!res.ok) {
    let msg = await res.text();
    try { msg = JSON.parse(msg).error?.message || JSON.parse(msg).error || msg; } catch { /* plain text */ }
    throw new Error(`${res.status === 502 ? '' : `AI request failed (${res.status}): `}${String(msg).slice(0, 240)}`);
  }
  if (!/event-stream/.test(res.headers.get('content-type') || '')) return (await res.json()).choices?.[0]?.message?.content ?? '';
  const dec = new TextDecoder();
  let buf = '', text = '', reasoning = 0;
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith('data:') || line.includes('[DONE]')) continue;
      try {
        const d = JSON.parse(line.slice(5)).choices?.[0]?.delta || {};
        if (d.content) text += d.content;
        else if (d.reasoning_content || d.reasoning) reasoning++;
        onProgress?.({ chars: text.length, thinking: reasoning });
      } catch { /* partial line */ }
    }
  }
  return text;
}

// AI calls go through the J3D server so "localhost" means the computer running the model, also when the
// app is open on an iPad. Any OpenAI-compatible endpoint works.
export async function aiFetch({ url, key }, path, body, { method = 'POST', timeout = 300000 } = {}) {
  const res = await fetch('/api/ai', {
    method: 'POST', signal: AbortSignal.timeout(timeout),
    body: JSON.stringify({ url, key, path, method, body }),
  });
  return res;
}

export async function aiChat(ai, messages, { temperature = 0.3 } = {}) {
  const res = await aiFetch(ai, '/chat/completions', { ...(ai.model ? { model: ai.model } : {}), temperature, messages });
  if (!res.ok) throw new Error(`AI request failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return (await res.json()).choices?.[0]?.message?.content ?? '';
}

// Web search through the J3D server (Serper / SearXNG / Brave / DuckDuckGo), shared by the chat panels.
export async function webSearch(q, n = 5) {
  const key = document.getElementById('search-key')?.value.trim();
  let res;
  try { res = await fetch(`/api/search?q=${encodeURIComponent(q)}&n=${n}`, { headers: key ? { 'X-Serper-Key': key } : {} }); }
  catch (e) { throw new Error('could not reach the J3D server (' + e.message + ')'); }
  let out;
  try { out = await res.json(); } catch { throw new Error(`the J3D server has no search endpoint (HTTP ${res.status})`); }
  if (out.error) throw new Error(out.error);
  return out;
}

// Like webSearch, but the server opens the pages (and any links given) and returns what they say.
export async function webRead(topic, links, signal) {
  const key = document.getElementById('search-key')?.value.trim();
  const params = new URLSearchParams([['q', topic], ...links.map(l => ['url', l])]);
  const res = await fetch('/api/lookup?' + params, { headers: key ? { 'X-Serper-Key': key } : {}, signal });
  const out = await res.json().catch(() => ({ error: `the J3D server could not read the web (HTTP ${res.status})` }));
  if (out.error) throw new Error(out.error);
  return out;
}

// A collapsible, numbered list of the pages an answer was based on.
export function sourceList(sources) {
  const box = document.createElement('details'), head = document.createElement('summary'), list = document.createElement('ol');
  box.className = 'aip-sources';
  head.textContent = `Sources (${sources.length})`;
  for (const s of sources) {
    const li = document.createElement('li'), a = document.createElement('a');
    a.textContent = `${s.title} — ${new URL(s.url).hostname}`;
    if (/^https?:\/\//i.test(s.url)) a.href = s.url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    li.append(a, s.read ? '' : ' (search summary only)');
    list.append(li);
  }
  box.append(head, list);
  return box;
}

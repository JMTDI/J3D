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

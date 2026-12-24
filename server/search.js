// Web search for the AI chat. Provider is picked from the environment:
//   SEARXNG_URL   a SearXNG instance (JSON format enabled), e.g. http://localhost:8888
//   SERPER_API_KEY serper.dev (Google results) — takes priority when set
//   BRAVE_API_KEY Brave Search API key
//   (neither)     DuckDuckGo's HTML endpoint, no key needed
// Keys can live in a git-ignored .env file next to package.json
try { process.loadEnvFile(); } catch { /* no .env */ }

const UA = 'Mozilla/5.0 (X11; Linux x86_64) J3D/1.0';
const strip = s => s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();

export const provider = key => (key || process.env.SERPER_API_KEY ? 'serper' : process.env.SEARXNG_URL ? 'searxng' : process.env.BRAVE_API_KEY ? 'brave' : 'duckduckgo');

async function get(url, headers = {}) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error(`search provider answered ${r.status}`);
  return r;
}

export async function search(q, n = 5, serperKey = '') {
  const p = provider(serperKey), enc = encodeURIComponent(q);
  let results;
  if (p === 'serper') {
    const r = await fetch('https://google.serper.dev/search', {
      method: 'POST',
      headers: { 'X-API-KEY': serperKey || process.env.SERPER_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ q, num: n }),
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) {
      const detail = (await r.text().catch(() => '')).slice(0, 160);
      throw new Error(`Serper answered ${r.status}${r.status === 401 || r.status === 403 ? ' (check the API key)' : ''}${detail ? ': ' + detail : ''}`);
    }
    results = ((await r.json()).organic || []).map(x => ({ title: x.title, url: x.link, snippet: x.snippet || '' }));
  } else if (p === 'searxng') {
    const j = await (await get(`${process.env.SEARXNG_URL.replace(/\/$/, '')}/search?format=json&q=${enc}`)).json();
    results = (j.results || []).map(r => ({ title: r.title, url: r.url, snippet: r.content || '' }));
  } else if (p === 'brave') {
    const j = await (await get(`https://api.search.brave.com/res/v1/web/search?count=${n}&q=${enc}`, { 'X-Subscription-Token': process.env.BRAVE_API_KEY, Accept: 'application/json' })).json();
    results = (j.web?.results || []).map(r => ({ title: strip(r.title), url: r.url, snippet: strip(r.description || '') }));
  } else {
    const html = await (await get(`https://html.duckduckgo.com/html/?q=${enc}`)).text();
    if (/anomaly|captcha/i.test(html) && !/result__a/.test(html)) throw new Error('DuckDuckGo is blocking automated searches from this machine; set SEARXNG_URL or BRAVE_API_KEY before starting the server');
    results = [];
    // a result's snippet is looked for only up to the next result
    const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>(?:(?:(?!class="result__a")[\s\S])*?class="result__snippet"[^>]*>([\s\S]*?)<\/a>)?/g;
    for (let m; (m = re.exec(html)) && results.length < n;) {
      let url = m[1].replace(/&amp;/g, '&');
      const u = /[?&]uddg=([^&]+)/.exec(url);
      if (u) url = decodeURIComponent(u[1]); else if (url.startsWith('//')) url = 'https:' + url;
      results.push({ title: strip(m[2]), url, snippet: strip(m[3] || '') });
    }
  }
  return { provider: p, results: results.filter(r => /^https?:/.test(r.url)).slice(0, n) };
}

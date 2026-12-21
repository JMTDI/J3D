// Model library: search other providers and fetch printable files for the scene.
//   thingiverse  official API, needs a free app token (https://www.thingiverse.com/developers)
//   printables   unofficial GraphQL API; may be blocked by Cloudflare from some networks
//   url          any direct link to an STL / 3MF / OBJ file
const UA = 'Mozilla/5.0 (X11; Linux x86_64) J3D/1.0';
const MAX = 120 * 1024 * 1024;
const PRIVATE = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|0\.|\[?::1\]?$|.*\.local$)/i;

async function get(url, headers = {}, init = {}) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(20000), ...init });
  if (!r.ok) {
    const body = (await r.text().catch(() => '')).slice(0, 120);
    if (/Cloudflare|Attention Required/i.test(body) || r.status === 403 && /cloudflare/i.test(r.headers.get('server') || '')) throw new Error('the provider blocked this connection (Cloudflare)');
    throw new Error(`provider answered ${r.status}${r.status === 401 || r.status === 403 ? ' (check the token)' : ''}`);
  }
  return r;
}

export const providers = [
  { id: 'thingiverse', name: 'Thingiverse', needsToken: true },
  { id: 'printables', name: 'Printables (search only)', needsToken: false },
];

async function thingiverseSearch(q, page, token) {
  if (!token) throw new Error('add your Thingiverse app token in Settings → Model library');
  const j = await (await get(`https://api.thingiverse.com/search/${encodeURIComponent(q)}?type=things&per_page=18&page=${page}`, { Authorization: `Bearer ${token}` })).json();
  return (j.hits || []).map(t => ({ provider: 'thingiverse', id: String(t.id), name: t.name, thumb: t.thumbnail || t.preview_image, author: t.creator?.name, url: t.public_url, likes: t.like_count }));
}

async function thingiverseFiles(id, token) {
  const j = await (await get(`https://api.thingiverse.com/things/${encodeURIComponent(id)}/files`, { Authorization: `Bearer ${token}` })).json();
  return (Array.isArray(j) ? j : []).filter(f => /\.(stl|3mf|obj)$/i.test(f.name)).map(f => ({ name: f.name, size: f.size, url: f.direct_url || f.download_url }));
}

const GQL = 'https://api.printables.com/graphql/';
async function gql(query, variables) {
  const r = await get(GQL, { 'Content-Type': 'application/json', Origin: 'https://www.printables.com' }, { method: 'POST', body: JSON.stringify({ query, variables }) });
  const j = await r.json();
  if (j.errors?.length) throw new Error('Printables: ' + j.errors[0].message);
  return j.data;
}

async function printablesSearch(q, page) {
  const d = await gql(`query S($q: String!, $o: Int) { result: searchPrints2(query: $q, printType: print, limit: 18, offset: $o) { items { id name slug likesCount image { filePath } user { publicUsername } } } }`, { q, o: (page - 1) * 18 });
  return (d.result?.items || []).map(t => ({ provider: 'printables', id: String(t.id), name: t.name, thumb: t.image?.filePath && 'https://media.printables.com/' + t.image.filePath, author: t.user?.publicUsername, url: `https://www.printables.com/model/${t.id}-${t.slug}`, likes: t.likesCount }));
}

// Printables protects its download links with a Turnstile check, so files are listed but must be downloaded in a browser.
async function printablesFiles(id) {
  const d = await gql(`query M($id: ID!) { print(id: $id) { stls { id name fileSize } } }`, { id });
  return (d.print?.stls || []).filter(f => /\.(stl|3mf|obj)$/i.test(f.name)).map(f => ({ name: f.name, size: f.fileSize, manual: true }));
}

export async function search(provider, q, page = 1, token = '') {
  if (provider === 'thingiverse') return thingiverseSearch(q, page, token);
  if (provider === 'printables') return printablesSearch(q, page);
  throw new Error('unknown provider');
}

export async function files(provider, id, token = '') {
  if (provider === 'thingiverse') return thingiverseFiles(id, token);
  if (provider === 'printables') return printablesFiles(id);
  throw new Error('unknown provider');
}

// Downloads a model file server-side (browsers can't: no CORS). Public https hosts only.
export async function download(url, token = '') {
  const u = new URL(url);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('only http(s) links are allowed');
  if (PRIVATE.test(u.hostname)) throw new Error('local addresses are not allowed');
  const h = token && /thingiverse\.com$/i.test(u.hostname) ? { Authorization: `Bearer ${token}` } : {};
  const r = await get(url, h, { redirect: 'follow' });
  if (Number(r.headers.get('content-length')) > MAX) throw new Error('file is too large (over 120 MB)');
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX) throw new Error('file is too large (over 120 MB)');
  return { buf, name: decodeURIComponent(u.pathname.split('/').pop() || 'model') };
}

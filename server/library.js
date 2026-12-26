// Model library: search other providers and fetch printable files for the scene.
//   thingiverse  official API, needs a free app token (https://www.thingiverse.com/developers)
//   printables   unofficial GraphQL API for search and file lists; the files come straight from Printables' public CDN
//   makerworld   public search; downloads need the user's login token
//   myminifactory  official API, needs a free API key (https://www.myminifactory.com/settings/developer)
//   cults3d      official GraphQL API, needs your username and a free API key; search only, it never hands out files
//   url          any direct link to an STL / 3MF / OBJ file
import { publicFetch, publicUrl } from './research.js';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) J3D/1.0';
const MAX = 120 * 1024 * 1024;
const MODEL = /\.(stl|3mf|obj|step|stp|iges|igs|brep|fcstd)$/i;
const CADFILE = /\.(step|stp|iges|igs|brep|fcstd)$/i;

async function get(url, headers = {}, init = {}, open = fetch) {
  const r = await open(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(20000), ...init });
  if (!r.ok && !(init.redirect === 'manual' && r.status >= 300 && r.status < 400)) {
    const body = (await r.text().catch(() => '')).slice(0, 120);
    if (/Cloudflare|Attention Required/i.test(body) || r.status === 403 && /cloudflare/i.test(r.headers.get('server') || '')) throw new Error('the provider blocked this connection (Cloudflare)');
    throw new Error(`provider answered ${r.status}${r.status === 401 || r.status === 403 ? ' (check the token)' : ''}`);
  }
  return r;
}

export const providers = [
  { id: 'printables', name: 'Printables', needsToken: false },
  { id: 'makerworld', name: 'MakerWorld', needsToken: false },
  { id: 'thingiverse', name: 'Thingiverse', needsToken: true },
  { id: 'cults3d', name: 'Cults3D', needsToken: true },
  { id: 'myminifactory', name: 'MyMiniFactory', needsToken: true },
];

async function thingiverseSearch(q, page, token) {
  if (!token) throw new Error('add your Thingiverse app token in Settings → Model library');
  const j = await (await get(`https://api.thingiverse.com/search/${encodeURIComponent(q)}?type=things&per_page=18&page=${page}`, { Authorization: `Bearer ${token}` })).json();
  return (j.hits || []).map(t => ({ provider: 'thingiverse', id: String(t.id), name: t.name, thumb: t.thumbnail || t.preview_image, author: t.creator?.name, url: t.public_url, likes: t.like_count }));
}

async function thingiverseFiles(id, token) {
  const j = await (await get(`https://api.thingiverse.com/things/${encodeURIComponent(id)}/files`, { Authorization: `Bearer ${token}` })).json();
  return (Array.isArray(j) ? j : []).filter(f => MODEL.test(f.name)).map(f => ({ name: f.name, size: f.size, url: f.direct_url || f.download_url }));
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

// Printables' download API currently refuses anonymous requests, but older models keep their files on a public CDN in the
// same folder as the preview image (.../stls/<id>_<uuid>/name_preview.png -> name.stl). Newer models use hashed names with
// no way to find the file, so those fall back to the download API (works from some networks) and then to a manual download.
const PCDN = 'https://files.printables.com/';
async function printablesLink(printId, f) {
  const m = f.filePreviewPath?.match(/^(.*\/stls\/[^/]+\/)(.+)_preview\.[a-z]+$/i);
  if (m) {
    const ext = f.name.split('.').pop().toLowerCase();
    for (const e of new Set(CADFILE.test(f.name) ? [ext] : [ext, 'stl'])) {
      const u = PCDN + m[1] + m[2] + '.' + e;
      const r = await fetch(u, { method: 'HEAD', headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(8000) }).catch(() => null);
      if (r?.ok) return u;
    }
  }
  try {
    const d = await gql(`mutation G($id: ID!, $pid: ID!, $ft: DownloadFileTypeEnum!) { getDownloadLink(id: $id, printId: $pid, fileType: $ft, source: model_detail) { ok output { link } } }`, { id: f.id, pid: printId, ft: f.other ? 'other' : f.name.toLowerCase().endsWith('.3mf') ? 'pack' : 'stl' });
    if (d.getDownloadLink?.ok && d.getDownloadLink.output?.link) return d.getDownloadLink.output.link;
  } catch { /* manual */ }
  return '';
}
async function printablesFiles(id) {
  const d = await gql(`query M($id: ID!) { print(id: $id) { stls { id name fileSize filePreviewPath } otherFiles { id name fileSize } } }`, { id });
  const list = [...(d.print?.stls || []), ...(d.print?.otherFiles || []).map(f => ({ ...f, other: true }))].filter(f => MODEL.test(f.name));
  return Promise.all(list.map(async f => {
    const url = await printablesLink(id, f);
    return url ? { name: f.name, size: f.fileSize, url } : { name: f.name, size: f.fileSize, manual: true };
  }));
}

const MW = 'https://makerworld.com/api/v1';
const mwHeaders = token => ({ Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) });

async function makerworldSearch(q, page) {
  const j = await (await get(`${MW}/search-service/select/design2?keyword=${encodeURIComponent(q)}&limit=18&offset=${(page - 1) * 18}`, mwHeaders())).json();
  return (j.hits || []).filter(t => !t.nsfw).map(t => ({ provider: 'makerworld', id: String(t.id), name: t.title, thumb: t.cover, author: t.designCreator?.name, url: `https://makerworld.com/models/${t.id}-${t.slug}`, likes: t.likeCount, license: t.license }));
}

// MakerWorld only serves downloads to logged-in users. With a session token we ask for the 3MF link; without one the files are listed for manual download.
async function makerworldFiles(id, token) {
  const d = await (await get(`${MW}/design-service/design/${encodeURIComponent(id)}`, mwHeaders())).json();
  const out = [];
  for (const i of d.instances || []) {
    const name = `${i.title || d.title} (plate ${i.id}).3mf`;
    let url;
    if (token) {
      try {
        const r = await (await get(`${MW}/design-service/instance/${i.id}/f3mf?type=download`, mwHeaders(token))).json();
        url = r.url || r.data?.url;
      } catch { /* fall back to manual */ }
    }
    out.push(url ? { name, url } : { name, manual: true });
  }
  return out;
}

const MMF = 'https://www.myminifactory.com/api/v2';
async function mmfSearch(q, page, key) {
  if (!key) throw new Error('add your MyMiniFactory API key in Settings → Model library');
  const j = await (await get(`${MMF}/search?q=${encodeURIComponent(q)}&page=${page}&per_page=18&key=${encodeURIComponent(key)}`)).json();
  return (j.items || []).map(t => ({ provider: 'myminifactory', id: String(t.id), name: t.name, thumb: t.images?.[0]?.thumbnail?.url || t.images?.[0]?.original?.url, author: t.designer?.name || t.designer?.username, url: t.url, likes: t.likes }));
}
async function mmfFiles(id, key) {
  const j = await (await get(`${MMF}/objects/${encodeURIComponent(id)}?key=${encodeURIComponent(key)}`)).json();
  return (j.files?.items || []).filter(f => MODEL.test(f.filename || '')).map(f => ({ name: f.filename, size: f.size, url: f.download_url }));
}

// `auth` is base64 of "username:api key"
async function cultsSearch(q, page, auth) {
  if (!auth) throw new Error('add your Cults3D username and API key in Settings → Model library');
  const query = 'query S($q: String!, $o: Int) { creationsSearchBatch(query: $q, limit: 18, offset: $o) { results { name(locale: EN) url(locale: EN) illustrationImageUrl likesCount creator { nick } } } }';
  const r = await get('https://cults3d.com/graphql', { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json', Accept: 'application/json' }, { method: 'POST', body: JSON.stringify({ query, variables: { q, o: (page - 1) * 18 } }) });
  const j = await r.json();
  if (j.errors?.length) throw new Error('Cults3D: ' + j.errors[0].message);
  return (j.data?.creationsSearchBatch?.results || []).filter(t => /^https:\/\/cults3d\.com\//.test(t.url))
    .map(t => ({ provider: 'cults3d', id: t.url.split('/').pop(), name: t.name, thumb: t.illustrationImageUrl, author: t.creator?.nick, url: t.url, likes: t.likesCount }));
}

export async function search(provider, q, page = 1, tokens = {}) {
  if (provider === 'cults3d') return cultsSearch(q, page, tokens.cults3d);
  if (provider === 'thingiverse') return thingiverseSearch(q, page, tokens.thingiverse);
  if (provider === 'makerworld') return makerworldSearch(q, page);
  if (provider === 'printables') return printablesSearch(q, page);
  if (provider === 'myminifactory') return mmfSearch(q, page, tokens.myminifactory);
  throw new Error('unknown provider');
}

// Searches every provider that can be used right now (those needing a token are skipped when it's missing) and
// interleaves the results, so no single site fills the page. Failures are reported per provider, not fatal.
export async function searchAll(q, page = 1, tokens = {}) {
  const ids = providers.filter(p => !p.needsToken || tokens[p.id]).map(p => p.id);
  const settled = await Promise.allSettled(ids.map(id => search(id, q, page, tokens)));
  const lists = [], errors = [];
  settled.forEach((r, i) => (r.status === 'fulfilled' ? lists.push(r.value) : errors.push({ provider: ids[i], error: r.reason?.message || String(r.reason) })));
  const items = [];
  for (let i = 0; lists.some(l => i < l.length); i++) for (const l of lists) if (i < l.length) items.push(l[i]);
  return { items, errors, skipped: providers.filter(p => p.needsToken && !tokens[p.id]).map(p => p.id) };
}

export async function files(provider, id, tokens = {}) {
  if (provider === 'thingiverse') return thingiverseFiles(id, tokens.thingiverse);
  if (provider === 'makerworld') return makerworldFiles(id, tokens.makerworld);
  if (provider === 'printables') return printablesFiles(id);
  if (provider === 'myminifactory') return mmfFiles(id, tokens.myminifactory);
  throw new Error('unknown provider');
}

// A redirect often ends at an address with no file name (GitHub release assets), so the extension has to come from
// the server's suggestion or from an earlier link in the chain.
function fileName(disposition, chain) {
  const given = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1] || /filename="?([^";]+)"?/i.exec(disposition)?.[1];
  const names = [given, ...chain.map(u => u.pathname.split('/').pop()).reverse()].filter(Boolean).map(n => {
    try { return decodeURIComponent(n); } catch { return n; }
  });
  return names.find(n => MODEL.test(n)) || names.at(-1) || 'model';
}

// Downloads a model file server-side (browsers can't: no CORS). Public hosts only, checked again on every redirect.
export async function download(url, tokens = {}) {
  let u = new URL(url);
  const chain = [u];
  // one deadline for the whole download: large files take far longer than an API call
  const signal = AbortSignal.timeout(300000);
  const on = site => new RegExp(`(^|\\.)${site}\\.com$`, 'i').test(u.hostname);
  for (let hop = 0; hop < 6; hop++) {
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('only http(s) links are allowed');
    if (!await publicUrl(u.href)) throw new Error('local addresses are not allowed');
    const target = new URL(u);
    if (on('myminifactory') && tokens.myminifactory && !target.searchParams.has('key')) target.searchParams.set('key', tokens.myminifactory);
    const h = tokens.thingiverse && on('thingiverse') ? { Authorization: `Bearer ${tokens.thingiverse}` } : {};
    const r = await get(target.href, h, { redirect: 'manual', signal }, publicFetch);
    const next = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && next) {
      await r.body?.cancel();
      u = new URL(next, u);
      chain.push(u);
      continue;
    }
    if (Number(r.headers.get('content-length')) > MAX) throw new Error('file is too large (over 120 MB)');
    const chunks = [];
    let size = 0;
    for await (const c of r.body) {
      if ((size += c.length) > MAX) throw new Error('file is too large (over 120 MB)');
      chunks.push(c);
    }
    return { buf: Buffer.concat(chunks), name: fileName(r.headers.get('content-disposition') || '', chain) };
  }
  throw new Error('too many redirects');
}

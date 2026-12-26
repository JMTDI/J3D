// Looks things up for the AI (print settings for a filament, sizes of a part): several web searches, then reads
// the best pages (including PDFs) and keeps the lines that matter.
import { execFile } from 'node:child_process';
import { lookup as resolveHost } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { pipeline, Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { search } from './search.js';
import { materialOf } from '../src/aiprofile-rules.js';
import { printerOf } from '../src/printers.js';
import { use } from './catalog.js';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) J3D/1.0';
const MAX_BYTES = 6e6, PAGES = 12, PER_PAGE = 1800, TOTAL = 16000;
const SKIP = /(^|\.)(youtube|youtu|facebook|instagram|tiktok|pinterest|aliexpress|ebay|amazon)\./i;
const SETTING = /nozzle|hot ?end|extru|bed |build ?plate|platform|temperature|°\s?c|mm\/s|mm³|mm3|volumetric|flow (rate|ratio)|retract|pressure advance|k[- ]factor|fan|cooling|dry(ing)?\b/i;
const MEASURE = /\d\s*(mm|cm|inch(es)?|")(\b|\s|$)|diameter|dimension|thickness|length|width|height|thread|\b[io]\.?d\.?\b|⌀|ø/i;

const local = new BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]]) local.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) local.addSubnet(a, p, 'ipv6');

// Search results are outside input: never follow one into this machine or the local network. Returns the addresses
// behind `url` if every one of them is public, else null.
async function publicAddresses(url) {
  const u = new URL(url);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const found = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolveHost(host, { all: true });
  return found.length && found.every(a => !local.check(a.address, a.address.includes(':') ? 'ipv6' : 'ipv4')) ? found : null;
}
export const publicUrl = async url => !!await publicAddresses(url);

const DECODE = new Map([['gzip', createGunzip], ['x-gzip', createGunzip], ['deflate', createInflate], ['br', createBrotliDecompress]]);

// fetch() for such a link. It connects to the very addresses that were just checked, as a name can answer differently
// the next time it is asked (DNS rebinding). Redirects aren't followed: each one has to come back through here.
export async function publicFetch(url, { method = 'GET', headers = {}, signal } = {}) {
  const u = new URL(url), found = await publicAddresses(u);
  if (!found) throw new Error('not a public address');
  const res = await new Promise((done, fail) => {
    (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, {
      method, signal, agent: false,
      headers: { accept: '*/*', 'accept-encoding': 'gzip, deflate, br', ...headers },
      lookup: (host, options, cb) => (options.all ? cb(null, found) : cb(null, found[0].address, found[0].family)),
    }, done).on('error', fail).on('close', () => fail(new Error('no answer'))).end();
  });
  const seen = new Headers();
  for (let i = 0; i < res.rawHeaders.length; i += 2) seen.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
  const status = res.statusCode >= 200 && res.statusCode <= 599 ? res.statusCode : 502;
  if (method === 'HEAD' || status === 204 || status === 205 || status === 304) {
    res.resume();
    return new Response(null, { status, headers: seen });
  }
  const decode = DECODE.get(String(res.headers['content-encoding']).toLowerCase());
  return new Response(Readable.toWeb(decode ? pipeline(res, decode(), () => {}) : res), { status, headers: seen });
}

async function download(url) {
  const signal = AbortSignal.timeout(10000);
  for (let hop = 0; hop < 5; hop++) {
    const r = await publicFetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html,application/pdf;q=0.9,*/*;q=0.5' }, signal });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { await r.body?.cancel(); url = new URL(r.headers.get('location'), url).href; continue; }
    if (!r.ok) throw new Error(`answered ${r.status}`);
    const chunks = [];
    let size = 0;
    for await (const c of r.body) {
      if ((size += c.length) > MAX_BYTES) throw new Error('too large');
      chunks.push(c);
    }
    return { buf: Buffer.concat(chunks), type: r.headers.get('content-type') || '' };
  }
  throw new Error('too many redirects');
}

const pdfText = buf => new Promise((resolve, reject) => {
  const p = execFile('pdftotext', ['-layout', '-l', '8', '-', '-'], { timeout: 15000, maxBuffer: 4e6 }, (e, out) => (e ? reject(e) : resolve(out)));
  p.stdin.on('error', () => {});
  p.stdin.end(buf);
});

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ', deg: '°', ndash: '-', mdash: '-' };
export const htmlText = html => html
  .replace(/<!--[\s\S]*?-->|<(script|style|svg|noscript|nav|footer|header|form)\b[\s\S]*?<\/\1>/gi, ' ')
  .replace(/\s+/g, ' ')
  .replace(/<\/(td|th)>/gi, ' | ')
  .replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d|\/table)[^>]*>/gi, '\n')
  .replace(/<[^>]+>/g, '')
  .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(Math.min(0x10ffff, parseInt(e.slice(e[1] === 'x' ? 2 : 1), e[1] === 'x' ? 16 : 10) || 32)) : ENTITIES[e.toLowerCase()] ?? m));

// The lines that match and give a number, with their neighbours (labels often sit on the line above).
export function settingLines(text, limit = PER_PAGE, wanted = SETTING) {
  const lines = text.split('\n').map(l => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).map(l => l.slice(0, 300));
  const keep = new Set();
  let size = 0;
  for (let i = 0; i < lines.length && size < limit; i++) {
    if (!wanted.test(lines[i]) || !/\d/.test(lines[i] + (lines[i + 1] || ''))) continue;
    for (const j of [i - 1, i, i + 1]) {
      if (lines[j] === undefined || keep.has(j)) continue;
      keep.add(j);
      size += lines[j].length + 1;
    }
  }
  return [...keep].sort((a, b) => a - b).map(i => lines[i]).join('\n').slice(0, limit);
}

const words = s => s.toLowerCase().match(/[a-z0-9+]+/g) || [];
const GENERIC = /^(pla|petg|tpu|abs|asa|pa|pc|cf|gf|generic|basic|filament|the|pro|plus)\+?$/;

export function rank(results, filament, printer = '') {
  const wanted = words(filament), brand = wanted.filter(w => w.length > 2 && !GENERIC.test(w));
  const material = materialOf(filament), model = words(printer).filter(w => w.length > 1);
  const score = r => {
    const host = new URL(r.url).hostname.replace(/[^a-z0-9]/g, ''), head = `${r.title} ${r.url}`.toLowerCase();
    let n = 10 - r.position;
    if (brand.some(w => host.includes(w))) n += 8;
    if (/wiki|tds|data.?sheet|\.pdf/.test(head)) n += 4;
    n += 2 * wanted.filter(w => head.includes(w)).length;
    if (model.length && model.every(w => head.includes(w))) n += 3;
    // the same brand's page about another material is the wrong page
    const about = materialOf(r.title);
    if (material && about && about !== material) n -= 12;
    return n;
  };
  const best = new Map();
  for (const r of results) {
    if (SKIP.test(new URL(r.url).hostname)) continue;
    // shop links repeat the same page under different tracking parameters
    const u = new URL(r.url);
    for (const k of [...u.searchParams.keys()]) if (/^(srsltid|variant|utm_\w+|fbclid|gclid|ref)$/i.test(k)) u.searchParams.delete(k);
    u.hash = '';
    const url = u.href, known = best.get(url);
    if (!known || known.position > r.position) best.set(url, { ...r, url, times: (known?.times || 0) + 1 });
    else known.times++;
  }
  const perHost = new Map();
  return [...best.values()].map(r => ({ ...r, score: score(r) + 2 * r.times })).sort((a, b) => b.score - a.score).filter(r => {
    const host = new URL(r.url).hostname, n = perHost.get(host) || 0;
    perHost.set(host, n + 1);
    return n < 3;
  });
}

async function searchAll(queries, serperKey) {
  const runs = await Promise.allSettled(queries.map(q => search(q, 8, serperKey)));
  const found = runs.flatMap(r => (r.status === 'fulfilled' ? r.value.results.map((x, position) => ({ ...x, position })) : []));
  if (queries.length && !found.length) throw new Error(runs.find(r => r.status === 'rejected')?.reason.message || 'the web search found nothing');
  return found;
}

async function pageText(url) {
  const { buf, type } = await download(url);
  return /pdf/i.test(type) || buf.subarray(0, 5).toString() === '%PDF-' ? pdfText(buf) : htmlText(buf.toString());
}

// Reads each result's page and keeps the matching lines; a page that can't be read leaves its search summary.
const readPages = (results, wanted) => Promise.all(results.map(async r => {
  try {
    const text = settingLines(await pageText(r.url), PER_PAGE, wanted);
    if (text.length > 60) return { title: r.title, url: r.url, text, read: true };
  } catch { /* unreachable, refused or unreadable */ }
  return wanted.test(r.snippet) && /\d/.test(r.snippet) ? { title: r.title, url: r.url, text: r.snippet, read: false } : null;
}));

function fit(pages, max, total) {
  const sources = [];
  let size = 0;
  // whole pages are worth more than search summaries
  for (const p of pages.filter(Boolean).sort((a, b) => b.read - a.read)) {
    if (sources.length >= max || size + p.text.length > total) continue;
    size += p.text.length;
    sources.push(p);
  }
  return sources;
}

export async function research({ filament, model, goal }, serperKey) {
  await use(model);
  const printer = printerOf(model).label;
  const queries = [
    `${filament} technical data sheet nozzle temperature bed temperature`,
    `${filament} recommended print settings`,
    `${filament} ${printer} profile`,
    `${filament} max volumetric speed flow ratio pressure advance OrcaSlicer`,
    `${filament} retraction cooling fan speed settings`,
    `${printer} best settings ${filament}`,
  ];
  if (goal) queries.push(`${printer} ${filament} ${goal.slice(0, 80)} slicer settings`);
  const found = await searchAll(queries, serperKey);
  const pages = await readPages(rank(found, filament, printer).slice(0, PAGES + 4), SETTING);
  return { searches: queries.length, sources: fit(pages, PAGES, TOTAL) };
}

// For the CAD AI: pages about the real thing being designed, after any links the user gave.
export async function lookup({ topic, links = [] }, serperKey) {
  const queries = topic ? [topic, `${topic} dimensions mm`, `${topic} size diameter length drawing`] : [];
  const given = await Promise.all(links.map(async url => {
    try {
      const text = await pageText(url);
      const sizes = settingLines(text, 4000, MEASURE);
      // the user asked for this page, so keep its beginning even if it lists no sizes
      const kept = sizes.length > 200 ? sizes : text.replace(/\n\s*\n/g, '\n').slice(0, 4000);
      return kept.trim() ? { title: new URL(url).hostname, url, text: kept, read: true } : { url };
    } catch { return { url }; }
  }));
  const mine = given.filter(p => p.text);
  // a search that fails mustn't throw away the pages the user gave, which were read
  const found = await searchAll(queries, serperKey).catch(e => { if (mine.length) return []; throw e; });
  const results = rank(found, topic).filter(r => !links.includes(r.url)).slice(0, 12);
  return {
    sources: [...mine, ...fit(await readPages(results, MEASURE), 8, 12000)],
    unread: given.filter(p => !p.text).map(p => p.url),
  };
}

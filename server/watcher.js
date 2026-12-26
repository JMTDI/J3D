// AI print watcher: one frame from the printer's camera, judged by the configured vision model.
import { randomInt } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { isLocal } from '../src/aiproxy.js';
import { send } from './outbound.js';
import { readPrefs } from './prefs.js';

const MAX_FRAME = 8e6;

export async function aiSettings() {
  const { data } = await readPrefs();
  let s = {};
  try { s = JSON.parse(data['j3d-settings']) || {}; } catch { /* nothing saved yet */ }
  const url = String(s['ai-url'] || '').trim();
  if (!/^https?:\/\//i.test(url) || data['j3d-offline'] === '1') return null;
  return { url: url.replace(/\/$/, ''), key: String(s['ai-key'] || '').trim(), model: String(s['ai-model'] || '').trim() };
}

function frameIn(buf) {
  const start = buf.indexOf(Buffer.from([0xff, 0xd8, 0xff]));
  if (start < 0) return null;
  // MJPEG parts usually state their length, which is safer than looking for the end marker
  const length = /content-length:\s*(\d+)[^\n]*\n(?:[^\n]*\n){0,5}$/i.exec(buf.subarray(Math.max(0, start - 300), start).toString('latin1'));
  if (length) return buf.length >= start + +length[1] ? buf.subarray(start, start + +length[1]) : null;
  const end = buf.indexOf(Buffer.from([0xff, 0xd9]), start + 3);
  return end < 0 ? null : buf.subarray(start, end + 2);
}

export async function grabFrame(address, host) {
  if (!address) throw new Error('the printer reports no camera');
  const u = new URL(address);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('unsupported camera address');
  // only the printer itself is ever asked, whatever host its answer names
  u.hostname = host;
  const r = await fetch(u, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!r.ok || !r.body) throw new Error(`camera answered ${r.status}`);
  const reader = r.body.getReader();
  let buf = Buffer.alloc(0);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf = Buffer.concat([buf, value]);
      const frame = frameIn(buf);
      if (frame) return Buffer.from(frame);
      if (buf.length > MAX_FRAME) break;
    }
  } finally { reader.cancel().catch(() => {}); }
  throw new Error('the camera sent no picture');
}

const CANT_SEE = 'The AI model can’t read images. Pick a vision model in Settings.';

async function ask(ai, prompt, image) {
  const post = extra => send(ai.url + '/chat/completions', {
    method: 'POST', signal: AbortSignal.timeout(180000),
    headers: { 'Content-Type': 'application/json', ...(ai.key ? { Authorization: `Bearer ${ai.key}` } : {}) },
    body: JSON.stringify({
      ...(ai.model ? { model: ai.model } : {}), temperature: 0, max_tokens: 1500, ...extra,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: image } }] }],
    }),
  }).catch(e => { throw new Error('cannot reach the AI model: ' + (e.cause?.code || e.message)); });
  // thinking only slows a yes/no answer down
  let r = await post(isLocal(ai.url) ? { chat_template_kwargs: { enable_thinking: false } } : {});
  if (r.status === 400 && isLocal(ai.url)) r = await post({});
  const body = await r.text();
  if (!r.ok) {
    if (/image|vision|multi-?modal|mmproj/i.test(body)) throw Object.assign(new Error(CANT_SEE), { blind: true });
    throw new Error(`AI request failed (${r.status}): ${body.slice(0, 160)}`);
  }
  let content;
  try { content = JSON.parse(body).choices?.[0]?.message?.content; } catch { throw new Error('the AI server sent an unreadable reply'); }
  if (Array.isArray(content)) content = content.map(c => c.text || '').join('');
  const out = String(content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
  if (!out) throw new Error('the AI model returned an empty answer');
  return out;
}

const COLORS = { red: [220, 20, 20], green: [20, 170, 40], blue: [20, 50, 220], yellow: [240, 220, 20] };

// a PNG with a different colour in each half
function testImage(left, right) {
  const w = 128, h = 64;
  const row = Buffer.from([0, ...Array.from({ length: w }, (_, x) => COLORS[x < w / 2 ? left : right]).flat()]);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head.set([8, 2, 0, 0, 0], 8);
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(Array(h).fill(row)))), chunk('IEND', Buffer.alloc(0))]);
  return 'data:image/png;base64,' + png.toString('base64');
}

// Some servers silently drop images and the model then makes something up, so it first has to prove it sees one.
const proven = new Map();
export async function proveVision(ai, fresh = false) {
  const id = ai.url + ' ' + ai.model, known = proven.get(id);
  if (!fresh && known && Date.now() - known.at < (known.ok ? 6 * 3600e3 : 10 * 60e3)) {
    if (known.ok) return;
    throw new Error(CANT_SEE);
  }
  const names = Object.keys(COLORS), left = names.splice(randomInt(names.length), 1)[0], right = names[randomInt(names.length)];
  let ok = false;
  try {
    const answer = (await ask(ai, 'The picture is split into two plain colours. Name the colour of the left half, then of the right half. Answer with just the two words.', testImage(left, right))).toLowerCase();
    ok = answer.includes(left) && answer.lastIndexOf(right) > answer.indexOf(left);
  } catch (e) {
    if (e.blind) proven.set(id, { ok: false, at: Date.now() });
    throw e;
  }
  proven.set(id, { ok, at: Date.now() });
  if (!ok) throw new Error(CANT_SEE);
}

const PROMPT = `This is a picture from a 3D printer's camera during a print. Decide only whether the print has clearly failed: spaghetti (loose tangled filament), the part detached from the bed or knocked over, or a blob of plastic stuck around the nozzle. A partly printed part, supports, a prime tower, purge lines and purge waste are normal. If you cannot tell, it has not failed.
Answer with JSON only: {"failed": true or false, "reason": "a few words"}`;

export async function judge(ai, jpeg) {
  await proveVision(ai);
  const out = await ask(ai, PROMPT, 'data:image/jpeg;base64,' + jpeg.toString('base64'));
  try {
    const v = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
    if (typeof v.failed === 'boolean') return { verdict: v.failed ? 'bad' : 'ok', reason: String(v.reason || '').slice(0, 200) };
  } catch { /* not the JSON that was asked for */ }
  return { verdict: 'unclear', reason: out.slice(0, 200) };
}

// Turns a text prompt into a list of parts: {type, position, size, rotation, color}
// Units are millimetres, Y is up. The AI path uses any OpenAI-compatible chat endpoint.

const SYSTEM = `You are a 3D modelling engine for 3D printing. Reply with ONLY a JSON object:
{"name": string, "parts": [Part, ...]}
Part = {"type": "box"|"sphere"|"cylinder"|"cone"|"torus"|"capsule"|"lathe",
 "position":[x,y,z], "size":[w,h,d], "rotation":[rx,ry,rz] (degrees), "color":"#rrggbb",
 "profile":[[radius,y],...] (lathe only, radius>0, y ascending)}
Rules: units are millimetres; Y is up; the whole model must fit within 150mm; parts should overlap/touch
so the model is one printable solid; use 3-40 parts; sit the model on y=0 (bottom at 0).
size = full bounding size of the part (cylinder/cone/sphere: [diameter,height,diameter]; torus: [outer diameter, tube diameter*2, outer diameter]).`;

export async function generate(prompt, cfg, history = []) {
  if (cfg.url) return aiGenerate(prompt, cfg, history);
  return { ...localGenerate(prompt), source: 'offline' };
}

async function aiGenerate(prompt, { url, key, model }, history) {
  const res = await fetch(url.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    signal: AbortSignal.timeout(300000),
    body: JSON.stringify({
      ...(model ? { model } : {}),
      temperature: 0.7,
      messages: [{ role: 'system', content: SYSTEM }, ...history, { role: 'user', content: prompt }],
    }),
  });
  if (!res.ok) throw new Error(`AI request failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const text = (await res.json()).choices?.[0]?.message?.content ?? '';
  const json = text.match(/\{[\s\S]*\}/);
  if (!json) throw new Error('AI returned no JSON');
  const out = JSON.parse(json[0]);
  if (!Array.isArray(out.parts) || !out.parts.length) throw new Error('AI returned no parts');
  return { name: out.name || prompt.slice(0, 30), parts: out.parts.slice(0, 80), source: 'ai', raw: json[0] };
}

export const LOCAL_SERVERS = [
  ['Ollama', 'http://localhost:11434/v1'],
  ['llama.cpp', 'http://localhost:8080/v1'],
  ['LM Studio', 'http://localhost:1234/v1'],
  ['vLLM', 'http://localhost:8000/v1'],
];

export async function listModels(url, key) {
  const res = await fetch(url.replace(/\/$/, '') + '/models', {
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return ((await res.json()).data || []).map(m => m.id);
}

export async function detectLocal() {
  for (const [name, url] of LOCAL_SERVERS) {
    try { return { name, url, models: await listModels(url) }; } catch { /* try next */ }
  }
  return null;
}

const P = (type, position, size, color, rotation = [0, 0, 0], extra = {}) =>
  ({ type, position, size, color, rotation, ...extra });

const templates = {
  robot: () => [
    P('box', [0, 45, 0], [40, 50, 25], '#9aa7b8'),
    P('box', [0, 85, 0], [30, 28, 25], '#b8c4d4'),
    P('sphere', [-7, 87, 12], [7, 7, 7], '#ffd24a'),
    P('sphere', [7, 87, 12], [7, 7, 7], '#ffd24a'),
    P('cylinder', [0, 105, 0], [3, 14, 3], '#d33'),
    P('sphere', [0, 114, 0], [8, 8, 8], '#d33'),
    P('cylinder', [-28, 55, 0], [10, 40, 10], '#7f8c9d'),
    P('cylinder', [28, 55, 0], [10, 40, 10], '#7f8c9d'),
    P('box', [-11, 10, 0], [14, 20, 18], '#6b7788'),
    P('box', [11, 10, 0], [14, 20, 18], '#6b7788'),
  ],
  vase: () => [P('lathe', [0, 0, 0], [1, 1, 1], '#4f9dff', [0, 0, 0],
    { profile: [[0.1, 0], [20, 0], [28, 25], [34, 55], [22, 85], [14, 105], [18, 120], [20, 125]] })],
  table: () => [
    P('box', [0, 70, 0], [100, 6, 60], '#b5835a'),
    ...[[-45, -25], [45, -25], [-45, 25], [45, 25]].map(([x, z]) => P('box', [x, 33, z], [8, 66, 8], '#8a5f3d')),
  ],
  house: () => [
    P('box', [0, 25, 0], [80, 50, 60], '#e8d9b5'),
    P('cone', [0, 75, 0], [105, 50, 105], '#a33', [0, 45, 0]),
    P('box', [0, 14, 31], [16, 28, 3], '#6b4a2b'),
    P('box', [-24, 30, 31], [14, 14, 3], '#8ecdf5'),
    P('box', [24, 30, 31], [14, 14, 3], '#8ecdf5'),
  ],
  snowman: () => [
    P('sphere', [0, 25, 0], [50, 50, 50], '#fff'),
    P('sphere', [0, 62, 0], [38, 38, 38], '#fff'),
    P('sphere', [0, 91, 0], [26, 26, 26], '#fff'),
    P('cone', [0, 91, 14], [5, 14, 5], '#f80', [90, 0, 0]),
    P('cylinder', [0, 107, 0], [22, 3, 22], '#222'),
    P('cylinder', [0, 115, 0], [14, 14, 14], '#222'),
  ],
  rocket: () => [
    P('cylinder', [0, 50, 0], [30, 80, 30], '#eee'),
    P('cone', [0, 105, 0], [30, 30, 30], '#d33'),
    ...[0, 120, 240].map(a => P('box', [Math.sin(a * Math.PI / 180) * 20, 12, Math.cos(a * Math.PI / 180) * 20], [4, 28, 18], '#d33', [0, a, 0])),
    P('cone', [0, -2, 0], [18, 14, 18], '#f90', [180, 0, 0]),
  ],
  mug: () => [
    P('lathe', [0, 0, 0], [1, 1, 1], '#e8e8e8', [0, 0, 0],
      { profile: [[0.1, 0], [30, 0], [34, 4], [34, 80], [31, 80], [31, 5], [0.1, 5]] }),
    P('torus', [36, 42, 0], [40, 6, 40], '#e8e8e8', [0, 0, 0]),
  ],
  tree: () => [
    P('cylinder', [0, 15, 0], [14, 30, 14], '#7a4b25'),
    P('cone', [0, 50, 0], [70, 50, 70], '#2f8f46'),
    P('cone', [0, 80, 0], [52, 45, 52], '#35a04f'),
    P('cone', [0, 107, 0], [36, 40, 36], '#3bb057'),
  ],
  chair: () => [
    P('box', [0, 45, 0], [44, 5, 44], '#b5835a'),
    P('box', [0, 75, -20], [44, 55, 5], '#b5835a'),
    ...[[-19, -19], [19, -19], [-19, 19], [19, 19]].map(([x, z]) => P('box', [x, 21, z], [5, 42, 5], '#8a5f3d')),
  ],
  car: () => [
    P('box', [0, 14, 0], [90, 16, 38], '#d33'),
    P('box', [0, 28, 0], [48, 14, 34], '#e55'),
    ...[[-28, -20], [28, -20], [-28, 20], [28, 20]].map(([x, z]) => P('cylinder', [x, 9, z], [18, 7, 18], '#222', [90, 0, 0])),
  ],
};
const aliases = { bot: 'robot', android: 'robot', jar: 'vase', bottle: 'vase', cup: 'mug', desk: 'table', home: 'house', cabin: 'house', pine: 'tree', christmas: 'tree', ship: 'rocket', spaceship: 'rocket', stool: 'chair', seat: 'chair', vehicle: 'car', truck: 'car' };

// Offline fallback: keyword-matched templates with slight randomised variation.
function localGenerate(prompt) {
  const words = prompt.toLowerCase().split(/\W+/);
  const key = words.map(w => (templates[w] ? w : aliases[w])).find(Boolean) || Object.keys(templates)[Math.floor(Math.random() * Object.keys(templates).length)];
  const k = 0.85 + Math.random() * 0.3;
  const parts = templates[key]().map(p => ({
    ...p,
    size: p.size.map((v, i) => v * (i === 1 ? 1 : k)),
    profile: p.profile?.map(([r, y]) => [r * k, y]),
  }));
  return { name: key, parts };
}

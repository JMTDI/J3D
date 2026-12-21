// "Fix with AI" for slice errors: the model reads the slicer's message plus the current settings and proposes setting changes.
const $ = id => document.getElementById(id);

const FIELDS = {
  infill: ['pp-infill', 'number'], walls: ['pp-walls', 'number'], top: ['pp-top', 'number'], bottom: ['pp-bottom', 'number'],
  pattern: ['pp-pattern', 'select'], brim: ['pp-brim', 'select'], layer: ['pp-layer', 'number'], speed: ['pp-speed', 'number'],
  seam: ['pp-seam', 'select'], ironing: ['pp-ironing', 'select'], fuzzy: ['pp-fuzzy', 'select'], supporttype: ['pp-supporttype', 'select'],
  raft: ['pp-raft', 'number'], nozzle: ['pp-nozzle', 'number'], bed: ['pp-bed', 'number'], extra: ['pp-extra', 'text'], fextra: ['pp-fextra', 'text'],
  support: ['pp-support', 'check'], spiral: ['pp-spiral', 'check'],
};

const SYSTEM = `You fix OrcaSlicer slicing failures for a Flashforge AD5X (0.4 mm nozzle, 220x220x220 mm bed).
You get the slicer error, the current J3D slice settings and facts about the model. Reply with ONLY a JSON object:
{"explanation": string (one or two plain sentences), "settings": {...}}
"settings" may contain only these keys (omit what should not change; use "" to clear a number/select/text):
infill (0-100), walls (1-10), top (0-30), bottom (0-30), pattern (gyroid|grid|cubic|honeycomb|lightning|rectilinear|triangles|zig-zag),
brim (no_brim|outer_only|auto_brim), layer (mm, 0.04-0.6), speed (mm/s outer wall), seam (nearest|aligned|back|random),
ironing (no ironing|top|topmost|solid), fuzzy (none|external|all), supporttype (normal(auto)|tree(auto)|normal(manual)|tree(manual)),
raft (layers), nozzle (C), bed (C), support (true|false), spiral (true|false),
extra (Orca process overrides, one "key = value" per line), fextra (filament overrides, same format).
Typical causes: spiral vase with a multi-part or open model (turn spiral off), a layer height the profile does not allow, raft/support conflicts,
an extra override with a wrong key or value (remove or correct it), thin features needing fewer walls. If the cause is the model's geometry
(non-manifold, empty, too large, outside the bed) settings cannot fix it: return an empty "settings" and explain what to change in the model.`;

export function show(err, { params, solids, ctx, reslice }) {
  const box = $('slice-err');
  box.hidden = false;
  box.replaceChildren();
  const msg = document.createElement('div');
  msg.className = 'err-text'; msg.textContent = err.slice(0, 400);
  const note = document.createElement('div'); note.className = 'muted';
  const row = document.createElement('div'); row.className = 'two';
  const fix = document.createElement('button'); fix.textContent = 'Fix with AI'; fix.className = 'primary';
  const close = document.createElement('button'); close.textContent = 'Dismiss';
  close.onclick = () => { box.hidden = true; };
  row.append(fix, close);
  box.append(msg, note, row);

  fix.onclick = async () => {
    const c = ctx.cfg();
    if (!c.aiUrl) { note.textContent = 'Pick an AI model first (the built-in generator cannot diagnose slice errors).'; return; }
    fix.disabled = true; note.textContent = 'Asking the model…';
    try {
      const s = solids();
      const facts = { objects: s.length, error: err, settings: params() };
      const reply = await ask(c, facts);
      const changed = apply(reply.settings || {});
      note.textContent = reply.explanation || '';
      if (!changed.length) { fix.textContent = 'Ask again'; fix.disabled = false; return; }
      const list = document.createElement('div'); list.className = 'muted';
      list.textContent = 'Changed: ' + changed.join(', ');
      const go = document.createElement('button'); go.textContent = 'Slice again'; go.className = 'primary';
      go.onclick = () => { box.hidden = true; reslice(); };
      row.replaceChildren(go, close);
      box.insertBefore(list, row);
    } catch (e) { note.textContent = 'AI fix failed: ' + e.message; fix.disabled = false; }
  };
}

async function ask({ aiUrl, aiKey, aiModel }, facts) {
  const res = await fetch(aiUrl.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(aiKey ? { Authorization: `Bearer ${aiKey}` } : {}) },
    signal: AbortSignal.timeout(120000),
    body: JSON.stringify({ ...(aiModel ? { model: aiModel } : {}), temperature: 0.2, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: JSON.stringify(facts) }] }),
  });
  if (!res.ok) throw new Error(`AI request failed (${res.status})`);
  const m = ((await res.json()).choices?.[0]?.message?.content ?? '').match(/\{[\s\S]*\}/);
  if (!m) throw new Error('the model returned no JSON');
  return JSON.parse(m[0]);
}

// Writes only known fields, and only values the control accepts, then returns what changed.
function apply(settings) {
  const changed = [];
  for (const [k, v] of Object.entries(settings)) {
    const f = FIELDS[k];
    if (!f) continue;
    const el = $(f[0]);
    if (f[1] === 'check') {
      const on = v === true || v === 'true' || v === 1 || v === '1';
      if (el.checked !== on) { el.checked = on; changed.push(`${k} → ${on ? 'on' : 'off'}`); }
      continue;
    }
    const val = String(v ?? '');
    if (f[1] === 'select' && val !== '' && ![...el.options].some(o => (o.value || o.text) === val)) continue;
    if (f[1] === 'number' && val !== '' && !Number.isFinite(Number(val))) continue;
    if (el.value !== val) { el.value = val; changed.push(`${k} → ${val === '' ? 'default' : val.replace(/\n/g, '; ')}`); }
    if (k === 'infill') $('pp-infill-v').textContent = val + '%';
  }
  return changed;
}

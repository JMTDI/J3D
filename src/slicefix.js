// "Fix with AI" for slice errors: the model reads the slicer's message plus the current settings and proposes setting changes.
import * as cfg from './slicecfg.js';

const $ = id => document.getElementById(id);

const SYSTEM = `You fix OrcaSlicer slicing failures for a Flashforge AD5X (0.4 mm nozzle, 220x220x220 mm bed).
You get the slicer error, the settings the user edited, and facts about the model. Reply with ONLY a JSON object:
{"explanation": string (one or two plain sentences), "settings": {"process": {...}, "filament": {...}, "machine": {...}}}
"settings" holds real OrcaSlicer option keys (for example layer_height, wall_loops, sparse_infill_density, enable_support, spiral_mode,
raft_layers, nozzle_temperature) with their new values as strings. A value of null removes the user's edit for that key. Omit what should not change.
Never touch G-code templates. Typical causes: spiral_mode with a multi-part or open model (set it to 0), a layer_height the printer does not allow,
raft/support conflicts, an edit with a wrong key or value (set it to null), thin features needing fewer wall_loops. If the cause is the model's
geometry (non-manifold, empty, too large, outside the bed) settings cannot fix it: return empty settings and explain what to change in the model.`;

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
      const facts = { objects: s.length, error: err, profiles: params(), edited: { process: cfg.text('process'), filament: cfg.text('filament'), machine: cfg.text('machine') } };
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

// Only real option keys with values that pass the schema checks are applied.
const apply = settings => cfg.applyMany(settings);

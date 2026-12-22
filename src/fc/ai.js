// AI copilot: edits the live FreeCAD document by issuing the same parametric operations the UI uses.
// Every request is one undoable group; a failed or invalid plan is rolled back and the model is asked to repair it.
import { byName, call, refresh, state } from './rpc.js';
import { aiChatStream } from '../aiproxy.js';
import { webSearch } from '../websearch.js';
import { PLAYBOOK } from '../cad.js';
import * as brief from '../brief.js';
import { ic } from './icons.js';

const TOOLS = new Set(['add', 'set', 'boolean', 'fillet', 'sketch', 'extrude', 'delete', 'label', 'visible', 'color', 'exec']);
const REF_KEYS = ['obj', 'sketch', 'cut_from'];
const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

let el, ctx, getSel, setSel, toast, fit, log, input, history = [], working = false, abort = null;

const system = bed => `You are the AI co-designer inside a CAD tool that runs the real FreeCAD, for FDM 3D printing. You edit the live FreeCAD document. Reply with ONLY one JSON object, no prose, no markdown fences:
{"say": "one or two sentences on what you did and why", "steps": [{"tool": string, "args": object}, ...]}
Units are millimetres, Z is up, the build plate spans X 0..${bed[0]} and Y 0..${bed[1]}, and parts rest on z=0 and fit the ${bed[2]} mm build height.
Tools:
- add {kind: "box"|"cylinder"|"sphere"|"cone"|"torus", name?, label?, params?, pos?: [x,y,z]}  params: box {Length,Width,Height}; cylinder {Radius,Height}; sphere {Radius}; cone {Radius1,Radius2,Height}; torus {Radius1,Radius2}. A box's origin is its minimum corner; a cylinder's or cone's is the centre of its base; a sphere's and torus's is the centre.
- set {obj, prop, value}  Change a parameter that exists in the document listing: a dimension, "Placement.x"/"Placement.y"/"Placement.z" (mm), "Placement.yaw"/"Placement.pitch"/"Placement.roll" (degrees about Z, Y, X), "Constraints.Width" (a named sketch dimension), "Size" (fillet or chamfer size), "LengthFwd" (pad length).
- boolean {op: "fuse"|"cut"|"common", objs: [a, b, ...], name?}  For cut, the first object minus all the others.
- fillet {obj, radius, chamfer?: true, edges?: [1-based edge numbers]}  All edges when edges is omitted.
- sketch {plane: "XY"|"XZ"|"YZ", offset?, entities: [{"t":"rect","x","y","w","h"}, {"t":"circle","cx","cy","r"}, {"t":"poly","pts":[[x,y],...]}], extrude?: {mode: "pad"|"pocket"|"revolve", length, reverse?, axis?, angle?, cut_from?}}  Sketch coordinates are (X,Y) on XY, (X,Z) on XZ, (Y,Z) on YZ. A circle or rectangle inside another one in the same sketch becomes a hole. Use mode "pocket" with cut_from to cut a profile into a solid.
- extrude {sketch, mode, length, cut_from?}  Extrude a sketch that already exists.
- delete {obj}   label {obj, label}   visible {obj, visible}   color {obj, color: [r,g,b] 0..1}
- exec {code}  Python run inside FreeCAD with doc, App, Part, Sketcher in scope. Use it only for what the tools above cannot do. Do not call recompute.
References: wherever a tool takes an object (obj, objs, sketch, cut_from) give its "name" from the document listing, or "$N" for the first object that step N (1-based) created, "$N.2" for the second.
Rules:
- Prefer editing what exists (set, boolean, fillet) over rebuilding. Keep the model parametric: real dimensions, a few well-named features.
- Plan every step so it succeeds: create objects before using them, and make cutters overlap the solid they cut.
- Dimensions must be sensible for the object and fit the plate. When asked to "make it bigger", change the real parameters.
${PLAYBOOK}`;

// What the model needs to know about the open document.
function docContext(sel) {
  const objs = state.objects.map(o => {
    const body = state.bodies.get(o.name), bb = body?.bbox;
    const params = Object.fromEntries(Object.entries(o.props).filter(([k]) => !/^(FullyConstrained|MakeInternals|_ExternalGeoVersion|Refine)$/.test(k)).map(([k, p]) => [k, typeof p.value === 'number' ? +p.value.toFixed(3) : p.value]));
    return { name: o.name, label: o.label, type: o.type.replace(/^Part::|Sketcher::/, ''), inputs: o.children, finalSolid: !!o.shape && !o.consumed && o.type !== 'Sketcher::SketchObject', params,
      ...(bb ? { bbox: bb.map(v => +v.toFixed(2)) } : {}), ...(body?.volume ? { volume_mm3: Math.round(body.volume) } : {}) };
  });
  return JSON.stringify({ selected: sel, objects: objs }).slice(0, 12000);
}

function resolve(ref, made) {
  if (typeof ref !== 'string') return ref;
  const m = /^\$(\d+)(?:\.(\d+))?$/.exec(ref);
  if (m) {
    const n = made[+m[1] - 1]?.[(+m[2] || 1) - 1];
    if (!n) throw new Error(`reference ${ref} points to a step that created nothing`);
    return n;
  }
  const o = byName(ref) || state.objects.find(x => x.label.toLowerCase() === ref.toLowerCase());
  if (!o) throw new Error(`there is no object "${ref}"`);
  return o.name;
}

async function runPlan(plan, onStep) {
  const made = [];
  const steps = plan.steps;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (!TOOLS.has(s.tool)) throw new Error(`step ${i + 1}: unknown tool "${s.tool}"`);
    const args = { ...(s.args || {}) };
    try {
      for (const k of REF_KEYS) if (args[k] != null) args[k] = resolve(args[k], made);
      if (Array.isArray(args.objs)) args.objs = args.objs.map(r => resolve(r, made));
      if (s.tool === 'extrude' || (s.tool === 'sketch' && args.extrude?.cut_from)) {
        const t = s.tool === 'sketch' ? args.extrude : args;
        if (t.cut_from) t.cut_from = resolve(t.cut_from, made);
      }
      if (s.tool === 'add' && args.params) args.params = Object.fromEntries(Object.entries(args.params).map(([k, v]) => [k, Number(v)]));
      onStep?.(i, steps.length, s);
      const r = await call(s.tool, { ...args, state: i === steps.length - 1 });
      made.push(r.created || []);
    } catch (e) { throw new Error(`step ${i + 1} (${s.tool}): ${e.message}`); }
  }
  await refresh();
  if (state.errors.length) throw new Error('FreeCAD reported: ' + state.errors.slice(0, 3).map(x => `${x.name}: ${x.error}`).join('; '));
  return made;
}

const parse = text => {
  const m = text.replace(/```(?:json)?/g, '').match(/\{[\s\S]*\}/);
  if (!m) throw new Error('the reply had no JSON');
  const out = JSON.parse(m[0]);
  if (!Array.isArray(out.steps)) throw new Error('the reply has no "steps" list');
  return out;
};

async function rollback(u0) {
  await refresh();
  for (let n = state.rev - u0; n > 0; n--) await call('undo');
}

function bubble(cls, html) {
  const d = document.createElement('div');
  d.className = 'fc-msg ' + cls;
  d.innerHTML = html;
  log.append(d);
  log.scrollTop = log.scrollHeight;
  return d;
}

async function submit(text) {
  if (working || !text.trim()) return;
  const c = ctx.cfg();
  if (!c.aiUrl) {
    bubble('bot', `No AI model is set up yet. <button class="link" data-act="settings">Open settings</button> and choose a local or cloud model.`);
    return;
  }
  working = true; el.classList.add('working'); abort = new AbortController();
  const stop = document.createElement('button'); stop.type = 'button'; stop.className = 'fc-ai-stop'; stop.textContent = 'Stop';
  stop.onclick = () => abort.abort(); el.querySelector('.fc-ai-bar').append(stop);
  bubble('me', esc(text));
  const ai = { url: c.aiUrl, key: c.aiKey, model: c.aiModel };
  const bot = bubble('bot', `${ic('spark')}<span>Thinking…</span>`);
  const status = t => { bot.querySelector('span').textContent = t; };
  try {
    let ask = text;
    if (document.getElementById('ask-first')?.checked && !state.objects.some(o => o.shape) && !history.length) {
      status('Checking what I need to know first…');
      const a = await brief.ask(text, ai);
      if (!a) { bot.remove(); input.value = text; return; }
      ask = a.prompt;
    }
    let sources = 0;
    if (document.getElementById('fc-web')?.checked) {
      status('Searching the web…');
      const r = await webSearch(text).catch(e => { throw new Error('Web search failed: ' + e.message); });
      sources = r.results.length;
      if (sources) ask += `\n\nWeb search results (use them for real dimensions and details; do not copy text):\n` + r.results.map((x, i) => `${i + 1}. ${x.title} (${x.url}): ${x.snippet}`).join('\n');
    }
    await refresh();
    const u0 = state.rev;
    const msgs = [{ role: 'system', content: system(c.bed) }, ...history.slice(-6),
      { role: 'user', content: `Current document:\n${docContext(getSel())}\n\nRequest: ${ask}` }];
    let plan, raw = '';
    for (let attempt = 0; ; attempt++) {
      status(attempt ? `Fixing the plan (attempt ${attempt + 1})…` : `Asking ${ai.model || 'the model'}…`);
      try {
        const t0 = Date.now();
        const tick = setInterval(() => status(`${attempt ? 'Fixing the plan' : 'Waiting for ' + (ai.model || 'the model')}… ${Math.round((Date.now() - t0) / 1000)} s`), 1000);
        try {
          raw = await aiChatStream(ai, msgs, { signal: abort.signal, onProgress: p => { clearInterval(tick); status(p.chars ? `Writing the plan… ${p.chars} characters` : `Thinking… ${Math.round((Date.now() - t0) / 1000)} s`); } });
        } finally { clearInterval(tick); }
        if (!raw.trim()) throw new Error('the model returned an empty answer');
        plan = parse(raw);
        status(plan.steps.length ? 'Applying in FreeCAD…' : 'Done');
        const made = await runPlan(plan, (i, n, s) => status(`Applying ${i + 1}/${n}: ${s.tool}…`));
        const last = made.flat().map(byName).filter(o => o && !o.consumed).pop();
        if (last) setSel([last.name]);
        fit?.();
        break;
      } catch (e) {
        await rollback(u0).catch(() => {});
        if (abort.signal.aborted) throw new Error('stopped');
        if (/Cannot reach|stopped answering|AI request failed|empty answer/.test(e.message)) throw e;
        if (attempt >= 2) throw e;
        msgs.push({ role: 'assistant', content: raw || '(invalid)' }, { role: 'user', content: `That failed and was rolled back: ${e.message}\nThe document is as before. Reply with the full corrected JSON only.` });
      }
    }
    history.push({ role: 'user', content: ask }, { role: 'assistant', content: JSON.stringify({ say: plan.say, steps: plan.steps }) });
    const solids = state.objects.filter(o => o.shape && !o.consumed && o.type !== 'Sketcher::SketchObject');
    const warn = [];
    const [bx, by, bz] = c.bed;
    for (const o of solids) {
      const b = state.bodies.get(o.name)?.bbox;
      if (b && (b[3] > bx + 0.5 || b[4] > by + 0.5 || b[5] > bz + 0.5 || b[0] < -0.5 || b[1] < -0.5)) warn.push(`${esc(o.label)} extends past the ${bx}×${by}×${bz} mm build volume.`);
      if (b && b[2] < -0.5) warn.push(`${esc(o.label)} goes below the plate.`);
    }
    const changed = state.rev - u0;
    bot.innerHTML = `${ic('spark')}<div>${esc(plan.say || 'Done.')}${warn.length ? `<div class="warn">${warn.join('<br>')}</div>` : ''}
      <div class="steps">${plan.steps.length} step${plan.steps.length === 1 ? '' : 's'}${sources ? ` · ${sources} web result${sources === 1 ? '' : 's'}` : ''}${changed ? ` · <button class="link" data-undo="${u0}">Undo this</button>` : ''}</div></div>`;
  } catch (e) {
    bot.className = 'fc-msg bot err';
    bot.innerHTML = `${ic('x')}<div>${e.message === 'stopped' ? 'Stopped.' : 'Could not do that: ' + esc(e.message)}<div class="steps">Nothing was changed.</div></div>`;
  } finally { working = false; abort = null; el.querySelector('.fc-ai-stop')?.remove(); el.classList.remove('working'); log.scrollTop = log.scrollHeight; }
}

export function init(o) {
  ({ root: el, ctx, getSel, setSel, toast, fit } = o);
  el.innerHTML = `<button class="fc-ai-fab" type="button" title="AI co-designer">${ic('spark')}<span>AI</span></button>
    <div class="fc-ai-panel" hidden>
      <div class="fc-ai-head">${ic('spark')}<b>AI co-designer</b><span class="sp"></span>
        <button type="button" class="fc-ico" data-a="clear" title="Clear the chat">${ic('trash')}</button>
        <button type="button" class="fc-ico" data-a="close" title="Close">${ic('x')}</button></div>
      <div class="fc-ai-log"></div>
      <div class="fc-ai-chips"></div>
      <div class="fc-ai-opts">
        <div class="fc-ai-model"></div>
        <label class="fc-ai-web" title="Look the request up on the web first (dimensions, standards, reference parts)"><input type="checkbox" id="fc-web"> Search the web</label>
        <label class="fc-ai-web" title="On an empty document the AI first asks a few questions that change the design, and says if it is better to buy the part"></label>
      </div>
      <form class="fc-ai-bar"><input autocomplete="off" enterkeyhint="send" placeholder="Build or edit… e.g. “add four M3 holes”" />
        <button class="fc-ai-send" title="Send">${ic('send')}</button></form>
    </div>`;
  // The model picker, its refresh button and the ask-first switch are shared with Settings, so the same elements move into the chat.
  const opts = document.getElementById('ai-opts');
  if (opts) {
    el.querySelector('.fc-ai-model').append(document.getElementById('model-pick'), document.getElementById('model-refresh'));
    el.querySelectorAll('.fc-ai-web')[1].append(document.getElementById('ask-first'), ' Ask first');
    opts.remove();
  }
  const panel = el.querySelector('.fc-ai-panel');
  const setOpen = on => { panel.hidden = !on; el.classList.toggle('open', on); localStorage.setItem('j3d-ai-open', on ? '1' : ''); if (on) { log.scrollTop = log.scrollHeight; if (matchMedia('(pointer:fine)').matches) input.focus(); } };
  el.querySelector('.fc-ai-fab').onclick = () => setOpen(panel.hidden);
  el.querySelector('.fc-ai-head').onclick = e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'close') setOpen(false);
    if (a === 'clear' && !working) { history = []; log.innerHTML = ''; }
  };
  log = el.querySelector('.fc-ai-log'); input = el.querySelector('.fc-ai-bar input');
  setOpen(!!localStorage.getItem('j3d-ai-open'));
  el.querySelector('form').onsubmit = e => { e.preventDefault(); const t = input.value; input.value = ''; submit(t); };
  log.onclick = async e => {
    const u = e.target.closest('[data-undo]');
    if (u) { await rollback(+u.dataset.undo).catch(x => toast(x.message)); u.closest('.steps').textContent = 'Undone.'; setSel([]); }
    if (e.target.closest('[data-act=settings]')) document.getElementById('settings')?.click();
  };
  const chips = ['A 60×40×25 mm box, 2 mm walls', 'Phone stand', 'Add a 5 mm hole through the middle', 'Fillet all the edges 2 mm', 'Make it 20% taller'];
  const row = el.querySelector('.fc-ai-chips');
  row.innerHTML = chips.map(c => `<button type="button">${esc(c)}</button>`).join('');
  row.onclick = e => { const b = e.target.closest('button'); if (b) { input.value = b.textContent; input.focus(); } };
}

export const onState = () => {};

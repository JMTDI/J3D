// "Ask first": before generating, the AI (or a built-in template) asks a few questions that change the
// design, and says whether the thing is better bought than printed. Answers are appended to the prompt.
import { chat } from './cad.js';

const $ = id => document.getElementById(id);

const TEMPLATES = [
  [/enclosure|case|box|housing|cover|lid/, [
    { q: 'What goes inside? Give its size (L × W × H mm).', type: 'text' },
    { q: 'Wall thickness (mm)', type: 'number', def: 2 },
    { q: 'Lid style', type: 'choice', options: ['Snap-fit lid', 'Screw-on lid', 'Open top'] },
    { q: 'Openings needed (USB, switch, vents, cable)', type: 'text' }]],
  [/bracket|mount|hook|holder|stand|clip|hanger|support/, [
    { q: 'What does it hold, and roughly how heavy is it (g)?', type: 'text' },
    { q: 'How is it fixed?', type: 'choice', options: ['Screws (M3)', 'Screws (M4/M5)', 'Adhesive or tape', 'Clamps onto something'] },
    { q: 'Key dimensions (mm)', type: 'text' },
    { q: 'Where is it used?', type: 'choice', options: ['Indoors', 'Outdoors / sun', 'Hot (car, near electronics)'] }]],
  [/gear|pulley|wheel|cog|sprocket/, [
    { q: 'Outer diameter (mm)', type: 'number', def: 40 },
    { q: 'Shaft diameter (mm)', type: 'number', def: 5 },
    { q: 'Tooth count (or leave blank)', type: 'text' },
    { q: 'Thickness (mm)', type: 'number', def: 8 }]],
];
const GENERIC = [
  { q: 'What size should it be (L × W × H mm)?', type: 'text' },
  { q: 'What will it be used for?', type: 'text' },
  { q: 'Does it attach to anything? How?', type: 'text' },
];
const COMMODITY = /\b(screws?|bolts?|nuts?|washers?|bearings?|springs?|hinges?|magnets?|cable ties?|zip ties?|o-?rings?|standoffs?|dowels?|rods?|pipes?|tubes?)\b/i;

export function offlineBrief(prompt) {
  const t = TEMPLATES.find(([re]) => re.test(prompt.toLowerCase()));
  const verdict = COMMODITY.test(prompt)
    ? { verdict: 'buy', note: 'Standard hardware like this is cheaper and stronger to buy than to print. Print the parts that hold it instead.' }
    : { verdict: 'make', note: '' };
  return { questions: t ? t[1] : GENERIC, ...verdict };
}

const SYSTEM = `You help a maker plan a 3D-printed part before it is designed. Reply with ONLY JSON:
{"questions":[{"q":string,"type":"choice"|"number"|"text","options":[string,...] (choice only),"default":string|number (optional)}],"verdict":"buy"|"make","note":string}
- At most 5 questions, short, each one something that would change the geometry: size of the thing it holds or mates with, load, how it is fixed, environment (heat, outdoors), tolerances, colour or finish. Never ask what the user already stated. If the request is already fully specified, return an empty list.
- verdict "buy" only when an ordinary off-the-shelf item (screw, bearing, hinge, standard bracket...) does the job better and cheaper than printing; note is one sentence naming what to buy and why. Otherwise verdict "make" and note may be empty.`;

export async function aiBrief(prompt, ai) {
  const raw = await chat(ai, [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }]);
  const j = JSON.parse(raw);
  const questions = (Array.isArray(j.questions) ? j.questions : []).slice(0, 5)
    .filter(x => x && typeof x.q === 'string')
    .map(x => ({ q: x.q.slice(0, 140), type: ['choice', 'number', 'text'].includes(x.type) ? x.type : 'text', options: Array.isArray(x.options) ? x.options.slice(0, 8).map(String) : undefined, def: x.default }));
  return { questions, verdict: j.verdict === 'buy' ? 'buy' : 'make', note: String(j.note || '').slice(0, 300) };
}

function field(q, i) {
  const wrap = document.createElement('label');
  wrap.className = 'brief-q';
  const span = document.createElement('span');
  span.textContent = q.q;
  let el;
  if (q.type === 'choice' && q.options?.length) {
    el = document.createElement('select');
    el.add(new Option('(no preference)', ''));
    for (const o of q.options) el.add(new Option(o, o));
    if (q.def) el.value = String(q.def);
  } else {
    el = document.createElement('input');
    el.type = q.type === 'number' ? 'number' : 'text';
    if (q.type === 'number') el.step = 'any';
    if (q.def !== undefined && q.def !== null) el.value = q.def;
  }
  el.dataset.i = i;
  wrap.append(span, el);
  return wrap;
}

// Resolves to the prompt with the answers appended, or null if the user cancelled.
function dialog(prompt, brief) {
  return new Promise(done => {
    const dlg = $('brief-dlg'), form = $('brief-form');
    form.innerHTML = '';
    // Enter in an answer must not reload the page (an onsubmit attribute would be blocked by the Content-Security-Policy)
    form.onsubmit = e => e.preventDefault();
    brief.questions.forEach((q, i) => form.appendChild(field(q, i)));
    const v = $('brief-verdict');
    v.hidden = !brief.note;
    v.className = 'brief-verdict ' + brief.verdict;
    v.textContent = (brief.verdict === 'buy' ? 'Consider buying: ' : 'Note: ') + brief.note;
    $('brief-go').textContent = brief.verdict === 'buy' ? 'Make it anyway' : 'Generate';
    let result = null;
    const finish = r => { result = r; dlg.close(); };
    $('brief-go').onclick = () => {
      const lines = [...form.querySelectorAll('[data-i]')].map(el => [brief.questions[+el.dataset.i].q, el.value.trim()]).filter(([, a]) => a);
      finish(lines.length ? `${prompt}\n\nDesign brief (the user's answers; follow them):\n${lines.map(([q, a]) => `- ${q} ${a}`).join('\n')}` : prompt);
    };
    $('brief-skip').onclick = () => finish(prompt);
    $('brief-cancel').onclick = () => finish(null);
    dlg.onclose = () => done(result);
    dlg.showModal();
  });
}

// Returns { prompt } to continue (possibly extended), or null to cancel. Falls back to the built-in
// questions if the model fails, and skips the dialog when there is nothing to ask.
export async function ask(prompt, ai) {
  let brief;
  try { brief = ai.url ? await aiBrief(prompt, ai) : offlineBrief(prompt); } catch { brief = offlineBrief(prompt); }
  if (!brief.questions.length && !brief.note) return { prompt };
  const out = await dialog(prompt, brief);
  return out === null ? null : { prompt: out };
}

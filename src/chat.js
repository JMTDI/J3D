// Chat transcript for the AI assistant: bubbles, pending state, persistence.
const $ = id => document.getElementById(id);
const KEY = 'j3d-chat';
const SUGGEST = ['A phone stand', 'Enclosure 80×50×30 with 2 mm walls', 'A chess pawn', 'Wall hook with two screw holes'];
let log, saved = [];

const scroll = () => { log.scrollTop = log.scrollHeight; };
const persist = () => localStorage.setItem(KEY, JSON.stringify(saved.slice(-60)));

function bubble(role, text, cls = '') {
  const el = document.createElement('div');
  el.className = `msg ${role} ${cls}`;
  el.textContent = text;
  log.appendChild(el);
  $('ai-dock').classList.remove('collapsed');
  $('chat-suggest').style.display = 'none';
  scroll();
  return el;
}

export function init(onSend, onClear) {
  log = $('chat-log');
  try { saved = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { saved = []; }
  const render = () => {
    log.innerHTML = '';
    saved.forEach(m => { const el = document.createElement('div'); el.className = `msg ${m.role} ${m.err ? 'err' : ''}`; el.textContent = m.text; log.appendChild(el); });
    $('chat-suggest').style.display = saved.length ? 'none' : '';
    scroll();
  };
  $('chat-suggest').innerHTML = SUGGEST.map(t => `<button>${t}</button>`).join('');
  $('chat-suggest').onclick = e => { if (e.target.tagName === 'BUTTON') { $('prompt').value = e.target.textContent; onSend(); } };
  $('chat-clear').onclick = () => { saved = []; persist(); render(); onClear(); };
  $('chat-toggle').onclick = () => $('ai-dock').classList.toggle('collapsed');
  $('chat-head').addEventListener('dblclick', () => $('ai-dock').classList.toggle('collapsed'));
  render();
  if (saved.length) $('ai-dock').classList.add('collapsed');
}

export function user(text) {
  saved.push({ role: 'user', text }); persist();
  bubble('user', text);
}

// Returns a handle for the assistant's reply: set() updates progress, done()/fail() finish it.
export function reply(text) {
  const el = bubble('bot', text, 'pending');
  const end = (t, err) => {
    el.className = `msg bot ${err ? 'err' : ''}`;
    el.textContent = t;
    saved.push({ role: 'bot', text: t, err }); persist();
    scroll();
  };
  return { set: t => { el.textContent = t; scroll(); }, done: t => end(t, false), fail: t => end(t, true) };
}

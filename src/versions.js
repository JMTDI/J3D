// The list of earlier versions, for the plate and for CAD.
const el = (tag, props, ...children) => { const n = Object.assign(document.createElement(tag), props); n.append(...children); return n; };

const when = time => {
  const d = new Date(time), today = d.toDateString() === new Date().toDateString();
  return `${today ? 'Today' : d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })} ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
};

const summary = names => {
  const some = [...new Set(names)].slice(0, 4).join(', ');
  return `${names.length} object${names.length === 1 ? '' : 's'}: ${some}${new Set(names).size > 4 ? '…' : ''}`;
};

// `items` are { id, time, names } (or a ready `detail` line), newest first
export function showVersions(title, items, restore, note) {
  const d = el('dialog', { className: 'versions' });
  const rows = items.map(v => el('li', {},
    el('div', {}, el('b', { textContent: when(v.time) }), el('span', { className: 'muted', textContent: v.detail ?? summary(v.names) })),
    el('button', { type: 'button', textContent: 'Restore', onclick: () => { d.close(); restore(v.id); } })));
  d.append(el('h3', { textContent: title }),
    el('p', { className: 'muted', textContent: note ?? (items.length ? 'What you have now is kept too, so you can switch back.' : 'Nothing yet. A version is kept before something is removed, and every 10 minutes while you work.') }),
    el('ul', {}, ...rows),
    el('button', { type: 'button', textContent: 'Close', onclick: () => d.close() }));
  // the page's shortcuts (delete, undo…) don't apply while this is open
  d.addEventListener('keydown', e => e.stopPropagation());
  d.onclose = () => d.remove();
  document.body.append(d);
  d.showModal();
}

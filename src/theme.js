// The colour theme. The colours are CSS variables in style.css; the 3D scenes read them from there.
const KEY = 'j3d-theme';
export const THEMES = [['violet', 'Violet'], ['blue', 'Blue'], ['orange', 'Orange'], ['teal', 'Teal']];

// The page was coloured before the computer's settings arrived, and they may name another theme. Done on import, so
// it is right before any 3D scene reads the colours.
document.documentElement.dataset.theme = localStorage.getItem(KEY) || 'violet';

export const color = (name = '--accent-text') => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

// for materials that live as long as the page
export function follow(material) {
  const paint = () => material.color.set(color());
  paint();
  addEventListener('j3d-theme', paint);
  return material;
}

function set(id) {
  localStorage.setItem(KEY, id);
  document.documentElement.dataset.theme = id;
  document.querySelector('meta[name=theme-color]').content = color('--panel');
  dispatchEvent(new Event('j3d-theme'));
}

export function init(box) {
  const current = () => document.documentElement.dataset.theme;
  const mark = () => { for (const b of box.children) b.classList.toggle('active', b.dataset.theme === current()); };
  box.replaceChildren(...THEMES.map(([id, label]) => {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: label });
    b.dataset.theme = id;
    b.onclick = () => { set(id); mark(); };
    return b;
  }));
  mark();
  document.querySelector('meta[name=theme-color]').content = color('--panel');
}

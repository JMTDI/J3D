// Bottom bar on model pages opened from J3D. It presses the site's own download button, one per tap, so the site's
// sign-in and checks work as usual. J3D's Downloads watcher imports whatever gets saved.

// J3D opens pages with #j3d; the flag is remembered because sites drop the hash as you move around them.
if (location.hash === '#j3d') sessionStorage.setItem('j3d', '1');

const SKIP = /\b(all|zip|app|apps|studio|slicer|software|handy)\b/i;
const siteButtons = () => [...document.querySelectorAll('button, a')].filter(el => {
  const text = (el.textContent.trim() || el.getAttribute('aria-label') || el.title || '').replace(/\s+/g, ' ');
  return /^download\b/i.test(text) && !SKIP.test(text) && !el.disabled && el.getClientRects().length > 0;
});

function addBar() {
  const host = document.createElement('div');
  host.id = 'j3d-bar';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>
      div { position: fixed; left: 0; right: 0; bottom: 0; z-index: 2147483647; padding: 10px 14px; background: #14161c; border-top: 1px solid #333; font: 13px system-ui, sans-serif; color: #aab; text-align: center; }
      button { width: 100%; min-height: 44px; border: 0; border-radius: 10px; background: #00ae42; color: #fff; font: 600 15px system-ui, sans-serif; cursor: pointer; }
      p { margin: 6px 0 0; }
    </style>
    <div><button type="button">Download to J3D</button><p></p></div>`;
  const button = root.querySelector('button'), hint = root.querySelector('p');
  const HINT = 'Saved files go into J3D. Complete any sign-in or check the site shows.';
  hint.textContent = HINT;

  let next = 0, path = location.pathname;
  const label = () => {
    if (location.pathname !== path) { path = location.pathname; next = 0; hint.textContent = HINT; }
    const n = siteButtons().length;
    button.textContent = n > 1 ? `Download to J3D (${next % n + 1} of ${n})` : 'Download to J3D';
  };
  button.onclick = () => {
    label();
    const list = siteButtons();
    if (!list.length) { hint.textContent = 'No download button found here. Open the Files tab, or use the site\'s button: it still goes to J3D.'; return; }
    const target = list[next++ % list.length];
    target.scrollIntoView({ block: 'center' });
    target.click();
    hint.textContent = HINT;
    label();
  };

  document.documentElement.append(host);
  document.documentElement.style.paddingBottom = '90px';
  label();
  setInterval(label, 1000);
}

if (sessionStorage.getItem('j3d')) addEventListener('DOMContentLoaded', addBar);

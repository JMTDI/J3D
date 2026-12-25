// Settings are pulled from the server before the app starts, because its modules read them while loading.
import { startSync } from './sync.js';

// signed out meanwhile (the password changed): reloading shows the sign-in page
const real = window.fetch.bind(window);
window.fetch = async (...args) => {
  const r = await real(...args);
  if (r.status === 401 && r.headers.get('X-J3D-Signin')) location.reload();
  return r;
};

// a new build removes the files an open page would still fetch later; reloading gets the new ones (the plate is saved).
// Once a minute at most, so a file that is really missing can't loop.
addEventListener('vite:preloadError', () => {
  if (Date.now() - (+sessionStorage.getItem('reloaded') || 0) < 60000) return;
  sessionStorage.setItem('reloaded', Date.now());
  location.reload();
});

await startSync();
await import('./main.js');

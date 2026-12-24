// Settings are pulled from the server before the app starts, because its modules read them while loading.
import { startSync } from './sync.js';

// signed out meanwhile (the password changed): reloading shows the sign-in page
const real = window.fetch.bind(window);
window.fetch = async (...args) => {
  const r = await real(...args);
  if (r.status === 401 && r.headers.get('X-J3D-Signin')) location.reload();
  return r;
};

await startSync();
await import('./main.js');

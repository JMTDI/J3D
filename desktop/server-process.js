// The desktop app's J3D server, in its own process so it can be restarted and never freezes the window.
import { serve } from '../server/serve.js';
import { flushFreecad } from '../server/fcsession.js';
import { PORT } from './discover.js';

const report = message => process.parentPort.postMessage(message);
let server;
try {
  for (let port = PORT; !server; port++) {
    server = await serve({ port }).catch(e => {
      if (e.code !== 'EADDRINUSE' || port >= PORT + 9) throw e;
    });
  }
  report({ port: server.address().port });
} catch (e) {
  report({ error: e.message });
}

process.parentPort.on('message', async ({ data }) => {
  if (data !== 'stop') return;
  await Promise.race([flushFreecad(), new Promise(r => setTimeout(r, 8000))]);
  if (!server) process.exit(0);
  server.closeAllConnections();
  server.close(() => process.exit(0));
});

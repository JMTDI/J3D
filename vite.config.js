import { ownNames } from './server/access.js';
import { bridge } from './server/bridge.js';

const j3d = bridge();
function plugin() {
  const use = (s, port) => { j3d.prepare(); j3d.guardSocket(s); s.middlewares.use(j3d.handler); j3d.attach(s.httpServer, port); };
  return {
    name: 'j3d-bridge',
    configureServer(s) { use(s, () => s.config.server.port); },
    configurePreviewServer(s) { use(s, () => s.config.preview.port); },
  };
}

// J3D_LAN=1 serves the app on the home network (iPad, phone).
const lan = !!process.env.J3D_LAN;
// .ts.net is this computer's Tailscale name, used with `tailscale serve`; Vite lets any IP address through itself
const allowedHosts = ['.ts.net', ...ownNames()];

export default {
  plugins: [plugin()],
  // the desktop app and other computers look for J3D on 6978, however it was started
  server: { port: 6978, host: lan ? true : 'localhost', allowedHosts },
  preview: { port: 6978, host: lan ? true : 'localhost', allowedHosts },
};

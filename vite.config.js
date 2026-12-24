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

export default {
  plugins: [plugin()],
  // .ts.net is this computer's Tailscale name, used with `tailscale serve`
  server: { host: lan ? true : 'localhost', allowedHosts: lan ? true : ['.ts.net'] },
  preview: { host: lan ? true : 'localhost', allowedHosts: lan ? true : ['.ts.net'] },
};

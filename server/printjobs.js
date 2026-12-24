// Routes for alerts and the print watcher, spools and print history. vite.config.js has already checked who asks.
import * as history from './history.js';
import * as monitor from './monitor.js';
import * as spools from './spools.js';

export async function handle(url, req, res, { body, json }) {
  const route = url.pathname.replace(/^\/api\//, '');
  if (!/^(monitor|spools|history)(\/|$)/.test(route)) return false;
  const q = url.searchParams, post = req.method === 'POST';
  const input = async () => JSON.parse((await body(req)).toString() || '{}');
  const binary = (buf, type) => {
    if (!buf) return json(res, 404, { error: 'not found' });
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(buf);
  };
  try {
    switch (`${post ? 'POST' : 'GET'} ${route}`) {
      case 'GET monitor/status': json(res, 200, await monitor.status()); break;
      case 'POST monitor/config': await monitor.setConfig(await input()); json(res, 200, await monitor.status()); break;
      case 'POST monitor/test': {
        const target = monitor.cleanNtfy(await input());
        if (!target.topic) throw new Error('Choose a topic first');
        await monitor.push(target, 'J3D test', 'Phone alerts are working.');
        json(res, 200, { ok: true });
        break;
      }
      case 'GET monitor/events': json(res, 200, await monitor.events(q.has('since') ? +q.get('since') : -1)); break;
      case 'POST monitor/check': json(res, 200, await monitor.checkNow(q.get('printer'))); break;
      case 'POST monitor/vision': json(res, 200, await monitor.testVision()); break;
      case 'GET monitor/frame': binary(monitor.picture(q.get('printer')), 'image/jpeg'); break;

      case 'GET spools': json(res, 200, await spools.list()); break;
      case 'POST spools': {
        const a = await input();
        if (a.action === 'save') await spools.save(a.spool || {});
        else if (a.action === 'remove') await spools.remove(a.id);
        else if (a.action === 'assign') await spools.assign(a.printerId, a.slot, a.spoolId);
        else throw new Error('unknown action');
        json(res, 200, await spools.list());
        break;
      }

      case 'GET history': json(res, 200, { entries: await history.list() }); break;
      case 'POST history': {
        // body: a 4-byte length, that much JSON, then the sliced file
        const raw = await body(req), n = raw.readUInt32LE(0);
        const entry = await history.add(JSON.parse(raw.subarray(4, 4 + n).toString()), raw.subarray(4 + n));
        monitor.wake();
        json(res, 200, { entry });
        break;
      }
      case 'POST history/edit': json(res, 200, { entry: await history.edit(await input()) }); break;
      case 'POST history/remove': await history.remove((await input()).id); json(res, 200, { ok: true }); break;
      case 'GET history/file': binary((await history.file(q.get('id')))?.buf, 'application/octet-stream'); break;
      case 'GET history/thumb': binary(await history.thumbnail(q.get('id')), 'image/jpeg'); break;
      default: json(res, 404, { error: 'not found' });
    }
  } catch (e) { json(res, 400, { error: e.message }); }
  return true;
}

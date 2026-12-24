// Uses a running J3D for real: slices a cube for two printers and builds a part in CAD. CI runs it against each
// packaged app, to show that what the app carries inside it works with nothing else installed.
const cube = () => {
  const p = [[0, 0, 0], [20, 0, 0], [20, 20, 0], [0, 20, 0], [0, 0, 20], [20, 0, 20], [20, 20, 20], [0, 20, 20]];
  const faces = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7];
  let stl = 'solid a\n';
  for (let i = 0; i < faces.length; i += 3) stl += `facet normal 0 0 0\nouter loop\n${faces.slice(i, i + 3).map(v => `vertex ${p[v].join(' ')}`).join('\n')}\nendloop\nendfacet\n`;
  return Buffer.from(stl + 'endsolid a\n');
};

export async function check(base) {
  const ask = async (path, body) => {
    const res = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', body, signal: AbortSignal.timeout(600000) });
    const data = Buffer.from(await res.arrayBuffer());
    if (!res.ok) throw new Error(`${path}: ${res.status} ${data.toString().slice(0, 500)}`);
    return data;
  };
  for (const model of ['ad5x', 'ender3v3se']) {
    const query = Buffer.from(`model=${model}`), length = Buffer.alloc(4);
    length.writeUInt32LE(query.length);
    const gcode = (await ask('/api/slice', Buffer.concat([length, query, cube()]))).toString();
    if ((gcode.match(/^G1 /gm) || []).length < 100) throw new Error(`${model}: slicing gave no toolpaths`);
    console.log(`OK: sliced for ${model} (${gcode.length} bytes of G-code)`);
  }
  const rpc = async (method, params = {}) => {
    const r = JSON.parse(await ask('/api/fc/rpc', JSON.stringify({ method, params })));
    if (r.error) throw new Error(`CAD ${method}: ${r.error}`);
    return r;
  };
  await rpc('new');
  const box = (await rpc('add', { kind: 'box', params: { Length: 20, Width: 20, Height: 10 }, pos: [0, 0, 0] })).created[0];
  const volume = (await rpc('mesh', { objs: [box] })).bodies[0].volume;
  if (Math.abs(volume - 4000) > 1) throw new Error(`CAD: the box has volume ${volume}`);
  // a STEP file out of CAD and back in as a mesh, as importing one does
  const step = await ask('/api/fc/export?fmt=step');
  const stl = await ask('/api/fc/mesh?name=part.step', step);
  if (stl.length < 100) throw new Error('CAD: the STEP file did not convert');
  console.log('OK: CAD built a part, exported STEP and read it back');
}

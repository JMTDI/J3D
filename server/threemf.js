// Writes an OrcaSlicer-readable 3MF project: one object per plate object, with extra volumes for
// modifiers (per-region settings) and support blockers / enforcers, plus per-object settings and filament slot.
import { crc32, inflateRawSync } from 'node:zlib';

const ROLES = { part: 'normal_part', modifier: 'modifier_part', blocker: 'support_blocker', enforcer: 'support_enforcer' };
const NS = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';
const uuid = n => `${n.toString(16).padStart(8, '0')}-61cb-4c03-9d28-80fed5dfa1dc`;
// Without a bed in the file, Orca places 3MF build items 10 mm further along X and Y than their transform says
// (measured on the AD5X profile).
const ORIGIN = 10;
const KEY = /^[a-z][a-z0-9_]*$/;
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

function zip(files) {
  const parts = [], central = [];
  let off = 0;
  for (const [name, data] of files) {
    const n = Buffer.from(name), d = Buffer.from(data), crc = crc32(d);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt32LE(crc, 14);
    h.writeUInt32LE(d.length, 18); h.writeUInt32LE(d.length, 22); h.writeUInt16LE(n.length, 26);
    parts.push(h, n, d);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(d.length, 20); c.writeUInt32LE(d.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42);
    central.push(c, n);
    off += 30 + n.length + d.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, end]);
}

const settingLines = (settings, type) => Object.entries(settings || {})
  .filter(([k, v]) => KEY.test(k) && !/^(inherits|name|from|version|instantiation)$/.test(k) && !k.includes('gcode') && String(v).length < 500)
  .map(([k, v]) => `${type}<metadata key="${k}" value="${esc(v)}"/>`).join('\n');

// plate: { objects: [{ name, extruder, settings, volumes: [{ role, name, settings, tris: number[] }] }] }
// tris are flat x,y,z triples (three per triangle) in millimetres, bed coordinates, Z up.
// Layout follows OrcaSlicer's own 3MF: each volume is a mesh object, each plate object assembles them as components.
// plate.bed ({ printable_area, printable_height, bed_exclude_area }) tells Orca which bed the coordinates are for;
// without it Orca assumes another size and shifts everything on most printers.
export function build3mf(plate) {
  const shift = plate.bed ? 0 : ORIGIN;
  let res = '', build = '', cfg = '', inst = '', next = 1;
  const files = [];
  plate.objects.forEach((o, oi) => {
    const main = o.volumes.filter(v => (v.role || 'part') === 'part');
    const lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
    for (const v of main.length ? main : o.volumes) for (let i = 0; i + 2 < v.tris.length; i += 3) {
      for (const k of [0, 1]) { lo[k] = Math.min(lo[k], v.tris[i + k]); hi[k] = Math.max(hi[k], v.tris[i + k]); }
    }
    const cx = (lo[0] + hi[0]) / 2 || 0, cy = (lo[1] + hi[1]) / 2 || 0;
    const ids = [];
    let parts = '';
    o.volumes.forEach((v, vi) => {
      const id = next++;
      ids.push(id);
      const index = new Map();
      let verts = '', tri = '';
      const vid = (x, y, z) => {
        const key = `${x.toFixed(4)},${y.toFixed(4)},${z.toFixed(4)}`;
        let n = index.get(key);
        if (n === undefined) { n = index.size; index.set(key, n); verts += `     <vertex x="${+x.toFixed(4)}" y="${+y.toFixed(4)}" z="${+z.toFixed(4)}"/>\n`; }
        return n;
      };
      for (let i = 0; i + 8 < v.tris.length; i += 9) {
        const n = [0, 1, 2].map(k => vid(+v.tris[i + k * 3] - cx, +v.tris[i + k * 3 + 1] - cy, +v.tris[i + k * 3 + 2]));
        if (n[0] !== n[1] && n[1] !== n[2] && n[0] !== n[2]) tri += `     <triangle v1="${n[0]}" v2="${n[1]}" v3="${n[2]}"/>\n`;
      }
      files.push([`3D/Objects/object_${id}.model`, `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="${NS}" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">\n <metadata name="OrcaSlicer">2.5.4</metadata>\n <metadata name="BambuStudio:3mfVersion">1</metadata>\n <metadata name="Title"></metadata>\n <resources>\n  <object id="${id}" p:UUID="${uuid(id)}" type="model">\n   <mesh>\n    <vertices>\n${verts}    </vertices>\n    <triangles>\n${tri}    </triangles>\n   </mesh>\n  </object>\n </resources>\n <build/>\n</model>\n`]);
      const role = ROLES[v.role] || ROLES.part;
      parts += `    <part id="${id}" subtype="${role}">
     <metadata key="name" value="${esc(v.name || role.replace('_', ' ') + ' ' + (vi + 1))}"/>
     <metadata key="matrix" value="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1"/>
${settingLines(v.settings, '     ')}
    </part>
`;
    });
    const asm = next++;
    res += ` <object id="${asm}" p:UUID="${uuid(asm + 2000)}" type="model">\n  <components>\n${ids.map(i => `   <component p:path="/3D/Objects/object_${i}.model" objectid="${i}" p:UUID="${uuid(i + 1000)}" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>\n`).join('')}  </components>\n </object>\n`;
    build += `  <item objectid="${asm}" p:UUID="${uuid(asm + 3000)}" transform="1 0 0 0 1 0 0 0 1 ${cx - shift} ${cy - shift} 0" printable="1"/>\n`;
    cfg += `  <object id="${asm}">
   <metadata key="name" value="${esc(o.name || 'Object ' + (oi + 1))}"/>
   <metadata key="extruder" value="${Math.max(1, Math.min(16, Math.round(+o.extruder) || 1))}"/>
${settingLines(o.settings, '   ')}
${parts}  </object>
`;
    inst += `    <model_instance>\n     <metadata key="object_id" value="${asm}"/>\n     <metadata key="instance_id" value="0"/>\n    </model_instance>\n`;
  });
  const rels = files.map((f, i) => `<Relationship Target="/${f[0]}" Id="rel-${i + 1}" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>`).join('');
  return zip([
    ...files,
    ...(plate.bed ? [['Metadata/project_settings.config', JSON.stringify({ ...plate.bed, from: 'project', name: 'project_settings', version: '2.5.4' })]] : []),
    ['3D/_rels/3dmodel.model.rels', `<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`],
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/><Default Extension="config" ContentType="text/xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'],
    ['3D/3dmodel.model', `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="${NS}" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">\n <metadata name="Application">BambuStudio-02.08.01.55</metadata>\n <metadata name="OrcaSlicer">2.5.4</metadata>\n <metadata name="BambuStudio:3mfVersion">1</metadata>\n <metadata name="Title"></metadata>\n <resources>\n${res} </resources>\n <build p:UUID="2c7c17d8-22b5-4d84-8835-1976022ea369">\n${build} </build>\n</model>\n`],
    ['Metadata/model_settings.config', `<?xml version="1.0" encoding="UTF-8"?>\n<config>\n${cfg}  <plate>\n    <metadata key="plater_id" value="1"/>\n    <metadata key="plater_name" value=""/>\n    <metadata key="locked" value="false"/>\n${inst}  </plate>\n</config>\n`],
  ]);
}

export function unzip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('Not a 3MF (zip) file');
  const out = new Map();
  let p = buf.readUInt32LE(e + 16);
  for (let n = buf.readUInt16LE(e + 10); n > 0; n--) {
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nl = buf.readUInt16LE(p + 28), xl = buf.readUInt16LE(p + 30), cl = buf.readUInt16LE(p + 32), lo = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl);
    const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
    const raw = buf.subarray(start, start + csize);
    if (method === 0 || method === 8) out.set(name.replace(/^\//, ''), () => (method === 0 ? raw : inflateRawSync(raw)).toString('utf8'));
    p += 46 + nl + xl + cl;
  }
  return out;
}

const attr = (tag, name) => new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(tag)?.[1];
const unesc = t => t.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const mat = t => { const m = (t || '1 0 0 0 1 0 0 0 1 0 0 0').trim().split(/\s+/).map(Number); return m.length === 12 && m.every(Number.isFinite) ? m : [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]; };
const apply = (m, x, y, z) => [x * m[0] + y * m[3] + z * m[6] + m[9], x * m[1] + y * m[4] + z * m[7] + m[10], x * m[2] + y * m[5] + z * m[8] + m[11]];

function objectsOf(xml) {
  const res = new Map();
  for (const m of xml.matchAll(/<object\b([^>]*)>([\s\S]*?)<\/object>/g)) {
    const id = attr(m[1], 'id'), body = m[2], o = { comps: [] };
    const mesh = /<mesh>([\s\S]*?)<\/mesh>/.exec(body);
    if (mesh) {
      const v = [...mesh[1].matchAll(/<vertex\b([^>]*)\/>/g)].map(t => [+attr(t[1], 'x'), +attr(t[1], 'y'), +attr(t[1], 'z')]);
      o.tris = [...mesh[1].matchAll(/<triangle\b([^>]*)\/>/g)].map(t => [+attr(t[1], 'v1'), +attr(t[1], 'v2'), +attr(t[1], 'v3')]).map(t => t.map(i => v[i]));
    }
    for (const c of body.matchAll(/<component\b([^>]*)\/>/g)) o.comps.push({ id: attr(c[1], 'objectid'), path: (attr(c[1], 'p:path') || '').replace(/^\//, ''), m: mat(attr(c[1], 'transform')) });
    res.set(id, o);
  }
  return res;
}

// Reads an OrcaSlicer / J3D 3MF into a plate (see build3mf): meshes in bed coordinates, Z up.
export function read3mf(buf) {
  const files = unzip(buf), get = n => files.get(n)?.();
  const main = get('3D/3dmodel.model');
  if (!main) throw new Error('3MF has no 3D model');
  const local = objectsOf(main), cache = new Map();
  const cfgXml = get('Metadata/model_settings.config') || '';
  const cfg = new Map();
  for (const o of cfgXml.matchAll(/<object\b([^>]*)>([\s\S]*?)<\/object>/g)) {
    const meta = t => Object.fromEntries([...t.matchAll(/<metadata\b([^>]*)\/>/g)].map(m => [attr(m[1], 'key'), unesc(attr(m[1], 'value') ?? '')]));
    const parts = new Map([...o[2].matchAll(/<part\b([^>]*)>([\s\S]*?)<\/part>/g)].map(p => [attr(p[1], 'id'), { subtype: attr(p[1], 'subtype'), meta: meta(p[2]) }]));
    cfg.set(attr(o[1], 'id'), { meta: meta(o[2].replace(/<part\b[\s\S]*?<\/part>/g, '')), parts });
  }
  const RESERVED = new Set(['name', 'extruder', 'matrix', 'source_file', 'source_object_id', 'source_volume_id', 'source_offset_x', 'source_offset_y', 'source_offset_z', 'source_in_inches', 'source_in_meters', 'mesh_stat', 'volume_type', 'face_count']);
  const settingsOf = m => Object.fromEntries(Object.entries(m).filter(([k]) => /^[a-z][a-z0-9_]*$/.test(k) && !RESERVED.has(k)));
  // only J3D's own earlier exports (object settings but no bed) were written shifted
  const shift = files.has('Metadata/model_settings.config') && !files.has('Metadata/project_settings.config') ? ORIGIN : 0;
  const ROLE = { normal_part: 'part', modifier_part: 'modifier', support_blocker: 'blocker', support_enforcer: 'enforcer' };
  const objects = [];
  let skipped = 0;
  for (const it of main.matchAll(/<item\b([^>]*)\/>/g)) {
    const id = attr(it[1], 'objectid'), im = mat(attr(it[1], 'transform')), o = local.get(id);
    if (!o) continue;
    const c = cfg.get(id) || { meta: {}, parts: new Map() };
    const vols = [];
    const world = (tris, cm) => tris.flatMap(t => t.flatMap(v => { const w = apply(im, ...apply(cm, ...v)); return [w[0] + shift, w[1] + shift, w[2]]; }));
    const addVolume = (pid, tris, cm) => {
      const pc = c.parts.get(pid);
      // a negative part is a hole; J3D can't cut it, and printing it solid would be worse
      if (pc?.subtype === 'negative_part') { skipped++; return; }
      vols.push({ role: ROLE[pc?.subtype] || 'part', name: pc?.meta.name, extruder: +pc?.meta.extruder || 0, settings: settingsOf(pc?.meta || {}), tris: world(tris, cm) });
    };
    if (o.tris) addVolume(id, o.tris, mat());
    for (const comp of o.comps) {
      const target = comp.path ? (cache.get(comp.path) || cache.set(comp.path, objectsOf(get(comp.path) || '')).get(comp.path)).get(comp.id) : local.get(comp.id);
      if (target?.tris) addVolume(comp.id, target.tris, comp.m);
    }
    if (vols.length) objects.push({ name: c.meta.name || `Object ${objects.length + 1}`, extruder: +c.meta.extruder || 1, settings: settingsOf(c.meta), volumes: vols });
  }
  if (!objects.length) throw new Error('No printable objects found in the 3MF');
  return { objects, skipped };
}

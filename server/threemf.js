// Writes an OrcaSlicer-readable 3MF project: one object per plate object, with extra volumes for
// modifiers (per-region settings) and support blockers / enforcers, plus per-object settings and filament slot.
import { crc32, inflateRawSync } from 'node:zlib';
import { plateOrigin } from '../src/printers.js';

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

// Painted colours, supports and seams: one string per triangle, in OrcaSlicer's split-tree encoding (see src/paint.js).
// volume.paint = { color, supports, seam }, each { triangle index: string }. PrusaSlicer's names are read too.
const PAINT = { color: ['paint_color', 'slic3rpe:mmu_segmentation'], supports: ['paint_supports', 'slic3rpe:custom_supports'], seam: ['paint_seam', 'slic3rpe:custom_seam'] };
const paintAttrs = (paint, i) => Object.entries(PAINT)
  .map(([layer, [name]]) => (/^[0-9A-F]+$/i.test(paint?.[layer]?.[i] ?? '') ? ` ${name}="${paint[layer][i]}"` : '')).join('');
function readPaint(tags) {
  const out = {};
  tags.forEach((tag, i) => {
    if (!tag.includes('paint_') && !tag.includes('slic3rpe:')) return;
    for (const [layer, names] of Object.entries(PAINT)) {
      const s = names.map(n => attr(tag, n)).find(Boolean);
      if (s) (out[layer] ||= {})[i] = s;
    }
  });
  return Object.keys(out).length ? out : undefined;
}

const settingLines = (settings, type) => Object.entries(settings || {})
  .filter(([k, v]) => KEY.test(k) && !/^(inherits|name|from|version|instantiation)$/.test(k) && !/gcode|plugin/.test(k) && String(v).length < 500)
  .map(([k, v]) => `${type}<metadata key="${k}" value="${esc(v)}"/>`).join('\n');

// plate: { objects: [{ name, extruder, settings, volumes: [{ role, name, settings, tris: number[] }] }] }
// tris are flat x,y,z triples (three per triangle) in millimetres, bed coordinates, Z up.
// Layout follows OrcaSlicer's own 3MF: each volume is a mesh object, each plate object assembles them as components.
// plate.bed ({ printable_area, printable_height, bed_exclude_area }) tells Orca which bed the coordinates are for;
// without it Orca assumes another size and shifts everything on most printers.
// plate.events ([{ z, type: 'pause' | 'filament' | 'gcode', gcode?, filament?, color? }]) happen before the layer whose
// top is z: a pause, a change to another filament slot, or custom G-code (which may span several lines).
// For a project with several plates, plate.plates = [{ name, events }] and each object says which one it is on
// (object.plate, from 0), with its triangles already moved to where Orca lays that plate out (printers.js plateOrigin).
export function build3mf(plate) {
  const shift = plate.bed ? 0 : ORIGIN;
  const plates = plate.plates?.length ? plate.plates : [{ name: '', events: plate.events }];
  const inst = plates.map(() => '');
  let res = '', build = '', cfg = '', next = 1;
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
        if (n[0] !== n[1] && n[1] !== n[2] && n[0] !== n[2]) tri += `     <triangle v1="${n[0]}" v2="${n[1]}" v3="${n[2]}"${paintAttrs(v.paint, i / 9)}/>\n`;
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
    inst[Math.min(plates.length - 1, Math.max(0, o.plate | 0))] += `    <model_instance>\n     <metadata key="object_id" value="${asm}"/>\n     <metadata key="instance_id" value="0"/>\n    </model_instance>\n`;
  });
  const events = plates.map((p, i) => ({ id: i + 1, list: p.events || [] })).filter(p => p.list.length);
  const plateCfg = plates.map((p, i) => `  <plate>\n    <metadata key="plater_id" value="${i + 1}"/>\n    <metadata key="plater_name" value="${esc(p.name || '')}"/>\n    <metadata key="locked" value="false"/>\n${inst[i]}  </plate>\n`).join('');
  const rels = files.map((f, i) => `<Relationship Target="/${f[0]}" Id="rel-${i + 1}" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>`).join('');
  return zip([
    ...files,
    // without an exclude area (even an empty one) Orca's command line moves objects aside when it adds a prime tower
    ...(plate.bed ? [['Metadata/project_settings.config', JSON.stringify({ ...plate.bed, bed_exclude_area: plate.bed.bed_exclude_area?.length ? plate.bed.bed_exclude_area : ['0x0'], from: 'project', name: 'project_settings', version: '2.5.4' })]] : []),
    ...(events.length ? [['Metadata/custom_gcode_per_layer.xml', layerEvents(events)]] : []),
    ['3D/_rels/3dmodel.model.rels', `<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`],
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/><Default Extension="config" ContentType="text/xml"/></Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'],
    ['3D/3dmodel.model', `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="${NS}" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">\n <metadata name="Application">BambuStudio-02.08.01.55</metadata>\n <metadata name="OrcaSlicer">2.5.4</metadata>\n <metadata name="BambuStudio:3mfVersion">1</metadata>\n <metadata name="Title"></metadata>\n <resources>\n${res} </resources>\n <build p:UUID="2c7c17d8-22b5-4d84-8835-1976022ea369">\n${build} </build>\n</model>\n`],
    ['Metadata/model_settings.config', `<?xml version="1.0" encoding="UTF-8"?>\n<config>\n${cfg}${plateCfg}</config>\n`],
  ]);
}

// Orca's CustomGCode types
const EVENT_TYPE = { pause: 1, filament: 2, gcode: 4 };
const attrText = s => esc(s).replace(/\n/g, '&#10;').replace(/\r/g, '');
// plates: [{ id, list }]
function layerEvents(plates) {
  const xml = plates.map(({ id, list }) => {
    const layers = list.filter(e => Object.hasOwn(EVENT_TYPE, e.type) && Number.isFinite(+e.z) && +e.z > 0).sort((a, b) => a.z - b.z)
      .map(e => {
        const slot = Math.max(1, Math.min(16, Math.round(+e.filament) || 1));
        const color = /^#[0-9a-f]{6}$/i.test(e.color) ? e.color : '';
        const code = e.type === 'gcode' ? String(e.gcode || '') : '';
        return `<layer top_z="${+e.z}" type="${EVENT_TYPE[e.type]}" extruder="${slot}" color="${color}" extra="${attrText(code)}" gcode="${attrText(code)}"/>`;
      });
    const mode = list.some(e => e.type === 'filament') ? 'MultiAsSingle' : 'SingleExtruder';
    return `<plate>\n<plate_info id="${id}"/>\n${layers.join('\n')}\n<mode value="${mode}"/>\n</plate>\n`;
  }).join('');
  return `<?xml version="1.0" encoding="utf-8"?>\n<custom_gcodes_per_layer>\n${xml}</custom_gcodes_per_layer>\n`;
}

// The other way round: each plate's events by plate id. Colour changes (Orca type 0) come back as pauses.
function readEvents(xml) {
  const out = new Map();
  const text = v => unesc(String(v ?? '').replace(/&#10;/g, '\n'));
  for (const p of xml.matchAll(/<plate>([\s\S]*?)<\/plate>/g)) {
    const list = [...p[1].matchAll(/<layer\b([^>]*?)\/>/g)].map(([, t]) => {
      const z = Number(attr(t, 'top_z')), type = attr(t, 'type'), color = attr(t, 'color') || '';
      if (type === '0') return { z, type: 'pause', colorChange: true, color };
      if (type === '1') return { z, type: 'pause' };
      if (type === '2') return { z, type: 'filament', filament: Math.max(1, Math.min(4, Number(attr(t, 'extruder')) || 1)), color };
      const code = text(attr(t, 'extra') || attr(t, 'gcode'));
      return type === '4' && code ? { z, type: 'gcode', gcode: code } : null;
    }).filter(e => e && e.z > 0);
    out.set(/<plate_info\b[^>]*\bid="(\d+)"/.exec(p[1])?.[1] || '1', list);
  }
  return out;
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

// Each model part says which unit its vertices and the moves in its transforms are in; here they become millimetres.
const UNITS = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 };
const unitOf = xml => UNITS[attr(/<model\b([^>]*)>/.exec(xml)?.[1] || '', 'unit')] || 1;
const inMm = (m, unit) => m.map((v, i) => (i < 9 ? v : v * unit));

function objectsOf(xml) {
  const res = new Map(), unit = unitOf(xml);
  for (const m of xml.matchAll(/<object\b([^>]*)>([\s\S]*?)<\/object>/g)) {
    const id = attr(m[1], 'id'), body = m[2], o = { comps: [] };
    const mesh = /<mesh>([\s\S]*?)<\/mesh>/.exec(body);
    if (mesh) {
      const v = [...mesh[1].matchAll(/<vertex\b([^>]*)\/>/g)].map(t => [attr(t[1], 'x') * unit, attr(t[1], 'y') * unit, attr(t[1], 'z') * unit]);
      const tags = [...mesh[1].matchAll(/<triangle\b([^>]*)\/>/g)].map(t => t[1]);
      o.tris = tags.map(t => [+attr(t, 'v1'), +attr(t, 'v2'), +attr(t, 'v3')].map(i => v[i]));
      o.paint = readPaint(tags);
    }
    for (const c of body.matchAll(/<component\b([^>]*)\/>/g)) o.comps.push({ id: attr(c[1], 'objectid'), path: (attr(c[1], 'p:path') || '').replace(/^\//, ''), m: inMm(mat(attr(c[1], 'transform')), unit) });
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
    const id = attr(it[1], 'objectid'), im = inMm(mat(attr(it[1], 'transform')), unitOf(main)), o = local.get(id);
    if (!o) continue;
    const c = cfg.get(id) || { meta: {}, parts: new Map() };
    const vols = [];
    const world = (tris, cm) => tris.flatMap(t => t.flatMap(v => { const w = apply(im, ...apply(cm, ...v)); return [w[0] + shift, w[1] + shift, w[2]]; }));
    const addVolume = (pid, { tris, paint }, cm) => {
      const pc = c.parts.get(pid);
      // a negative part is a hole; J3D can't cut it, and printing it solid would be worse
      if (pc?.subtype === 'negative_part') { skipped++; return; }
      vols.push({ role: ROLE[pc?.subtype] || 'part', name: pc?.meta.name, extruder: +pc?.meta.extruder || 0, settings: settingsOf(pc?.meta || {}), tris: world(tris, cm), paint });
    };
    if (o.tris) addVolume(id, o, mat());
    for (const comp of o.comps) {
      const target = comp.path ? (cache.get(comp.path) || cache.set(comp.path, objectsOf(get(comp.path) || '')).get(comp.path)).get(comp.id) : local.get(comp.id);
      if (target?.tris) addVolume(comp.id, target, comp.m);
    }
    if (vols.length) objects.push({ name: c.meta.name || `Object ${objects.length + 1}`, extruder: +c.meta.extruder || 1, settings: settingsOf(c.meta), volumes: vols, id });
  }
  if (!objects.length) throw new Error('No printable objects found in the 3MF');
  return { ...platesOf(objects, cfgXml, get), skipped };
}

// Sorts the objects onto their plates, taking each plate's offset back out of the coordinates.
function platesOf(objects, cfgXml, get) {
  const found = [...cfgXml.matchAll(/<plate>([\s\S]*?)<\/plate>/g)].map((p, i) => ({
    id: /key="plater_id" value="(\d+)"/.exec(p[1])?.[1] || String(i + 1),
    name: unesc(/key="plater_name" value="([^"]*)"/.exec(p[1])?.[1] || ''),
    objects: new Set([...p[1].matchAll(/key="object_id" value="(\d+)"/g)].map(m => m[1])),
  }));
  let bed = null;
  try {
    const area = [JSON.parse(get('Metadata/project_settings.config')).printable_area].flat().join(',').split(',').map(c => c.split('x').map(Number));
    bed = [0, 1].map(k => Math.max(...area.map(c => c[k])) - Math.min(...area.map(c => c[k])));
  } catch { /* no bed in the file */ }
  const events = readEvents(get('Metadata/custom_gcode_per_layer.xml') || '');
  const plates = (found.length ? found : [{ id: '1', name: '' }]).map(p => ({ name: p.name, events: events.get(p.id) || [] }));
  for (const o of objects) {
    const i = Math.max(0, found.findIndex(p => p.objects.has(o.id)));
    if (i && bed?.every(v => v > 0)) {
      const [x, y] = plateOrigin(i, found.length, bed);
      for (const v of o.volumes) for (let k = 0; k < v.tris.length; k += 3) { v.tris[k] -= x; v.tris[k + 1] -= y; }
    }
    o.plate = i;
    delete o.id;
  }
  return { objects, plates };
}

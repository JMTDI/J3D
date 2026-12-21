// FreeCAD solid design: an LLM (or an offline template) describes a part as a feature tree built from
// sketches (constrained outlines padded or pocketed into solids). The tree is the same one you edit in
// the Model panel; headless FreeCAD builds it and the STL is imported into the scene.

// FDM design rules shared by every CAD prompt.
export const PLAYBOOK = `
FDM design rules (apply them without being asked):
- Walls at least 1.2 mm (3 perimeters of a 0.4 mm nozzle is 1.2); features thinner than 0.8 mm do not print. Text and ribs at least 0.8 mm wide and 0.6 mm tall.
- Holes print about 0.2 mm small: screw clearance holes M2 2.4, M3 3.4, M4 4.5, M5 5.5, M6 6.6; press-fit pins and magnets +0.1 to 0.15 mm; heat-set inserts follow their datasheet (M3 about 4.0 mm). Sliding or hinged fits need 0.3 mm clearance per side; snap fits 0.2.
- Keep overhangs under 45 degrees: use chamfers instead of flat ceilings, teardrop or diamond-shaped horizontal holes, bridges under 40 mm.
- Give the part a large flat face on the bed (z=0). Fillet inside corners that carry load (r at least 1 mm); layer lines are the weak direction, so keep tension loads along the layers, not across them.
- Split anything over 200 mm or awkward to print into parts with alignment pins or tongue-and-groove joints.`;

export const CAD_SYSTEM = `You design 3D-printable parts for FreeCAD as a feature tree built from SKETCHES. Reply with ONLY a JSON object (no prose, no markdown fences):
{"name": string, "features": [Feature, ...]}
Units are millimetres, Z is up, the part rests on z=0 and fits within 200 mm. Features run in order; each one adds to or cuts from the solid. The first feature must be an "add".

Sketch features (use these first):
- csketch: constrained sketch pad. {"type":"csketch","op":"add"|"cut","z":start height,"h":pad length,"pts":[[x,y],...],"cons":["H L0","LEN L0 50",...],"circles":[[x,y,r],...]}
  pts is a closed outline (3+ points, in order); line Li runs from point i to point i+1 (the last line closes the outline). circles are round holes through the pad.
  Constraint words: H Li / V Li (horizontal / vertical); PAR Li Lj, PERP Li Lj, EQ Li Lj (equal length); LEN Li mm; DX Li mm / DY Li mm (horizontal / vertical extent); ANG Li deg; FIX Pi x y (pin a point).
  Constrain every sketch fully: H/V on axis-aligned lines, LEN on enough lines to give the size, and FIX P0 x y. Constraints must match the points you give.
- sketch: unconstrained outline pad for curves approximated with many points. {"type":"sketch","op":"add"|"cut","z":..,"h":..,"pts":[[x,y],...]}
- revolve: profile spun around a vertical axis. {"type":"revolve","op":"add"|"cut","x":..,"y":..,"z":..,"pts":[[radius,height],...]}
Modifiers: {"type":"hole","x","y","r","depth":0 (0 = through)}, {"type":"fillet","r","edges":"all"|"vertical"|"top"|"bottom"}, {"type":"chamfer","r","edges"}, {"type":"shell","t"}, {"type":"linear","n","dx","dy","dz"}, {"type":"polar","n","cx","cy","total":360}, {"type":"mirror","plane":"YZ"|"XZ"|"XY","at"}.
Primitives only when no sketch fits: box {x,y,z,w,d,h}, cylinder {x,y,z,r,h}, sphere {x,y,z,r}, cone {x,y,z,r1,r2,h}.
Rules: walls at least 1.2 mm; make the part one connected solid; prefer sketches, pocket cuts (op "cut") and holes over primitives.
Example (box enclosure 80x50x30, 2 mm walls):
{"name":"enclosure","features":[
 {"type":"csketch","op":"add","z":0,"h":30,"pts":[[0,0],[80,0],[80,50],[0,50]],"cons":["H L0","H L2","V L1","V L3","LEN L0 80","LEN L1 50","FIX P0 0 0"],"circles":[]},
 {"type":"csketch","op":"cut","z":2,"h":30,"pts":[[2,2],[78,2],[78,48],[2,48]],"cons":["H L0","H L2","V L1","V L3","LEN L0 76","LEN L1 46","FIX P0 2 2"],"circles":[]},
 {"type":"fillet","r":3,"edges":"vertical"}]}
${PLAYBOOK}`;

const rect = (x, y, w, h, z, ht, op = 'add', circles = []) => ({
  type: 'csketch', op, z, h: ht, pts: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]],
  cons: ['H L0', 'H L2', 'V L1', 'V L3', `LEN L0 ${w}`, `LEN L1 ${h}`, `FIX P0 ${x} ${y}`], circles,
});

const T = {
  enclosure: () => [rect(0, 0, 80, 50, 0, 30), rect(2, 2, 76, 46, 2, 30, 'cut'), { type: 'fillet', r: 3, edges: 'vertical' }],
  bracket: () => [
    { type: 'csketch', op: 'add', z: 0, h: 25, pts: [[0, 0], [50, 0], [50, 4], [4, 4], [4, 40], [0, 40]],
      cons: ['H L0', 'V L1', 'H L2', 'V L3', 'H L4', 'V L5', 'LEN L0 50', 'LEN L1 4', 'LEN L3 36', 'LEN L4 4', 'FIX P0 0 0'], circles: [] },
    { type: 'hole', x: 18, y: 12, r: 2.5, depth: 0 }, { type: 'hole', x: 40, y: 12, r: 2.5, depth: 0 },
  ],
  gear: () => {
    const teeth = 20, rout = 22, rroot = 18, pts = [];
    for (let i = 0; i < teeth; i++) for (const [a, r] of [[0, rroot], [0.2, rout], [0.5, rout], [0.7, rroot]]) {
      const t = (2 * Math.PI / teeth) * (i + a);
      pts.push([+(r * Math.cos(t)).toFixed(2), +(r * Math.sin(t)).toFixed(2)]);
    }
    return [{ type: 'sketch', op: 'add', z: 0, h: 8, pts }, { type: 'hole', x: 0, y: 0, r: 3, depth: 0 }];
  },
  washer: () => [{ type: 'cylinder', op: 'add', x: 0, y: 0, z: 0, r: 15, h: 4 }, { type: 'hole', x: 0, y: 0, r: 6, depth: 0 }],
};

const alias = { box: 'enclosure', case: 'enclosure', housing: 'enclosure', cover: 'enclosure', l: 'bracket', mount: 'bracket', angle: 'bracket', cog: 'gear', sprocket: 'gear', ring: 'washer', spacer: 'washer', nut: 'washer' };

export function offlineFeatures(prompt) {
  const w = prompt.toLowerCase().split(/\W+/);
  const key = w.map(x => (T[x] ? x : alias[x])).find(Boolean) || 'enclosure';
  return { name: key, features: T[key]() };
}

export async function chat({ url, key, model }, messages, asJson = true) {
  const res = await fetch(url.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    signal: AbortSignal.timeout(300000),
    body: JSON.stringify({ ...(model ? { model } : {}), temperature: 0.3, messages }),
  });
  if (!res.ok) throw new Error(`AI request failed (${res.status})`);
  const text = (await res.json()).choices?.[0]?.message?.content ?? '';
  if (!asJson) return text;
  const json = text.match(/\{[\s\S]*\}/);
  if (!json) throw new Error('AI returned no JSON');
  return json[0];
}

// `build(features)` compiles and runs the tree in FreeCAD, throwing on failure; errors go back to the model
// for up to two repairs. Returns { name, features, result, raw, source }.
export async function generateCad(prompt, ai, onStatus = () => {}, history = [], build) {
  if (!ai.url) {
    const o = offlineFeatures(prompt);
    const { features, result } = await build(o.features);
    return { name: o.name, features, result, raw: JSON.stringify(o), source: 'offline' };
  }
  const msgs = [{ role: 'system', content: CAD_SYSTEM }, ...history, { role: 'user', content: prompt }];
  let raw = await chat(ai, msgs);
  for (let i = 0; ; i++) {
    onStatus(i ? `Fixing the sketch (attempt ${i + 1})…` : 'Building the sketch in FreeCAD…');
    try {
      const out = JSON.parse(raw);
      const { features, result } = await build(out.features);
      return { name: String(out.name || prompt.slice(0, 30)).slice(0, 40), features, result, raw, source: 'ai' };
    } catch (e) {
      if (i >= 2) throw e;
      msgs.push({ role: 'assistant', content: raw }, { role: 'user', content: `That failed: ${e.message}\nFix it and reply with the full corrected JSON only.` });
      raw = await chat(ai, msgs);
    }
  }
}

export async function runCad(script) {
  const r = await fetch('/api/freecad/run', { method: 'POST', body: script });
  const out = await r.json();
  if (out.ok === undefined) throw new Error(out.error || 'FreeCAD request failed');
  return out;
}

// ---- CadQuery: the model writes a Python script instead of a feature tree ----

export const CQ_SYSTEM = `You write CadQuery (Python) scripts for 3D-printable parts. Reply with ONLY the script in one \`\`\`python block, no prose.
Rules:
- Start with "import cadquery as cq" (math is also available). No other imports, no file or system access.
- Units are millimetres, Z is up, the part rests on z=0 and fits within 200 mm. Build ONE connected solid.
- Put every design dimension as a plain number on its own line at the top ("width = 60", optional "# comment"), before any other code, so the user can tweak them.
- Assign the finished solid to a variable named result (a cq.Workplane).
- Design for FDM printing: walls at least 1.2 mm, clearance holes +0.4 mm over the screw or part, avoid overhangs steeper than 45 degrees or give them chamfers, flat faces on the bed, fillet or chamfer sharp edges.
Example (rounded box with a lid recess):
\`\`\`python
import cadquery as cq
width = 60
depth = 40
height = 25
wall = 2
radius = 3

result = (
    cq.Workplane("XY").box(width, depth, height, centered=(False, False, False))
    .edges("|Z").fillet(radius)
    .faces(">Z").shell(-wall)
)
\`\`\`
${PLAYBOOK}`;

const CQ = {
  enclosure: `import cadquery as cq
width = 80
depth = 50
height = 30
wall = 2
radius = 3
hole = 5

result = (
    cq.Workplane("XY").box(width, depth, height, centered=(False, False, False))
    .edges("|Z").fillet(radius)
    .faces(">Z").shell(-wall)
    .faces("<Z").workplane().center(width / 2, depth / 2).hole(hole)
)
`,
  bracket: `import cadquery as cq
length = 50
height = 40
width = 25
thickness = 4
hole = 5

base = cq.Workplane("XY").box(length, width, thickness, centered=(False, False, False))
wall = cq.Workplane("XY").box(thickness, width, height, centered=(False, False, False))
result = (
    base.union(wall)
    .faces(">Z[-2]").workplane(centerOption="CenterOfBoundBox").pushPoints([(8, 0), (-8, 0)]).hole(hole)
    .edges("|Y").edges(">Z or <X").fillet(1)
)
`,
  plate: `import cadquery as cq
length = 80
width = 50
thickness = 4
hole = 4.4
inset = 6

result = (
    cq.Workplane("XY").box(length, width, thickness, centered=(False, False, False))
    .faces(">Z").workplane(origin=(0, 0, thickness))
    .pushPoints([(inset, inset), (length - inset, inset), (length - inset, width - inset), (inset, width - inset)])
    .hole(hole)
    .edges("|Z").fillet(inset / 2)
)
`,
  spacer: `import cadquery as cq
outer = 12
inner = 5.4
height = 10

result = cq.Workplane("XY").circle(outer / 2).circle(inner / 2).extrude(height).faces(">Z").chamfer(0.5)
`,
};
const CQ_ALIAS = { box: 'enclosure', case: 'enclosure', housing: 'enclosure', cover: 'enclosure', l: 'bracket', mount: 'bracket', angle: 'bracket', base: 'plate', panel: 'plate', mounting: 'plate', washer: 'spacer', standoff: 'spacer', ring: 'spacer', tube: 'spacer', nut: 'spacer' };

export function offlineCq(prompt) {
  const w = prompt.toLowerCase().split(/\W+/);
  const key = w.map(x => (CQ[x] ? x : CQ_ALIAS[x])).find(Boolean) || 'enclosure';
  return { name: key, code: CQ[key] };
}

const stripFence = t => {
  const m = t.match(/```(?:python|py)?\s*\n([\s\S]*?)```/) || t.match(/```(?:python|py)?\s*\n([\s\S]*)$/);
  return (m ? m[1] : t).trim() + '\n';
};

// `build(code)` runs the script through CadQuery (via FreeCAD) and throws on failure; errors go back for up to two repairs.
export async function generateCq(prompt, ai, onStatus = () => {}, history = [], build) {
  if (!ai.url) {
    const o = offlineCq(prompt);
    const { features, result } = await build(o.code);
    return { name: o.name, features, result, raw: o.code, source: 'offline' };
  }
  const msgs = [{ role: 'system', content: CQ_SYSTEM }, ...history, { role: 'user', content: prompt }];
  let raw = stripFence(await chat(ai, msgs, false));
  for (let i = 0; ; i++) {
    onStatus(i ? `Fixing the script (attempt ${i + 1})…` : 'Running the CadQuery script…');
    try {
      const { features, result } = await build(raw);
      return { name: prompt.slice(0, 30), features, result, raw, source: 'ai' };
    } catch (e) {
      if (i >= 2) throw e;
      msgs.push({ role: 'assistant', content: '```python\n' + raw + '```' }, { role: 'user', content: `That failed: ${e.message}\nFix it and reply with the full corrected script in one python block only.` });
      raw = stripFence(await chat(ai, msgs, false));
    }
  }
}

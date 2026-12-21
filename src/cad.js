// FreeCAD solid design: an LLM (or an offline template) writes a restricted FreeCAD Part script,
// the dev server runs it in headless FreeCAD, and the resulting STL is imported into the scene.

export const CAD_SYSTEM = `You write FreeCAD Part-workbench Python that builds ONE printable solid. Reply with ONLY the code (no prose, no markdown fences).
Rules:
- Units are millimetres, Z is up, the model rests on z=0 and must fit within 200mm.
- Available names (no imports needed): Part, Vector, math, FreeCAD. "import math"/"import Part" are also allowed. No other imports, no file access, no names starting with "_".
- Use Part.makeBox(l,w,h,Vector), Part.makeCylinder(r,h,Vector,Vector(0,0,1)), Part.makeSphere, Part.makeCone, Part.makeTorus, Part.makePolygon + Part.Face + extrude(Vector(0,0,h)), .fuse(), .cut(), .common(), .makeFillet(r, edges), .makeChamfer().
- Use named parameters at the top for dimensions. Make walls at least 1.2mm thick.
- Assign the final shape to a variable named result.
Example:
L, W, H, wall = 80, 50, 30, 2
body = Part.makeBox(L, W, H)
cavity = Part.makeBox(L - 2*wall, W - 2*wall, H, Vector(wall, wall, wall))
result = body.cut(cavity)`;

const T = {
  enclosure: `L, W, H, wall, r = 80, 50, 30, 2, 4
def rounded(l, w, h, rad, at):
    b = Part.makeBox(l, w, h, at)
    edges = [e for e in b.Edges if abs(e.Vertexes[0].Point.z - e.Vertexes[1].Point.z) > 1e-6]
    return b.makeFillet(rad, edges)
outer = rounded(L, W, H, r, Vector(0, 0, 0))
inner = rounded(L - 2*wall, W - 2*wall, H, r - wall, Vector(wall, wall, wall))
result = outer.cut(inner)`,
  bracket: `T, A, B, Wd, hole = 4, 50, 40, 25, 5
base = Part.makeBox(A, Wd, T)
wall = Part.makeBox(T, Wd, B)
result = base.fuse(wall)
for x in (A * 0.35, A * 0.8):
    result = result.cut(Part.makeCylinder(hole / 2, T * 3, Vector(x, Wd / 2, -T)))
result = result.cut(Part.makeCylinder(hole / 2, T * 3, Vector(-T, Wd / 2, B * 0.65), Vector(1, 0, 0)))`,
  gear: `teeth, rout, rroot, thick, bore = 20, 22, 18, 8, 6
pts = []
for i in range(teeth):
    a = 2 * math.pi * i / teeth
    step = 2 * math.pi / teeth
    for ang, rad in ((0.0, rroot), (0.2, rout), (0.5, rout), (0.7, rroot)):
        t = a + step * ang
        pts.append(Vector(rad * math.cos(t), rad * math.sin(t), 0))
pts.append(pts[0])
gear = Part.Face(Part.makePolygon(pts)).extrude(Vector(0, 0, thick))
result = gear.cut(Part.makeCylinder(bore / 2, thick * 3, Vector(0, 0, -thick)))`,
  washer: `od, id_, h = 30, 12, 4
result = Part.makeCylinder(od / 2, h).cut(Part.makeCylinder(id_ / 2, h * 3, Vector(0, 0, -h)))`,
};

const alias = { box: 'enclosure', case: 'enclosure', housing: 'enclosure', cover: 'enclosure', l: 'bracket', mount: 'bracket', angle: 'bracket', cog: 'gear', sprocket: 'gear', ring: 'washer', spacer: 'washer', nut: 'washer' };

export function offlineScript(prompt) {
  const w = prompt.toLowerCase().split(/\W+/);
  const key = w.map(x => (T[x] ? x : alias[x])).find(Boolean) || 'enclosure';
  return { name: key, script: T[key] };
}

const strip = t => t.replace(/^```(?:python)?\s*/i, '').replace(/```\s*$/, '').trim();

async function chat({ url, key, model }, messages) {
  const res = await fetch(url.replace(/\/$/, '') + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    signal: AbortSignal.timeout(300000),
    body: JSON.stringify({ ...(model ? { model } : {}), temperature: 0.3, messages }),
  });
  if (!res.ok) throw new Error(`AI request failed (${res.status})`);
  const text = (await res.json()).choices?.[0]?.message?.content ?? '';
  const fenced = text.match(/```(?:python)?\s*([\s\S]*?)```/i);
  return (fenced ? fenced[1] : strip(text)).trim();
}

export async function runCad(script) {
  const r = await fetch('/api/freecad/run', { method: 'POST', body: script });
  const out = await r.json();
  if (out.ok === undefined) throw new Error(out.error || 'FreeCAD request failed');
  return out;
}

// Ask the AI for a script; on a FreeCAD error, feed it back for up to two repairs.
export async function generateCad(prompt, ai, onStatus = () => {}, history = []) {
  if (!ai.url) {
    const o = offlineScript(prompt);
    return { ...o, result: await runCad(o.script), source: 'offline' };
  }
  const msgs = [{ role: 'system', content: CAD_SYSTEM }, ...history, { role: 'user', content: prompt }];
  let script = await chat(ai, msgs);
  for (let i = 0; ; i++) {
    onStatus(i ? `Fixing script (attempt ${i + 1})…` : 'Running FreeCAD…');
    const result = await runCad(script);
    if (result.ok) return { name: prompt.slice(0, 30), script, result, source: 'ai' };
    if (i >= 2) throw new Error(`${result.error}\n(the script is in the editor)`, { cause: { script } });
    msgs.push({ role: 'assistant', content: script }, { role: 'user', content: `FreeCAD error:\n${result.error}\nFix it and reply with the full corrected code only.` });
    script = await chat(ai, msgs);
  }
}

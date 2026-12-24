// Pure 2D sketch maths for the CAD sketcher: geometry access, drawing tools, constraint inference and transforms.
// Geometry ids follow FreeCAD: 0.. are the sketch's own geometry, -1 / -2 the H / V axes, -3.. the external geometry.
// Point positions follow FreeCAD too: 1 = start, 2 = end, 3 = centre. Angles are radians, lengths millimetres.
export const TAU = Math.PI * 2;
export const DEG = Math.PI / 180;
export const DATUM = new Set(['Distance', 'DistanceX', 'DistanceY', 'Angle', 'Radius', 'Diameter', 'Weight']);
export const norm2 = a => ((a % TAU) + TAU) % TAU;
export const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const ang = (c, p) => Math.atan2(p[1] - c[1], p[0] - c[0]);
export const r3 = v => Math.round(v * 1000) / 1000;
export const fmt = v => String(r3(v));

export const flat = refs => refs.flatMap(([g, p]) => (p > 0 ? [g, p] : [g]));
export function con(t, refs, v, extra) {
  const c = { t, r: refs.map(r => [...r]), a: flat(refs), n: '', d: true };
  if (v !== undefined) c.v = v;
  return Object.assign(c, extra);
}
export const shiftCon = (c, base) => {
  const r = c.r.map(([g, p]) => [g >= 0 ? g + base : g, p]);
  return { ...c, r, a: flat(r) };
};

export const AXH = { t: 'axis', h: true };
export const AXV = { t: 'axis', h: false };
export function geoOf(model, id) {
  if (id >= 0) return model.geometry[id];
  if (id === -1) return AXH;
  if (id === -2) return AXV;
  return model.external?.[-id - 3];
}

const ellPt = (g, t) => {
  const c = Math.cos(g.ang), s = Math.sin(g.ang), x = g.a * Math.cos(t), y = g.b * Math.sin(t);
  return [g.cx + x * c - y * s, g.cy + x * s + y * c];
};
export const ellParam = (g, p) => {
  const c = Math.cos(g.ang), s = Math.sin(g.ang), dx = p[0] - g.cx, dy = p[1] - g.cy;
  return Math.atan2((-dx * s + dy * c) / g.b, (dx * c + dy * s) / g.a);
};

export function pointOf(g, pos) {
  switch (g.t) {
    case 'point': return [g.x, g.y];
    case 'line': return pos === 1 ? [g.x1, g.y1] : [g.x2, g.y2];
    case 'circle': return [g.cx, g.cy];
    case 'arc': return pos === 3 ? [g.cx, g.cy] : [g.cx + g.r * Math.cos(pos === 1 ? g.a0 : g.a1), g.cy + g.r * Math.sin(pos === 1 ? g.a0 : g.a1)];
    case 'ellipse': return [g.cx, g.cy];
    case 'earc': return pos === 3 ? [g.cx, g.cy] : ellPt(g, pos === 1 ? g.a0 : g.a1);
    case 'bspline': { const p = g.pts?.length ? g.pts : g.poles; return pos === 1 ? p[0] : p[p.length - 1]; }
    default: return [0, 0];
  }
}
// the points of a geometry that can be selected and constrained
export function pointsOf(g) {
  switch (g.t) {
    case 'point': return [1];
    case 'line': return [1, 2];
    case 'circle': case 'ellipse': return [3];
    case 'arc': case 'earc': return [1, 2, 3];
    case 'bspline': return g.per ? [] : [1, 2];
    default: return [];
  }
}

// De Boor evaluation of a non-periodic spline; used while a spline is still being drawn
function deBoor(poles, w, deg, knotsFlat, t) {
  const n = poles.length;
  let k = deg;
  while (k < n - 1 && t >= knotsFlat[k + 1]) k++;
  const d = [];
  for (let j = 0; j <= deg; j++) { const i = j + k - deg, wi = w[i] ?? 1; d.push([poles[i][0] * wi, poles[i][1] * wi, wi]); }
  for (let r = 1; r <= deg; r++) {
    for (let j = deg; j >= r; j--) {
      const i = j + k - deg, den = knotsFlat[i + deg - r + 1] - knotsFlat[i];
      const a = den ? (t - knotsFlat[i]) / den : 0;
      for (let c = 0; c < 3; c++) d[j][c] = (1 - a) * d[j - 1][c] + a * d[j][c];
    }
  }
  return [d[deg][0] / d[deg][2], d[deg][1] / d[deg][2]];
}
export function splineKnots(n, deg, per) {
  if (per) return { knots: Array.from({ length: n + 1 }, (_, i) => i), mults: Array(n + 1).fill(1) };
  const m = n - deg;
  return { knots: Array.from({ length: m + 1 }, (_, i) => i), mults: [deg + 1, ...Array(Math.max(0, m - 1)).fill(1), deg + 1] };
}
export function splineSamples(poles, deg, per, w) {
  if (per || poles.length <= deg) return [...poles, ...(per ? [poles[0]] : [])];
  const { knots, mults } = splineKnots(poles.length, deg, false);
  const kf = knots.flatMap((k, i) => Array(mults[i]).fill(k));
  const hi = knots[knots.length - 1], out = [];
  for (let i = 0; i <= 48; i++) out.push(deBoor(poles, w || poles.map(() => 1), deg, kf, Math.min(hi - 1e-9, (i / 48) * hi)));
  out.push(poles[poles.length - 1]);
  return out;
}

const arcSpan = g => { const s = g.a1 - g.a0; return s > 1e-9 ? s : s + TAU; };
const inArc = (g, a) => norm2(a - g.a0) <= arcSpan(g);

// polyline approximation, used for drawing and hit tests
export function poly(g, n = 72) {
  switch (g.t) {
    case 'line': return [[g.x1, g.y1], [g.x2, g.y2]];
    case 'circle': return Array.from({ length: n + 1 }, (_, i) => [g.cx + g.r * Math.cos((i / n) * TAU), g.cy + g.r * Math.sin((i / n) * TAU)]);
    case 'arc': { const s = arcSpan(g), m = Math.max(6, Math.ceil((s / TAU) * n)); return Array.from({ length: m + 1 }, (_, i) => [g.cx + g.r * Math.cos(g.a0 + (s * i) / m), g.cy + g.r * Math.sin(g.a0 + (s * i) / m)]); }
    case 'ellipse': return Array.from({ length: n + 1 }, (_, i) => ellPt(g, (i / n) * TAU));
    case 'earc': { const s = arcSpan(g), m = Math.max(6, Math.ceil((s / TAU) * n)); return Array.from({ length: m + 1 }, (_, i) => ellPt(g, g.a0 + (s * i) / m)); }
    case 'bspline': return g.pts?.length ? g.pts : splineSamples(g.poles, g.deg, g.per, g.w);
    case 'point': return [[g.x, g.y]];
    default: return [];
  }
}

function segNear(a, b, p) {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
  const q = [a[0] + dx * t, a[1] + dy * t];
  return { d: dist(p, q), q, t };
}
export function nearest(g, p) {
  switch (g.t) {
    case 'axis': return g.h ? { d: Math.abs(p[1]), q: [p[0], 0] } : { d: Math.abs(p[0]), q: [0, p[1]] };
    case 'point': return { d: dist(p, [g.x, g.y]), q: [g.x, g.y] };
    case 'circle': { const d = dist(p, [g.cx, g.cy]) || 1e-9; return { d: Math.abs(d - g.r), q: [g.cx + ((p[0] - g.cx) / d) * g.r, g.cy + ((p[1] - g.cy) / d) * g.r] }; }
    case 'arc': {
      const a = ang([g.cx, g.cy], p);
      if (inArc(g, a)) return { d: Math.abs(dist(p, [g.cx, g.cy]) - g.r), q: [g.cx + g.r * Math.cos(a), g.cy + g.r * Math.sin(a)] };
      const e1 = pointOf(g, 1), e2 = pointOf(g, 2);
      return dist(p, e1) < dist(p, e2) ? { d: dist(p, e1), q: e1 } : { d: dist(p, e2), q: e2 };
    }
    default: {
      const pl = poly(g);
      let best = { d: Infinity, q: pl[0] };
      for (let i = 0; i + 1 < pl.length; i++) { const r = segNear(pl[i], pl[i + 1], p); if (r.d < best.d) best = r; }
      return best;
    }
  }
}
// a representative point of a curve, used to anchor constraint badges
export function anchor(g) {
  if (g.t === 'axis') return g.h ? [0, 0] : [0, 0];
  if (g.t === 'line') return [(g.x1 + g.x2) / 2, (g.y1 + g.y2) / 2];
  if (g.t === 'circle') return [g.cx + g.r * Math.cos(0.8), g.cy + g.r * Math.sin(0.8)];
  const pl = poly(g);
  return pl[Math.floor(pl.length / 2)] || [0, 0];
}
export const lineAngle = g => Math.atan2(g.y2 - g.y1, g.x2 - g.x1);
export const lineLen = g => Math.hypot(g.x2 - g.x1, g.y2 - g.y1);
export function bounds(model) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const g of [...model.geometry, ...(model.external || [])]) for (const [x, y] of poly(g, 24)) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return x0 === Infinity ? null : [x0, y0, x1, y1];
}

function circum(a, b, c) {
  const d = 2 * (a[0] * (b[1] - c[1]) + b[0] * (c[1] - a[1]) + c[0] * (a[1] - b[1]));
  if (Math.abs(d) < 1e-9) return null;
  const a2 = a[0] ** 2 + a[1] ** 2, b2 = b[0] ** 2 + b[1] ** 2, c2 = c[0] ** 2 + c[1] ** 2;
  const ux = (a2 * (b[1] - c[1]) + b2 * (c[1] - a[1]) + c2 * (a[1] - b[1])) / d, uy = (a2 * (c[0] - b[0]) + b2 * (a[0] - c[0]) + c2 * (b[0] - a[0])) / d;
  return { c: [ux, uy], r: Math.hypot(a[0] - ux, a[1] - uy) };
}

// ---------- drawing tools ----------
// build(points, opts, ctx) -> { geo, con, map } with ids local to the new geometry (the engine shifts them).
// map[i] = [geometryIndex, position] says which new point the i-th input point became, for auto-constraints.
const L = (x1, y1, x2, y2) => ({ t: 'line', x1, y1, x2, y2 });
const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;
// a grid snap still counts as drawn by hand
const attached = snap => snap?.kind === 'pt' || snap?.kind === 'curve';
const hvOf = (a, b, id) => {
  const dx = Math.abs(b[0] - a[0]), dy = Math.abs(b[1] - a[1]);
  if (dy < dx * 0.035) return con('Horizontal', [[id, 0]]);
  if (dx < dy * 0.035) return con('Vertical', [[id, 0]]);
  return null;
};
const chain = n => Array.from({ length: n }, (_, i) => con('Coincident', [[i, 2], [(i + 1) % n, 1]]));
const rectParts = (a, b) => {
  const c = [[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]]];
  return {
    geo: c.map((p, i) => L(p[0], p[1], c[(i + 1) % 4][0], c[(i + 1) % 4][1])),
    con: [...chain(4), con('Horizontal', [[0, 0]]), con('Horizontal', [[2, 0]]), con('Vertical', [[1, 0]]), con('Vertical', [[3, 0]])],
  };
};

export const DRAW = {
  point: { need: 1, steps: ['Tap to place a point'], build: ([a]) => ({ geo: [{ t: 'point', x: a[0], y: a[1] }], con: [], map: [[0, 1]] }) },
  line: {
    need: 2, steps: ['Start point', 'End point'],
    build: ([a, b], o, c) => same(a, b) ? null : { geo: [L(a[0], a[1], b[0], b[1])], con: o.auto && !attached(c.snaps?.[1]) ? [hvOf(a, b, 0)].filter(Boolean) : [], map: [[0, 1], [0, 2]] },
  },
  polyline: {
    need: 'multi', min: 2, steps: ['Tap each corner. Tap the last point again (or Finish) to end; tap the first point to close.'],
    build: (pts, o, c) => {
      const p = pts.filter((q, i) => !i || !same(q, pts[i - 1]));
      if (p.length < 2) return null;
      const geo = [], cs = [], map = [];
      const closed = c.closed && p.length >= 3;
      // closing needs the segment back to the start, unless the last point is already there
      const q = closed && !same(p.at(-1), p[0]) ? [...p, p[0]] : p;
      for (let i = 0; i + 1 < q.length; i++) {
        geo.push(L(q[i][0], q[i][1], q[i + 1][0], q[i + 1][1]));
        if (i) cs.push(con('Coincident', [[i - 1, 2], [i, 1]]));
        if (o.auto && !attached(c.snaps?.[i + 1]) && !(closed && i + 2 === q.length)) { const h = hvOf(q[i], q[i + 1], i); if (h) cs.push(h); }
      }
      p.forEach((_, i) => map.push(i === 0 ? [0, 1] : [i - 1, 2]));
      if (closed && geo.length > 2) cs.push(con('Coincident', [[geo.length - 1, 2], [0, 1]]));
      return { geo, con: cs, map };
    },
  },
  rect: { need: 2, steps: ['First corner', 'Opposite corner'], build: ([a, b]) => (same([a[0], 0], [b[0], 0]) || same([0, a[1]], [0, b[1]]) ? null : { ...rectParts(a, b), map: [[0, 1], [2, 1]] }) },
  crect: {
    need: 2, steps: ['Centre', 'Corner'],
    build: ([c, k]) => {
      if (same([c[0], 0], [k[0], 0]) || same([0, c[1]], [0, k[1]])) return null;
      const r = rectParts([2 * c[0] - k[0], 2 * c[1] - k[1]], k);
      return { geo: [...r.geo, { t: 'point', x: c[0], y: c[1], c: true }], con: [...r.con, con('Symmetric', [[0, 1], [2, 1], [4, 1]])], map: [[4, 1], [2, 1]] };
    },
  },
  rrect: {
    need: 2, steps: ['First corner', 'Opposite corner'],
    build: ([a, b], o) => {
      const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]), y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
      const w = x1 - x0, h = y1 - y0;
      if (w < 1e-6 || h < 1e-6) return null;
      const r = Math.min(o.r, w / 2 - 1e-3, h / 2 - 1e-3);
      // no auto-constraints: the picked corners are not points of the rounded shape, and tying them would move it
      if (r <= 0.01) return { ...rectParts([x0, y0], [x1, y1]), map: [] };
      const A = (cx, cy, a0, a1) => ({ t: 'arc', cx, cy, r, a0, a1 }), P = Math.PI;
      const geo = [L(x0 + r, y0, x1 - r, y0), L(x1, y0 + r, x1, y1 - r), L(x1 - r, y1, x0 + r, y1), L(x0, y1 - r, x0, y0 + r),
        A(x1 - r, y0 + r, -P / 2, 0), A(x1 - r, y1 - r, 0, P / 2), A(x0 + r, y1 - r, P / 2, P), A(x0 + r, y0 + r, P, (3 * P) / 2)];
      const T = (g1, p1, g2, p2) => con('Tangent', [[g1, p1], [g2, p2]]);
      return {
        geo, map: [],
        con: [T(0, 2, 4, 1), T(4, 2, 1, 1), T(1, 2, 5, 1), T(5, 2, 2, 1), T(2, 2, 6, 1), T(6, 2, 3, 1), T(3, 2, 7, 1), T(7, 2, 0, 1),
          con('Horizontal', [[0, 0]]), con('Horizontal', [[2, 0]]), con('Vertical', [[1, 0]]), con('Vertical', [[3, 0]]),
          con('Equal', [[4, 0], [5, 0]]), con('Equal', [[4, 0], [6, 0]]), con('Equal', [[4, 0], [7, 0]])],
      };
    },
  },
  slot: {
    need: 2, steps: ['Centre of the first end', 'Centre of the other end'],
    build: ([a, b], o) => {
      const l = dist(a, b);
      if (l < 1e-6) return null;
      const th = ang(a, b), r = Math.min(o.r, l * 0.9), n = [-Math.sin(th) * r, Math.cos(th) * r];
      const geo = [{ t: 'arc', cx: a[0], cy: a[1], r, a0: th + Math.PI / 2, a1: th + (3 * Math.PI) / 2 }, { t: 'arc', cx: b[0], cy: b[1], r, a0: th - Math.PI / 2, a1: th + Math.PI / 2 },
        L(a[0] - n[0], a[1] - n[1], b[0] - n[0], b[1] - n[1]), L(b[0] + n[0], b[1] + n[1], a[0] + n[0], a[1] + n[1])];
      const T = (g1, p1, g2, p2) => con('Tangent', [[g1, p1], [g2, p2]]);
      return { geo, map: [[0, 3], [1, 3]], con: [T(0, 2, 2, 1), T(2, 2, 1, 1), T(1, 2, 3, 1), T(3, 2, 0, 1), con('Equal', [[0, 0], [1, 0]])] };
    },
  },
  circle: { need: 2, steps: ['Centre', 'A point on the circle'], build: ([c, p]) => (dist(c, p) < 1e-6 ? null : { geo: [{ t: 'circle', cx: c[0], cy: c[1], r: dist(c, p) }], con: [], map: [[0, 3]] }) },
  circle3: {
    need: 3, steps: ['First point on the circle', 'Second point', 'Third point'],
    build: pts => { const k = circum(...pts); return k && k.r < 1e5 ? { geo: [{ t: 'circle', cx: k.c[0], cy: k.c[1], r: k.r }], con: [], map: [] } : null; },
  },
  arc: {
    need: 3, steps: ['Centre', 'Start point', 'End point (the arc turns anticlockwise from the start)'],
    build: ([c, s, e], o) => {
      const r = dist(c, s);
      if (r < 1e-6 || dist(c, e) < 1e-6) return null;
      let a0 = ang(c, s), a1 = ang(c, e), swap = !!o.cw;
      if (swap) [a0, a1] = [a1, a0];
      a1 = a0 + norm2(a1 - a0);
      if (a1 - a0 < 1e-3) return null;
      return { geo: [{ t: 'arc', cx: c[0], cy: c[1], r, a0, a1 }], con: [], map: [[0, 3], [0, swap ? 2 : 1], [0, swap ? 1 : 2]] };
    },
  },
  arc3: {
    need: 3, steps: ['Start point', 'End point', 'A point on the arc'],
    build: ([s, e, t]) => {
      const k = circum(s, e, t);
      if (!k || k.r > 1e5) return null;
      const as = ang(k.c, s), ae = ang(k.c, e), at = ang(k.c, t);
      const ccw = norm2(at - as) <= norm2(ae - as);
      const a0 = ccw ? as : ae, a1 = a0 + norm2((ccw ? ae : as) - a0);
      return { geo: [{ t: 'arc', cx: k.c[0], cy: k.c[1], r: k.r, a0, a1 }], con: [], map: [[0, ccw ? 1 : 2], [0, ccw ? 2 : 1]] };
    },
  },
  ellipse: {
    need: 3, steps: ['Centre', 'End of the major axis', 'A point at the minor radius'],
    build: ([c, m, q]) => {
      let a = dist(c, m), th = ang(c, m);
      if (a < 1e-6) return null;
      let b = Math.abs(-(q[0] - c[0]) * Math.sin(th) + (q[1] - c[1]) * Math.cos(th));
      if (b < 1e-6) return null;
      if (b > a) { [a, b] = [b, a]; th += Math.PI / 2; }
      return { geo: [{ t: 'ellipse', cx: c[0], cy: c[1], a, b, ang: th, expose: true }], con: [], map: [[0, 3]] };
    },
  },
  earc: {
    need: 5, steps: ['Centre', 'End of the major axis', 'A point at the minor radius', 'Start of the arc', 'End of the arc'],
    build: ([c, m, q, s, e]) => {
      let a = dist(c, m), th = ang(c, m);
      if (a < 1e-6) return null;
      let b = Math.abs(-(q[0] - c[0]) * Math.sin(th) + (q[1] - c[1]) * Math.cos(th));
      if (b < 1e-6) return null;
      if (b > a) { [a, b] = [b, a]; th += Math.PI / 2; }
      const g = { t: 'earc', cx: c[0], cy: c[1], a, b, ang: th, expose: true };
      g.a0 = ellParam(g, s); g.a1 = g.a0 + norm2(ellParam(g, e) - g.a0);
      return g.a1 - g.a0 < 1e-3 ? null : { geo: [g], con: [], map: [[0, 3]] };
    },
  },
  bspline: { need: 'multi', min: 2, steps: ['Tap the control points. Tap the last one again (or Finish) to end.'], build: (pts, o) => splineBuild(pts, false) },
  pspline: { need: 'multi', min: 3, steps: ['Tap the control points of the closed curve. Tap the last one again (or Finish) to end.'], build: pts => splineBuild(pts, true) },
  polygon: {
    need: 2, steps: ['Centre', 'A corner'],
    build: ([c, v], o) => {
      const n = o.sides, R = dist(c, v), p0 = ang(c, v);
      if (R < 1e-6) return null;
      const V = Array.from({ length: n }, (_, k) => [c[0] + R * Math.cos(p0 + (TAU * k) / n), c[1] + R * Math.sin(p0 + (TAU * k) / n)]);
      const geo = [...V.map((p, i) => L(p[0], p[1], V[(i + 1) % n][0], V[(i + 1) % n][1])), { t: 'circle', cx: c[0], cy: c[1], r: R, c: true }];
      const cs = [...chain(n), ...Array.from({ length: n - 1 }, (_, i) => con('Equal', [[0, 0], [i + 1, 0]])), ...V.map((_, i) => con('PointOnObject', [[i, 1], [n, 0]]))];
      return { geo, con: cs, map: [[n, 3], [0, 1]] };
    },
  },
};
function splineBuild(pts, per) {
  const p = pts.filter((q, i) => !i || !same(q, pts[i - 1]));
  if (p.length < (per ? 3 : 2)) return null;
  const deg = Math.min(3, p.length - 1), { knots, mults } = splineKnots(p.length, deg, per);
  return { geo: [{ t: 'bspline', poles: p.map(q => [...q]), w: p.map(() => 1), deg, per, knots, mults, expose: true }], con: [], map: [] };
}

// ---------- constraints from a selection ----------
// A selection item is { g, p } (p = 0 for the whole geometry) or { c } for a constraint.
export const CURVE_KINDS = new Set(['line', 'circle', 'arc', 'curve']);
export function classify(model, it) {
  if (it.c !== undefined) return null;
  const g = geoOf(model, it.g);
  if (!g) return null;
  if (it.p > 0 || g.t === 'point') return { k: 'pt', g: it.g, p: it.p || 1, geo: g };
  const k = g.t === 'line' || g.t === 'axis' ? 'line' : g.t === 'circle' ? 'circle' : g.t === 'arc' ? 'arc' : 'curve';
  return { k, g: it.g, p: 0, geo: g };
}
const lineEnds = (m, id) => { const g = geoOf(m, id); return g.t === 'axis' ? null : [pointOf(g, 1), pointOf(g, 2)]; };
const posOfPt = (m, it) => pointOf(it.geo, it.p);
const NEED = {
  coincident: 'Select two points, or a point and a curve',
  pointon: 'Select a point and a curve',
  horizontal: 'Select a line, or two points',
  vertical: 'Select a line, or two points',
  parallel: 'Select two or more lines',
  perpendicular: 'Select two lines',
  tangent: 'Select two curves, two endpoints, or an endpoint and a curve',
  equal: 'Select two lines, or two circles or arcs',
  symmetric: 'Select two points and the line or point they mirror about',
  block: 'Select the curves to lock in place',
  lock: 'Select the points to pin',
  dimension: 'Select a line, a circle or arc, two points, a point and a line, or two lines',
  dx: 'Select a line, or one or two points',
  dy: 'Select a line, or one or two points',
  radius: 'Select a circle or an arc',
  diameter: 'Select a circle or an arc',
  angle: 'Select two lines, one line, or an arc',
};
export const constraintHelp = n => NEED[n];

// plan() returns { add: [constraint...] } for instant constraints, { dim: {...} } when a value must be asked for, or { error }.
export function plan(model, sel, name) {
  const items = sel.map(i => classify(model, i)).filter(Boolean);
  const pts = items.filter(i => i.k === 'pt'), curves = items.filter(i => i.k !== 'pt'), lines = curves.filter(i => i.k === 'line');
  const real = lines.filter(i => i.g !== -1 && i.g !== -2);
  const bad = () => ({ error: NEED[name] });
  const R = (i, p = i.p) => [i.g, p];
  const dim = (t, refs, value, unit = 'mm') => ({ dim: { t, refs, value, unit } });
  const sub = (a, b, k) => b[k] - a[k];
  switch (name) {
    case 'coincident':
      if (pts.length >= 2 && !curves.length) return { add: pts.slice(1).map(p => con('Coincident', [R(pts[0]), R(p)])) };
      if (pts.length === 1 && curves.length === 1) return { add: [con('PointOnObject', [R(pts[0]), [curves[0].g, 0]])] };
      return bad();
    case 'pointon':
      if (pts.length >= 1 && curves.length === 1) return { add: pts.map(p => con('PointOnObject', [R(p), [curves[0].g, 0]])) };
      return bad();
    case 'horizontal': case 'vertical': {
      const T = name === 'horizontal' ? 'Horizontal' : 'Vertical';
      if (real.length && !pts.length && real.length === curves.length) return { add: real.map(l => con(T, [[l.g, 0]])) };
      if (pts.length >= 2 && !curves.length) return { add: pts.slice(1).map(p => con(T, [R(pts[0]), R(p)])) };
      return bad();
    }
    case 'parallel':
      return lines.length >= 2 && lines.length === curves.length && !pts.length ? { add: lines.slice(1).map(l => con('Parallel', [[lines[0].g, 0], [l.g, 0]])) } : bad();
    case 'perpendicular':
      return lines.length === 2 && curves.length === 2 && !pts.length ? { add: [con('Perpendicular', [[lines[0].g, 0], [lines[1].g, 0]])] } : bad();
    case 'tangent':
      if (curves.length === 2 && !pts.length) return { add: [con('Tangent', [[curves[0].g, 0], [curves[1].g, 0]])] };
      if (pts.length === 2 && !curves.length) return { add: [con('Tangent', [R(pts[0]), R(pts[1])])] };
      if (pts.length === 1 && curves.length === 1) return { add: [con('Tangent', [R(pts[0]), [curves[0].g, 0]])] };
      return bad();
    case 'equal': {
      const round = curves.filter(i => i.k === 'circle' || i.k === 'arc');
      if (!pts.length && curves.length >= 2 && (lines.length === curves.length || round.length === curves.length)) return { add: curves.slice(1).map(c => con('Equal', [[curves[0].g, 0], [c.g, 0]])) };
      return bad();
    }
    case 'symmetric':
      if (pts.length === 2 && lines.length === 1 && curves.length === 1) return { add: [con('Symmetric', [R(pts[0]), R(pts[1]), [lines[0].g, 0]])] };
      if (pts.length === 3 && !curves.length) return { add: [con('Symmetric', [R(pts[0]), R(pts[1]), R(pts[2])])] };
      return bad();
    case 'block':
      return curves.length && !pts.length ? { add: curves.filter(c => c.g >= 0).map(c => con('Block', [[c.g, 0]])) } : bad();
    case 'lock':
      if (!pts.length || curves.length) return bad();
      return { add: pts.flatMap(p => { const q = posOfPt(model, p); return [con('DistanceX', [[-1, 1], R(p)], r3(q[0])), con('DistanceY', [[-1, 1], R(p)], r3(q[1]))]; }) };
    case 'radius': case 'diameter': {
      const rs = curves.filter(c => c.k === 'circle' || c.k === 'arc');
      if (!rs.length || rs.length !== curves.length || pts.length) return bad();
      const T = name === 'radius' ? 'Radius' : 'Diameter', val = c => r3(name === 'radius' ? c.geo.r : c.geo.r * 2);
      return rs.length === 1 ? dim(T, [[rs[0].g, 0]], val(rs[0])) : { add: rs.map(c => con(T, [[c.g, 0]], val(c))) };
    }
    case 'dx': case 'dy': {
      const k = name === 'dx' ? 0 : 1, T = name === 'dx' ? 'DistanceX' : 'DistanceY';
      let a, b;
      if (real.length === 1 && curves.length === 1 && !pts.length) { a = [real[0].g, 1]; b = [real[0].g, 2]; }
      else if (pts.length === 2 && !curves.length) { a = R(pts[0]); b = R(pts[1]); }
      else if (pts.length === 1 && !curves.length) { a = [-1, 1]; b = R(pts[0]); }
      else return bad();
      const pa = pointOf(geoOf(model, a[0]), a[1]), pb = pointOf(geoOf(model, b[0]), b[1]);
      let v = sub(pa, pb, k);
      if (v < 0) { [a, b] = [b, a]; v = -v; }
      return dim(T, [a, b], r3(v));
    }
    case 'angle': {
      if (lines.length === 2 && curves.length === 2 && !pts.length) {
        let [a, b] = lines, d = norm2(lineAng(model, b) - lineAng(model, a));
        if (d > Math.PI) { [a, b] = [b, a]; d = TAU - d; }
        return dim('Angle', [[a.g, 0], [b.g, 0]], r3(d / DEG), 'deg');
      }
      if (real.length === 1 && curves.length === 1) return dim('Angle', [[real[0].g, 0]], r3(norm2(lineAng(model, real[0])) / DEG), 'deg');
      if (curves.length === 1 && curves[0].k === 'arc') return dim('Angle', [[curves[0].g, 0]], r3((arcSpan(curves[0].geo)) / DEG), 'deg');
      return bad();
    }
    case 'dimension': {
      if (curves.length === 1 && !pts.length) {
        const c = curves[0];
        if (c.k === 'line' && c.g >= 0) return dim('Distance', [[c.g, 0]], r3(lineLen(c.geo)));
        if (c.k === 'circle') return dim('Diameter', [[c.g, 0]], r3(c.geo.r * 2));
        if (c.k === 'arc') return dim('Radius', [[c.g, 0]], r3(c.geo.r));
      }
      if (pts.length === 2 && !curves.length) return dim('Distance', [R(pts[0]), R(pts[1])], r3(dist(posOfPt(model, pts[0]), posOfPt(model, pts[1]))));
      if (pts.length === 1 && lines.length === 1 && curves.length === 1) {
        const l = lines[0].geo, q = posOfPt(model, pts[0]);
        return dim('Distance', [R(pts[0]), [lines[0].g, 0]], r3(nearest(l, q).d));
      }
      if (lines.length === 2 && curves.length === 2 && !pts.length) {
        const [a, b] = lines;
        const par = Math.abs(Math.sin(lineAng(model, a) - lineAng(model, b))) < 1e-3;
        if (par && b.g >= 0 && a.g >= 0) return dim('Distance', [[a.g, 1], [b.g, 0]], r3(nearest(b.geo, pointOf(a.geo, 1)).d));
        const axis = [a, b].find(l => l.geo.t === 'axis'), line = [a, b].find(l => l.g >= 0);
        if (par && axis && line) return dim('Distance', [[line.g, 1], [axis.g, 0]], r3(Math.abs(pointOf(line.geo, 1)[axis.geo.h ? 1 : 0])));
        return plan(model, sel, 'angle');
      }
      return bad();
    }
    default: return { error: 'Unknown constraint ' + name };
  }
}
function lineAng(m, it) { return it.geo.t === 'axis' ? (it.geo.h ? 0 : Math.PI / 2) : lineAngle(it.geo); }
export const makeDim = (d, value) => con(d.t, d.refs, d.unit === 'deg' ? value * DEG : value);

// ---------- transforms (mirror, copy, array, rotate) ----------
// T = { pt(p), a(angle), flip } maps one point, one angle and says whether arcs reverse direction.
function mapGeo(g, T) {
  const c = { ...g };
  delete c.pts; delete c.int; delete c.expose;
  switch (g.t) {
    case 'point': [c.x, c.y] = T.pt([g.x, g.y]); break;
    case 'line': [c.x1, c.y1] = T.pt([g.x1, g.y1]); [c.x2, c.y2] = T.pt([g.x2, g.y2]); break;
    case 'circle': [c.cx, c.cy] = T.pt([g.cx, g.cy]); break;
    case 'arc': [c.cx, c.cy] = T.pt([g.cx, g.cy]); if (T.flip) { c.a0 = T.a(g.a1); c.a1 = T.a(g.a0); } else { c.a0 = T.a(g.a0); c.a1 = T.a(g.a1); } c.a1 = c.a0 + norm2(c.a1 - c.a0); break;
    case 'ellipse': case 'earc':
      [c.cx, c.cy] = T.pt([g.cx, g.cy]); c.ang = T.a(g.ang); c.expose = true;
      if (g.t === 'earc') { if (T.flip) { c.a0 = -g.a1; c.a1 = -g.a0; } c.a1 = c.a0 + norm2(c.a1 - c.a0); }
      break;
    case 'bspline': c.poles = g.poles.map(T.pt); c.expose = true; break;
    default: break;
  }
  return c;
}
const swapPos = (m, id, p) => (m.flip && p > 0 && p < 3 && (id.t === 'arc' || id.t === 'earc') ? 3 - p : p);

// Copy the chosen geometry through T. Returns { geo, con, idmap } ready to be appended after `base` existing geometry.
export function transformCopy(model, ids, T, base) {
  const pick = ids.filter(i => i >= 0 && model.geometry[i] && model.geometry[i].int === undefined);
  const idmap = new Map(pick.map((g, k) => [g, base + k]));
  const geo = pick.map(g => ({ ...mapGeo(model.geometry[g], T), c: !!model.geometry[g].c }));
  const cs = [];
  // a mirror is held by Symmetric links alone; copying the source constraints too would be redundant
  for (const c of T.about ? [] : model.constraints) {
    if (c.t.startsWith('InternalAlignment') || DATUM.has(c.t) || c.t === 'Block') continue;
    if (!c.r.every(([g]) => idmap.has(g))) continue;
    const r = c.r.map(([g, p]) => [idmap.get(g), swapPos(T, model.geometry[g], p)]);
    // a turned copy of a horizontal line is vertical after a quarter turn, and neither at other angles
    let t = c.t;
    if (t === 'Horizontal' || t === 'Vertical') {
      const turn = T.a(0);
      if (Math.abs(Math.cos(turn)) < 1e-9) t = t === 'Horizontal' ? 'Vertical' : 'Horizontal';
      else if (Math.abs(Math.sin(turn)) > 1e-9) continue;
    }
    cs.push({ ...c, t, r, a: flat(r), n: '' });
  }
  return { geo, con: cs, idmap, T, src: pick };
}
export const mirrorAbout = (model, ref) => {
  // ref = { g, p }: a line (or axis) mirrors, a point does a half turn
  const g = geoOf(model, ref.g);
  if (ref.p > 0 || g.t === 'point') {
    const c = pointOf(g, ref.p || 1);
    return { pt: p => [2 * c[0] - p[0], 2 * c[1] - p[1]], a: a => a + Math.PI, flip: false, about: ref };
  }
  const o = g.t === 'axis' ? [0, 0] : [g.x1, g.y1], phi = g.t === 'axis' ? (g.h ? 0 : Math.PI / 2) : lineAngle(g);
  const cs = Math.cos(2 * phi), sn = Math.sin(2 * phi);
  return { pt: p => { const x = p[0] - o[0], y = p[1] - o[1]; return [o[0] + x * cs + y * sn, o[1] + x * sn - y * cs]; }, a: a => 2 * phi - a, flip: true, about: ref };
};
export const translateBy = (dx, dy) => ({ pt: p => [p[0] + dx, p[1] + dy], a: a => a, flip: false });
export const rotateBy = (c, th) => ({ pt: p => { const x = p[0] - c[0], y = p[1] - c[1]; return [c[0] + x * Math.cos(th) - y * Math.sin(th), c[1] + x * Math.sin(th) + y * Math.cos(th)]; }, a: a => a + th, flip: false });
// symmetric constraints tying every copied point to its source (mirror only)
export function symmetryLinks(model, copy) {
  const T = copy.T;
  if (!T.about) return [];
  const out = [];
  copy.src.forEach((g, k) => {
    const sg = model.geometry[g], nid = copy.idmap.get(g);
    let points = pointsOf(sg);
    // two ends and an equal radius already place an arc's centre; only a half circle still needs it
    if (sg.t === 'arc' && Math.abs(norm2(sg.a1 - sg.a0) - Math.PI) > 1e-6) {
      points = [1, 2];
      out.push(con('Equal', [[g, 0], [nid, 0]]));
    }
    for (const p of points) {
      const q = swapPos(T, sg, p), at = pointOf(sg, p);
      // a point on the mirror line is its own image
      out.push(same(at, T.pt(at)) ? con('Coincident', [[g, p], [nid, q]]) : con('Symmetric', [[g, p], [nid, q], [T.about.g, T.about.p || 0]]));
    }
    if (sg.t === 'circle') out.push(con('Equal', [[g, 0], [nid, 0]]));
  });
  return out;
}

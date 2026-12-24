// OrcaSlicer's per-triangle paint strings (the 3MF attributes paint_color, paint_supports and paint_seam).
// A tree is a leaf state (number) or { s: number of split sides, k: special side, c: [children] }.
export function decode(str) {
  let i = str.length;
  const nibble = () => (i > 0 ? parseInt(str[--i], 16) || 0 : 0);
  const node = depth => {
    const code = nibble(), s = code & 3;
    if (!s) return (code & 12) === 12 ? nibble() + 3 : code >> 2;
    if (depth > 24) return 0;
    const c = new Array(s + 1);
    for (let j = s; j >= 0; j--) c[j] = node(depth + 1);
    return { s, k: code >> 2, c };
  };
  return node(0);
}
export function encode(tree) {
  let out = '';
  // the string is the nibble stream backwards
  const put = n => { out = n.toString(16).toUpperCase() + out; };
  const walk = t => {
    if (typeof t === 'number') {
      if (t >= 3) { put(12); put(t - 3); } else put(t << 2);
      return;
    }
    put(t.s | (t.k << 2));
    for (let j = t.s; j >= 0; j--) walk(t.c[j]);
  };
  walk(tree);
  return out;
}
export const mapLeaves = (t, f) => (typeof t === 'number' ? f(t) : { ...t, c: t.c.map(x => mapLeaves(x, f)) });
export const someLeaf = (t, f) => (typeof t === 'number' ? f(t) : t.c.some(x => someLeaf(x, f)));

// Points are plain arrays (position, optionally followed by a normal).
export const mid = (a, b) => a.map((v, i) => (v + b[i]) / 2);
// The children of a split triangle, in the vertex order OrcaSlicer's TriangleSelector::perform_split uses.
export function split(v, s, k) {
  const A = v[k % 3], B = v[(k + 1) % 3], C = v[(k + 2) % 3];
  if (s === 1) { const m = mid(C, B); return [[A, B, m], [m, C, A]]; }
  const ab = mid(B, A), ca = mid(A, C);
  if (s === 2) return [[A, ab, ca], [ab, B, ca], [B, C, ca]];
  const bc = mid(C, B);
  return [[A, ab, ca], [ab, B, bc], [bc, C, ca], [ab, bc, ca]];
}

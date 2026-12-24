// The 3D views draw at full rate while something is happening and a few times a second otherwise, not all the
// time. The idle rate picks up changes nothing announced (a model that finished loading) without any bookkeeping.
const BUSY = 600, IDLE = 250;
let until = 0;
const poke = () => { until = performance.now() + BUSY; };
for (const type of ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'keydown', 'input', 'change', 'click', 'touchmove', 'drop']) addEventListener(type, poke, { capture: true, passive: true });

// For one view: says whether this animation frame needs drawing.
export function frameGate(camera, canvas) {
  let last = 0, seen = '';
  return () => {
    // a view in a hidden workspace draws nothing
    if (!canvas.offsetParent) return false;
    const now = performance.now();
    camera.updateMatrixWorld();
    // the camera can move by itself (damping, view animations), and a resize empties the canvas
    const view = `${canvas.width}x${canvas.height} ${camera.matrixWorld.elements} ${camera.projectionMatrix.elements}`;
    if (view === seen && now > until && now - last < IDLE) return false;
    seen = view;
    last = now;
    return true;
  };
}

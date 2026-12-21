import { build3mf } from './threemf.js';

// Exports the plate as an OrcaSlicer-compatible 3MF project file.
export const plateTo3mf = (plate, opts) => build3mf(plate, opts);

// Downloads (or refreshes, after updating OrcaSlicer) the profiles of every printer OrcaSlicer supports.
// J3D also does this by itself the first time the printer list is opened.
import { download } from '../server/catalog.js';

const { vendors, version } = await download();
console.log(`Saved the printer profiles of ${vendors} makers from OrcaSlicer ${version}`);

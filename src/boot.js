// Settings are pulled from the server before the app starts, because its modules read them while loading.
import { startSync } from './sync.js';
await startSync();
await import('./main.js');

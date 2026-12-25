// Loaded into electron-builder while packing (package.json "dist"). macOS signing opens every file in the app at once,
// thousands of them with the printer profiles, which fails with "too many open files"; this makes opens wait instead.
require('graceful-fs').gracefulify(require('fs'));

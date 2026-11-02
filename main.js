#!/usr/bin/env node
// Convenience entry point: `node main.js` starts the review viewer.
// Equivalent to `ai-extractor serve` (any extra arguments are passed through).
process.argv.splice(2, 0, 'serve');
await import('./bin/ai-extractor.js');

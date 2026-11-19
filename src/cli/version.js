import fs from 'node:fs';

// Read once from package.json (avoids JSON import attributes and their warnings).
export const VERSION = JSON.parse(
  fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
).version;

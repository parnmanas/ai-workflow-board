// Copies the reader for STEP files (CAD models) into public/occt/, with the change of `occt-without-eval.mjs`. It is LGPL-2.1: it
// stays a file of its own that can be exchanged, next to its licences. Run before `vite` / `vite build`.
// docs/agent-sessions.md "답에 적은 3D 모델".
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withoutEval } from './occt-without-eval.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const from = dirname(fileURLToPath(import.meta.resolve('occt-import-js')));
const out = join(here, '..', 'public', 'occt');

// Written over, not deleted first: a Vite server that is running would no longer know them.
mkdirSync(out, { recursive: true });
for (const name of ['occt-import-js.wasm', 'license.occt-import-js.txt', 'license.occt.txt']) cpSync(join(from, name), join(out, name));
writeFileSync(
  join(out, 'occt-import-js.js'),
  '/* occt-import-js (https://github.com/kovacsv/occt-import-js), LGPL-2.1, see license.occt-import-js.txt.\n'
  + '   Changed for AWB: two places that built functions from text use ordinary functions (scripts/occt-without-eval.mjs). */\n'
  + withoutEval(readFileSync(join(from, 'occt-import-js.js'), 'utf8')),
);
console.log(`STEP reader → ${out}`);

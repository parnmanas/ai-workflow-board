// Copies what PDF.js reads next to its own code into public/pdfjs/ — character maps, the standard fonts, colour profiles and
// decoders for two picture formats — so a PDF in a memo needs nothing from outside AWB. Run before `vite` / `vite build`.
// docs/memos.md "PDF".
import { cpSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const from = join(dirname(fileURLToPath(import.meta.resolve('pdfjs-dist'))), '..');
const out = join(here, '..', 'public', 'pdfjs');

// The scripting engine is left out: AWB does not run scripts of a PDF. So are the slow stand-ins for browsers without WebAssembly.
const wanted = { cmaps: /./, standard_fonts: /./, iccs: /./, wasm: /^(?!quickjs).*\.wasm$|^LICENSE(?!.*QUICKJS)/ };

rmSync(out, { recursive: true, force: true });
for (const [folder, names] of Object.entries(wanted)) {
  mkdirSync(join(out, folder), { recursive: true });
  for (const name of readdirSync(join(from, folder))) if (names.test(name)) cpSync(join(from, folder, name), join(out, folder, name));
}
console.log(`pdf assets → ${out}`);

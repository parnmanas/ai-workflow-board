import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CATEGORICAL, PALETTES, WORKSPACE_ACCENTS, WORKSPACE_SURFACES } from '../src/design/palette.ts';
import { AA_NORMAL, contrastRatio, parseHex } from '../src/utils/contrast.ts';

const css = readFileSync(new URL('../src/components/contacts/contacts.css', import.meta.url), 'utf8');
/** The seven colours of people and sources: a category colour on a pale one in the light theme, on a little of itself in the dark one. */
const tones = [...css.matchAll(/--tone: var\(--awb-cat-(\d)\); --pale: (#[0-9a-f]{6});/g)].map(([, at, pale]) => ({ at: Number(at), pale }));
const mixed = (color, share, below) => `#${parseHex(color).map((part, at) => Math.round(part * share + parseHex(below)[at] * (1 - share)).toString(16).padStart(2, '0')).join('')}`;

test('initials and source badges are easy to read, in both themes and all workspaces', () => {
  assert.deepEqual(tones.map(({ at }) => at), [1, 2, 3, 4, 5, 6, 7]);
  const [, share] = /background: color-mix\(in srgb, var\(--tone\) (\d+)%, var\(--awb-surface-card\)\); color: var\(--tone\);/.exec(css);
  for (const theme of ['dark', 'light']) for (const workspace of [null, ...Object.keys(WORKSPACE_ACCENTS)]) {
    const { textSecondary, surfaceCard, surfaceHover } = { ...PALETTES[theme], ...((workspace && WORKSPACE_SURFACES[workspace]?.[theme]) || {}) };
    const pairs = [...tones.map(({ at, pale }) => [CATEGORICAL[theme][at - 1], pale]), [textSecondary, surfaceHover]];
    for (const [color, pale] of pairs) {
      const below = theme === 'light' ? pale : mixed(color, Number(share) / 100, surfaceCard);
      const ratio = contrastRatio(color, below);
      assert.ok(ratio >= AA_NORMAL, `${theme}, ${workspace ?? 'any workspace'}: ${color} on ${below} has only ${ratio.toFixed(2)}`);
    }
  }
});

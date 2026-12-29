import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MEMO_COLORS } from '../src/components/memo/memoApi.ts';
import { PALETTES, WORKSPACE_ACCENTS, WORKSPACE_SURFACES } from '../src/design/palette.ts';
import { AA_NORMAL, contrastRatio, parseHex } from '../src/utils/contrast.ts';

const css = readFileSync(new URL('../src/components/memo/memo.css', import.meta.url), 'utf8');
const papers = { dark: {}, light: {} };
for (const [, light, color, paper] of css.matchAll(/^(:root\[data-theme="light"\] )?\.memo-paper\[data-color="(\w+)"\] \{ --memo-paper: (#[0-9a-f]{6}); \}$/gm)) papers[light ? 'light' : 'dark'][color] = paper;
/** `--memo-tint`: a little of the text's color on the paper, behind file rows and buttons. */
const tinted = (paper, text) => `#${parseHex(paper).map((part, at) => Math.round(part * 0.92 + parseHex(text)[at] * 0.08).toString(16).padStart(2, '0')).join('')}`;

test('words are easy to read on every paper, in both themes and all workspaces', () => {
  assert.match(css, /--memo-tint: color-mix\(in srgb, var\(--awb-text-primary\) 8%, transparent\)/);
  for (const theme of ['dark', 'light']) {
    assert.deepEqual(Object.keys(papers[theme]).sort(), MEMO_COLORS.filter(Boolean).sort(), `${theme} has a paper for every color`);
    for (const workspace of [null, ...Object.keys(WORKSPACE_ACCENTS)]) {
      const { textPrimary, textSecondary, surfaceCard } = { ...PALETTES[theme], ...((workspace && WORKSPACE_SURFACES[workspace]?.[theme]) || {}) };
      for (const [color, paper] of Object.entries({ none: surfaceCard, ...papers[theme] })) {
        for (const text of [textPrimary, textSecondary]) for (const below of [paper, tinted(paper, textPrimary)]) {
          const ratio = contrastRatio(text, below);
          assert.ok(ratio >= AA_NORMAL, `${theme}, ${workspace ?? 'any workspace'}: ${text} on ${color} (${below}) has only ${ratio.toFixed(2)}`);
        }
      }
    }
  }
});

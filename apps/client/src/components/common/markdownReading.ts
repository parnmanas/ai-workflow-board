import type { ListItem, Root, RootContent } from 'mdast';

/**
 * Reading units of a Markdown document — what report read-aloud speaks one at a time and highlights
 * (docs/reports.md "읽어주기").
 *
 * A unit is a top-level block in document order: a heading, a paragraph, a quote, a table, a code block — and a
 * list is read item by item. Breaks, raw HTML, link and footnote definitions are not units (nothing to hear, or
 * nothing the screen draws there). The same enumeration numbers the rendered blocks (`remarkReadingUnits`, through
 * the Markdown component's `readingUnits` prop) and cuts the text to speak (`markdownReadingUnits` in
 * Markdown.tsx), so unit N is always the block the screen marks as N.
 */

export type ReadingKind = 'heading' | 'paragraph' | 'item' | 'quote' | 'table' | 'code';

export interface ReadingNode {
  kind: ReadingKind;
  node: RootContent | ListItem;
}

const KIND: Partial<Record<RootContent['type'], ReadingKind>> = {
  heading: 'heading',
  paragraph: 'paragraph',
  blockquote: 'quote',
  table: 'table',
  code: 'code',
};

export function readingNodes(tree: Root): ReadingNode[] {
  const out: ReadingNode[] = [];
  for (const node of tree.children) {
    if (node.type === 'list') {
      for (const item of node.children) out.push({ kind: 'item', node: item });
      continue;
    }
    const kind = KIND[node.type];
    if (kind) out.push({ kind, node });
  }
  return out;
}

/** Remark plugin: stamp each unit's block with `data-read-unit="<n>"` so the reader can find and mark it. */
export function remarkReadingUnits() {
  return (tree: Root) => {
    readingNodes(tree).forEach(({ node }, index) => {
      const data = (node.data ??= {}) as { hProperties?: Record<string, unknown> };
      data.hProperties = { ...(data.hProperties ?? {}), dataReadUnit: String(index) };
    });
  };
}

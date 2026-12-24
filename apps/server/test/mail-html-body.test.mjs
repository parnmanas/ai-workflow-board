/**
 * The mail connectors turn an HTML-only message into text with the real
 * `mailparser` stack (mailparser → html-to-text → htmlparser2 → domutils).
 * No other test sends an HTML body through it, so a dependency change in that
 * chain used to be invisible until a real mailbox synced.
 *
 * domutils up to 4.0.2 walks the tree recursively and has six advisories for
 * it; a deeply nested document overflows the stack. htmlparser2 10 still asks
 * for `domutils ^3.2.2`, so the patched 4.x line is held by the root
 * package.json:
 *
 *   overrides.htmlparser2.domutils   the version to use
 *   dependencies.htmlparser2         why npm obeys it — npm 11 applies a root
 *                                    override to a package it reaches from the
 *                                    root, and drops it for one reached only
 *                                    through a workspace once a lockfile exists
 *
 * Both go away together when html-to-text depends on an htmlparser2 that asks
 * for domutils 4 itself. Until then these tests fail if a re-resolved lockfile
 * brings an unpatched domutils back.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const require = createRequire(import.meta.url);
const { simpleParser } = require('mailparser');

// The copies the mail stack itself loads, not whatever the server could reach.
const fromMailparser = createRequire(require.resolve('mailparser'));
const fromHtmlToText = createRequire(fromMailparser.resolve('html-to-text'));
const htmlparser2Entry = fromHtmlToText.resolve('htmlparser2');
const htmlparser2 = require(htmlparser2Entry);
const fromHtmlparser2 = createRequire(htmlparser2Entry);

const FIRST_PATCHED = [4, 1, 0];

function packageJsonOf(name, req) {
  let dir = dirname(req.resolve(name));
  for (;;) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (pkg.name === name) return pkg;
    } catch { /* keep walking up */ }
    const parent = dirname(dir);
    assert.notEqual(parent, dir, `no package.json found for ${name}`);
    dir = parent;
  }
}

function atLeast(version, floor) {
  const parts = version.split('.').map((n) => parseInt(n, 10));
  for (let i = 0; i < floor.length; i += 1) {
    if (parts[i] !== floor[i]) return parts[i] > floor[i];
  }
  return true;
}

const HTML = '<html><body><h1>Invoice 42</h1><p>Hello <b>World</b> &amp; friends</p>'
  + '<ul><li>one</li><li>two</li></ul><a href="https://example.test/x">link</a></body></html>';
const EXPECTED_TEXT = 'INVOICE 42\n\nHello World & friends\n\n * one\n * two\n\nlink [https://example.test/x]';

test('an HTML-only message read over IMAP becomes plain text', async () => {
  const source = [
    'From: sender@example.test', 'To: inbox@example.test', 'Subject: Invoice', 'MIME-Version: 1.0',
    'Content-Type: text/html; charset=utf-8', '', HTML,
  ].join('\r\n');
  // The options smtp-imap.connector.ts passes.
  const parsed = await simpleParser(source, { skipHtmlToText: false, skipTextToHtml: true, skipImageLinks: true });
  assert.equal(parsed.text.trim(), EXPECTED_TEXT);
});

test('an HTML body fetched over JMAP becomes plain text', async () => {
  // jmap.connector.ts wraps the HTML body value like this when a message has no text part.
  const parsed = await simpleParser(
    Buffer.from(`Content-Type: text/html; charset=utf-8\r\n\r\n${HTML}`),
    { skipTextToHtml: true, skipImageLinks: true },
  );
  assert.equal(parsed.text.trim(), EXPECTED_TEXT);
});

test('the DOM helpers the mail stack loads still work on its own nodes', () => {
  const { DomUtils, parseDocument, parseFeed } = htmlparser2;
  const dom = parseDocument('<div id="a"><p class="x">hi <span>there</span></p></div>');
  assert.equal(DomUtils.findOne((el) => el.name === 'span', dom.children).name, 'span');
  assert.equal(DomUtils.textContent(dom), 'hi there');
  assert.equal(DomUtils.getElementById('a', dom.children).name, 'div');
  assert.equal(DomUtils.getOuterHTML(dom), '<div id="a"><p class="x">hi <span>there</span></p></div>');

  // The one domutils call htmlparser2 makes on its own.
  const feed = parseFeed(
    '<rss version="2.0"><channel><title>T</title><item><title>A</title><link>https://example.test/a</link></item></channel></rss>',
    { xmlMode: true },
  );
  assert.equal(feed.type, 'rss');
  assert.equal(feed.items.length, 1);
});

test('a deeply nested document does not overflow the stack in those helpers', () => {
  const { DomUtils, parseDocument } = htmlparser2;
  const depth = 20000;
  const dom = parseDocument('<div>'.repeat(depth) + 'x' + '</div>'.repeat(depth));
  assert.equal(DomUtils.textContent(dom), 'x');
  assert.equal(DomUtils.findOne((el) => el.name === 'nope', dom.children), null);
});

test('the mail stack loads a patched domutils, and no unpatched copy is locked', () => {
  const loaded = packageJsonOf('domutils', fromHtmlparser2);
  assert.ok(
    atLeast(loaded.version, FIRST_PATCHED),
    `htmlparser2 loads domutils ${loaded.version}; ${FIRST_PATCHED.join('.')} is the first patched release. `
    + 'See the header of this file for how the version is held.',
  );

  const lock = JSON.parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8'));
  const locked = Object.entries(lock.packages)
    .filter(([path]) => /(^|\/)node_modules\/domutils$/.test(path))
    .map(([path, entry]) => ({ path, version: entry.version }));
  assert.ok(locked.length > 0, 'package-lock.json has no domutils entry — does the mail stack still use it?');
  assert.deepEqual(
    locked.filter((entry) => !atLeast(entry.version, FIRST_PATCHED)), [],
    'package-lock.json holds an unpatched domutils. A re-resolved lockfile dropped the override; '
    + 'see the header of this file.',
  );
});

test('while the domutils override exists, the root reaches htmlparser2 with the range html-to-text uses', () => {
  const root = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
  const override = root.overrides?.htmlparser2?.domutils;
  if (!override) {
    // Removed with the anchor once upstream asks for domutils 4: nothing to keep in step.
    assert.equal(root.dependencies?.htmlparser2, undefined,
      'the root htmlparser2 dependency only exists to carry the domutils override; remove it too');
    return;
  }
  const wanted = packageJsonOf('html-to-text', fromMailparser).dependencies.htmlparser2;
  assert.equal(
    root.dependencies?.htmlparser2, wanted,
    `root package.json must depend on htmlparser2 "${wanted}", the range html-to-text asks for, `
    + 'so both resolve to one copy and npm applies overrides.htmlparser2.domutils to it',
  );
});

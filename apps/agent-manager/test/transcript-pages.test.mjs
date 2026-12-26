// 큰 기록을 구간만 읽어 여는 읽기(`src/lib/transcript-pages.ts`)가, 파일을 통째로 풀던 예전 읽기와 같은 전사를 내는가.
// 기록은 시험이 만들고 지운다. 1GB 를 넘는 비교는 오래 걸려서 `AWB_LARGE_TRANSCRIPT_TEST=1` 일 때만 돈다.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { claudeTranscript } from '../dist/lib/clis/claude/transcript.js';
import { codexTranscript } from '../dist/lib/clis/codex/transcript.js';
import { acceptsHistoryImage, TranscriptPages } from '../dist/lib/transcript-pages.js';
import { legacyHistory as legacyRead } from './fixtures/legacy-transcript-reader.mjs';
import { claudeRecords, codexRecords, writeTranscript } from './fixtures/synthetic-transcripts.mjs';

const SESSION = '01a2aaaa-0000-7000-8000-000000000001';
const SOURCES = { claude: claudeTranscript, codex: codexTranscript };
const RECORDS = { claude: claudeRecords, codex: (options) => codexRecords({ sessionId: SESSION, ...options }) };
const MIB = 1024 * 1024;
const LARGE = process.env.AWB_LARGE_TRANSCRIPT_TEST === '1';

const storeImage = async (base64, from) => (acceptsHistoryImage(base64, from)
  ? { ref: createHash('sha1').update(base64).digest('hex'), size: Buffer.byteLength(base64, 'base64') }
  : null);

/** 예전 읽기가 내던 이벤트 전부. 이미지 보관 함수는 세션 주소를 먼저 받았다. */
const legacyHistory = (cli, path) => legacyRead(cli, path, SESSION, (_session, base64, from) => storeImage(base64, from));

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), 'awb-transcript-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const request = (cli, path, extra = {}) => ({
  path, source: SOURCES[cli], sessionId: SESSION, maxEvents: 4000, windowBytes: 6 * MIB, storeImage, ...extra,
});

/** 최신 페이지부터 처음까지. */
async function walk(pages, cli, path, pageBytes, { before, onPage } = {}) {
  let events = [];
  let count = 0;
  let first;
  let cursor = before;
  do {
    const page = await pages.page(request(cli, path, { pageBytes, ...(cursor ? { before: cursor } : {}) }));
    first ??= page;
    count += 1;
    events = [...page.events, ...events];
    if (cursor) assert.notEqual(page.next_before, cursor, 'the cursor moves back on every page');
    cursor = page.next_before;
    await onPage?.(page, count);
  } while (cursor);
  return { events, count, first };
}

/** 이름표(id·turn 이름)만 다르고 나머지는 같다: 순서, 종류, 내용, 시각, 어느 이벤트가 한 턴인가. */
function assertSameTranscript(actual, expected, label) {
  const plain = (events) => events.map((e) => ({ type: e.type, payload: e.payload, created_at: e.created_at }));
  const turns = (events) => {
    const names = new Map();
    return events.map((e) => {
      if (e.type === 'usage_limits') return e.turn_id;
      if (!names.has(e.turn_id)) names.set(e.turn_id, names.size);
      return names.get(e.turn_id);
    });
  };
  assert.equal(actual.length, expected.length, `${label}: event count`);
  const [a, b] = [plain(actual), plain(expected)];
  for (let i = 0; i < a.length; i += 1) assert.deepEqual(a[i], b[i], `${label}: event ${i} (${actual[i].id})`);
  assert.deepEqual(turns(actual), turns(expected), `${label}: turns`);
  assert.equal(new Set(actual.map((e) => e.id)).size, actual.length, `${label}: ids are unique`);
}

for (const cli of ['claude', 'codex']) {
  test(`${cli}: pages of any size add up to the transcript the full read gave`, async (t) => {
    const dir = await scratch(t);
    const seenTypes = new Set();
    for (let seed = 1; seed <= (LARGE ? 40 : 3); seed += 1) {
      const path = join(dir, `${seed}.jsonl`);
      await writeTranscript(path, RECORDS[cli]({ seed, turns: 25, toolBytes: 1500 }));
      const old = await legacyHistory(cli, path);
      for (const event of old.events) seenTypes.add(event.type);
      // 구간을 아주 작게 — 경계가 모든 종류의 줄 사이에 놓인다.
      for (const [pageBytes, spanBytes] of [[1500, 700], [6000, 3000], [40_000, 1 * MIB], [100 * MIB, 2000]]) {
        const label = `${cli} seed ${seed} page ${pageBytes} span ${spanBytes}`;
        const { events, count, first } = await walk(new TranscriptPages({ spanBytes }), cli, path, pageBytes);
        assertSameTranscript(events, old.events, label);
        assert.equal(first.title, old.title, `${label}: title`);
        assert.equal(first.cwd, old.cwd, `${label}: cwd`);
        assert.equal(first.createdAt, old.createdAt, `${label}: created`);
        if (pageBytes === 1500) assert.ok(count > 10, `${label}: ${count} pages`);
      }
      const whole = await new TranscriptPages().page(request(cli, path));
      assertSameTranscript(whole.events, old.events, `${cli} seed ${seed} unpaged`);
      assert.equal(whole.omitted, 0);
    }
    for (const type of ['user_prompt', 'text', 'reasoning', 'tool_call', 'tool_update', 'image', 'usage', 'system']) {
      assert.ok(seenTypes.has(type), `the synthetic ${cli} records include ${type}`);
    }
  });

  test(`${cli}: a page costs what it shows, not the size of the file`, async (t) => {
    const dir = await scratch(t);
    const path = join(dir, 'large.jsonl');
    // 60MB. 그중 24MB 는 한 줄이다.
    const size = await writeTranscript(path, RECORDS[cli]({ seed: 3, turns: 20 }), {
      minBytes: 60 * MIB,
      more: (round) => RECORDS[cli]({ seed: 100 + round, turns: 60, toolBytes: 20_000, imageChars: 8_000, compactedBytes: 400_000 }),
      giant: async (write) => {
        const [open, close] = cli === 'claude'
          ? ['{"type":"user","uuid":"giant","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"giant","content":[{"type":"text","text":"', '"}]}]}}\n']
          : ['{"timestamp":"2026-12-01T00:00:00.000Z","type":"response_item","payload":{"type":"function_call_output","call_id":"giant","output":"', '"}}\n'];
        await write(open);
        for (let i = 0; i < 24; i += 1) await write('g'.repeat(MIB));
        await write(close);
      },
    });
    const pages = new TranscriptPages();
    const first = await pages.page(request(cli, path, { pageBytes: 128 * 1024 }));
    assert.ok(first.events.length > 10 && first.next_before);
    // 뒤에 붙은 제목(claude `custom-title`)은 처음 한 번, 끝에서 32MiB 까지만 찾는다.
    const titleSearch = cli === 'claude' ? 32 * MIB : 0;
    assert.ok(pages.lastBytesRead < titleSearch + 24 * MIB, `the newest page read ${pages.lastBytesRead} of ${size} bytes`);
    const second = await pages.page(request(cli, path, { pageBytes: 128 * 1024, before: first.next_before }));
    assert.ok(second.events.length > 10);
    assert.ok(pages.lastBytesRead < 24 * MIB, `the second page read ${pages.lastBytesRead} of ${size} bytes`);

    const old = await legacyHistory(cli, path);
    const { events } = await walk(new TranscriptPages(), cli, path, 256 * 1024);
    assertSameTranscript(events, old.events, `${cli} 60MB`);
    // 옛 서버는 페이지를 모른다 — 창 하나를 주고, 다 세지 않았으므로 건수는 모른다고 한다.
    const unpaged = await new TranscriptPages().page(request(cli, path, { maxEvents: 300 }));
    assert.ok(unpaged.events.length >= 300 && unpaged.events.length <= 302);
    assert.equal(unpaged.omitted, null);
    assert.equal(unpaged.next_before, null);
    assertSameTranscript(unpaged.events, old.events.slice(-unpaged.events.length), `${cli} 60MB unpaged`);
  });

  test(`${cli}: a cursor from before the update continues at the same event`, async (t) => {
    const path = join(await scratch(t), 'legacy.jsonl');
    await writeTranscript(path, RECORDS[cli]({ seed: 5, turns: 30 }));
    const old = await legacyHistory(cli, path);
    const all = (await walk(new TranscriptPages(), cli, path, 100 * MIB)).events;
    for (const seq of [2, 7, Math.floor(old.events.length / 2), old.events.length - 2]) {
      const { events } = await walk(new TranscriptPages({ spanBytes: 3000 }), cli, path, 5000, { before: `${SESSION}:${seq}` });
      assertSameTranscript(events, old.events.slice(0, seq - 1), `${cli} legacy cursor ${seq}`);
      assert.deepEqual(events.map((e) => e.id), all.slice(0, seq - 1).map((e) => e.id));
      // 커서에서 끊긴 턴은 화면에 이미 있는 이름(옛 이름)으로 이어진다.
      if (old.events[seq - 1].turn_id === old.events[seq - 2].turn_id && old.events[seq - 1].type !== 'usage_limits') {
        assert.equal(events.at(-1).turn_id, old.events[seq - 1].turn_id);
      }
    }
    await assert.rejects(new TranscriptPages().page(request(cli, path, { pageBytes: 5000, before: `${SESSION}:999999` })), { code: 'history_cursor_expired' });
    // 시간 안에 못 찾으면 오류가 아니라 할 일을 알려 준다(한 조각은 읽으므로 그보다 큰 기록으로).
    const size = await writeTranscript(path, RECORDS[cli]({ seed: 5, turns: 60, toolBytes: 60_000 }));
    assert.ok(size > 2 * MIB);
    const count = (await legacyHistory(cli, path)).events.length;
    const late = await new TranscriptPages({ legacyMs: 0 }).page(request(cli, path, { pageBytes: 5000, before: `${SESSION}:${count - 2}` }));
    assert.equal(late.next_before, null);
    assert.deepEqual(late.events.map((e) => [e.type, e.payload.text]), [['system', 'Reload this session to read earlier history.']]);
  });

  test(`${cli}: a session that keeps growing keeps its ids, and pages neither repeat nor skip`, async (t) => {
    const path = join(await scratch(t), 'growing.jsonl');
    const lines = [];
    for (const row of RECORDS[cli]({ seed: 8, turns: 30 })) lines.push(`${row.raw ?? JSON.stringify(row)}\n`);
    let at = Math.floor(lines.length / 2);
    await writeFile(path, lines.slice(0, at).join(''));
    const pages = new TranscriptPages({ spanBytes: 3000 });
    const start = await legacyHistory(cli, path);
    const read = await walk(pages, cli, path, 5000, {
      onPage: async () => {
        await appendFile(path, lines.slice(at, at + 3).join(''));
        at += 3;
      },
    });
    assertSameTranscript(read.events, start.events, `${cli} read while growing`);

    // 다 자란 뒤 다시 읽어도, 파일 끝에서 닫은 것(진행 중이던 턴의 사용량 등) 말고는 id 가 그대로다.
    const grown = (await walk(pages, cli, path, 5000)).events;
    const ids = new Map(grown.map((e, i) => [e.id, i]));
    const closed = read.events.filter((e) => /:e\d/.test(e.id));
    assert.ok(closed.length <= 3);
    const settled = read.events.filter((e) => !/:e\d/.test(e.id) && e.type !== 'usage_limits');
    let previous = -1;
    for (const event of settled) {
      const index = ids.get(event.id);
      assert.ok(index !== undefined && index > previous, `${event.id} is still there, in order`);
      assert.equal(grown[index].type, event.type);
      previous = index;
    }
  });

  test(`${cli}: running out of time gives shorter pages, never a wrong transcript`, async (t) => {
    const path = join(await scratch(t), 'slow.jsonl');
    await writeTranscript(path, RECORDS[cli]({ seed: 9, turns: 25 }));
    const old = await legacyHistory(cli, path);
    const none = { spanBytes: 1000, pageBytes: 0, pageMs: 0, emptyPageMs: 0, turnMs: 0 };
    const { events, count } = await walk(new TranscriptPages(none), cli, path, 20_000);
    assert.ok(count > 20);
    // 턴의 시작을 못 찾은 사용량은 일부만 더한 수 대신 빠진다. 나머지는 모두 그대로다.
    const withoutUsage = (list) => list.filter((e) => e.type !== 'usage');
    assert.deepEqual(
      withoutUsage(events).map((e) => [e.type, e.payload, e.created_at]),
      withoutUsage(old.events).map((e) => [e.type, e.payload, e.created_at]),
    );
    const usage = old.events.filter((e) => e.type === 'usage').map((e) => JSON.stringify([e.payload, e.created_at]));
    for (const event of events.filter((e) => e.type === 'usage')) assert.ok(usage.includes(JSON.stringify([event.payload, event.created_at])));
  });
}

test('opening the same session on several screens reads it once', async (t) => {
  const path = join(await scratch(t), 'shared.jsonl');
  await writeTranscript(path, RECORDS.claude({ seed: 2, turns: 30 }));
  const pages = new TranscriptPages();
  const [a, b, c] = await Promise.all([1, 2, 3].map(() => pages.page(request('claude', path, { pageBytes: 20_000 }))));
  assert.equal(pages.reads, 1);
  assert.equal(a, b);
  assert.equal(a, c);
  // 그 사이 자란 기록은 나누지 않는다.
  const before = pages.page(request('claude', path, { pageBytes: 20_000 }));
  await new Promise((resolve) => setImmediate(resolve));
  await appendFile(path, `${JSON.stringify({ type: 'user', uuid: 'late', timestamp: '2026-12-02T00:00:00.000Z', message: { role: 'user', content: 'late prompt' } })}\n`);
  const after = await pages.page(request('claude', path, { pageBytes: 20_000 }));
  assert.equal(after.events.at(-1).payload.text, 'late prompt');
  assert.notEqual((await before).events.at(-1).payload.text, after.events.at(-1).payload.phase ?? '');
});

test('a cursor into a file that was replaced is refused, and what was remembered about it is dropped', async (t) => {
  const dir = await scratch(t);
  const path = join(dir, 'replaced.jsonl');
  await writeTranscript(path, RECORDS.claude({ seed: 2, turns: 40 }));
  const pages = new TranscriptPages();
  const first = await pages.page(request('claude', path, { pageBytes: 5000 }));
  assert.ok(first.next_before);
  await writeTranscript(join(dir, 'next.jsonl'), RECORDS.claude({ seed: 4, turns: 3, toolBytes: 10 }));
  await rename(join(dir, 'next.jsonl'), path);
  await assert.rejects(pages.page(request('claude', path, { pageBytes: 5000, before: first.next_before })), { code: 'history_cursor_expired' });
  const old = await legacyHistory('claude', path);
  const { events, first: summary } = await walk(pages, 'claude', path, 5000);
  assertSameTranscript(events, old.events, 'replaced file');
  assert.equal(summary.title, old.title);
  for (const before of ['', 'x', `${SESSION}:b1.0`, `${SESSION}:b-1.0`, `other:b0.0`, `${SESSION}:limits:codex:now`].slice(1)) {
    await assert.rejects(pages.page(request('claude', path, { pageBytes: 5000, before })), { code: 'history_cursor_expired' }, before);
  }
});

test('text with a line separator character is one record', async (t) => {
  const path = join(await scratch(t), 'separator.jsonl');
  const text = 'first\u2028second\u2029third';
  await writeFile(path, `${JSON.stringify({ type: 'user', uuid: 'u1', cwd: '/tmp', timestamp: '2026-12-01T00:00:00.000Z', message: { role: 'user', content: text } })}\n`);
  const page = await new TranscriptPages().page(request('claude', path, { pageBytes: 5000 }));
  assert.deepEqual(page.events.map((e) => e.payload.text), [text]);
});

test('an empty record file has no pages', async (t) => {
  const path = join(await scratch(t), 'empty.jsonl');
  await writeFile(path, '');
  for (const cli of ['claude', 'codex']) {
    const page = await new TranscriptPages().page(request(cli, path, { pageBytes: 5000 }));
    assert.deepEqual([page.events, page.next_before], [[], null]);
  }
});

test('records over 1 GB open quickly, and read the same as the full read', {
  skip: LARGE ? false : 'set AWB_LARGE_TRANSCRIPT_TEST=1 (writes 1.2 GB per CLI, takes minutes)',
  timeout: 1_800_000,
}, async (t) => {
  const dir = await scratch(t);
  for (const cli of ['claude', 'codex']) {
    const path = join(dir, `${cli}.jsonl`);
    await writeTranscript(path, RECORDS[cli]({ seed: 3, turns: 20 }), {
      minBytes: 1200 * MIB,
      more: (round) => RECORDS[cli]({ seed: 100 + round, turns: 120, toolBytes: 60_000, imageChars: 200_000, compactedBytes: 4 * MIB }),
      giant: async (write) => {
        const [open, close] = cli === 'claude'
          ? ['{"type":"user","uuid":"giant","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"giant","content":[{"type":"text","text":"', '"}]}]}}\n']
          : ['{"timestamp":"2026-12-01T00:00:00.000Z","type":"response_item","payload":{"type":"function_call_output","call_id":"giant","output":"', '"}}\n'];
        await write(open);
        for (let i = 0; i < 150; i += 1) await write('g'.repeat(MIB));
        await write(close);
      },
    });
    const { size } = await stat(path);
    const pages = new TranscriptPages();
    const started = performance.now();
    const first = await pages.page(request(cli, path, { pageBytes: 128 * 1024 }));
    const firstMs = Math.round(performance.now() - started);
    assert.ok(first.events.length > 10);
    assert.ok(firstMs < 10_000, `${cli}: the newest page took ${firstMs} ms`);
    let slowest = 0;
    let mark = performance.now();
    const { events, count } = await walk(pages, cli, path, 256 * 1024, {
      onPage: () => { slowest = Math.max(slowest, performance.now() - mark); mark = performance.now(); },
    });
    const old = await legacyHistory(cli, path);
    assertSameTranscript(events, old.events, `${cli} ${size} bytes`);
    t.diagnostic(`${cli}: ${Math.round(size / 1e6)} MB, ${events.length} events in ${count} pages, newest page ${firstMs} ms, slowest page ${Math.round(slowest)} ms`);
    await rm(path);
  }
});

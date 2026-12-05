// 세션 컴포저의 보내지 않은 입력 — 이 브라우저의 localStorage 에 세션마다 남긴다(sessionDraft.ts).
// 새로고침·서버 재시작 뒤에도 돌아오고, 서버에는 아무것도 보내지 않는다.
//
// 실행:  node --import tsx --test apps/client/test/session-draft.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SESSION_DRAFT_MAX_AGE_MS,
  SESSION_DRAFT_MAX_CHARS,
  SESSION_DRAFT_PREFIX,
  loadSessionDraft,
  pruneSessionDrafts,
  saveSessionDraft,
  sessionDraftKey,
} from '../src/components/sessions/sessionDraft.ts';

function memoryStorage({ quota = Infinity } = {}) {
  const map = new Map();
  const used = () => [...map.values()].reduce((n, v) => n + v.length, 0);
  return {
    map,
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => {
      const next = used() - (map.get(k)?.length ?? 0) + String(v).length;
      if (next > quota) throw new Error('QuotaExceededError');
      map.set(k, String(v));
    },
    removeItem: (k) => { map.delete(k); },
  };
}

const KEY = sessionDraftKey('acct', 'host-1', 'codex', 'sess-1');

test('a draft is kept per session and blank text removes it', () => {
  const storage = memoryStorage();
  saveSessionDraft(KEY, '쓰던 글\n두 번째 줄', storage, 1000);
  assert.equal(loadSessionDraft(KEY, storage, 2000), '쓰던 글\n두 번째 줄');
  assert.equal(loadSessionDraft(sessionDraftKey('acct', 'host-1', 'codex', 'sess-2'), storage, 2000), '', 'another session starts empty');
  saveSessionDraft(KEY, '   \n', storage, 3000);
  assert.equal(storage.length, 0, 'a cleared composer leaves nothing behind');
});

test('expired drafts are not restored and pruning keeps only the newest', () => {
  const storage = memoryStorage();
  saveSessionDraft(KEY, 'old', storage, 0);
  assert.equal(loadSessionDraft(KEY, storage, SESSION_DRAFT_MAX_AGE_MS + 1), '');
  assert.equal(storage.length, 0, 'the expired entry is dropped when read');

  for (let i = 0; i < 6; i++) saveSessionDraft(`k${i}`, `draft ${i}`, storage, 1000 + i);
  storage.setItem(`${SESSION_DRAFT_PREFIX}broken`, '{');
  storage.setItem('auth_token', 'unrelated');
  pruneSessionDrafts(storage, 2000, 3);
  assert.deepEqual([...storage.map.keys()].sort(), ['auth_token', `${SESSION_DRAFT_PREFIX}k3`, `${SESSION_DRAFT_PREFIX}k4`, `${SESSION_DRAFT_PREFIX}k5`]);
});

test('a full storage drops old drafts oldest-first until the current one fits, and never throws', () => {
  const storage = memoryStorage({ quota: 400 });
  for (let i = 0; i < 6; i++) saveSessionDraft(`k${i}`, 'x'.repeat(30), storage, i);
  saveSessionDraft(KEY, 'y'.repeat(150), storage, 100);
  assert.equal(loadSessionDraft(KEY, storage, 101), 'y'.repeat(150), 'saved after older drafts were pruned');
  assert.equal(loadSessionDraft('k5', storage, 101), 'x'.repeat(30), 'only as many old drafts as needed were dropped, oldest first');
  assert.equal(loadSessionDraft('k0', storage, 101), '');

  const tiny = memoryStorage({ quota: 10 });
  assert.doesNotThrow(() => saveSessionDraft(KEY, 'too long for this storage', tiny, 1));
  assert.equal(tiny.length, 0);

  const huge = memoryStorage();
  saveSessionDraft(KEY, 'z'.repeat(SESSION_DRAFT_MAX_CHARS + 1), huge, 1);
  assert.equal(huge.length, 0, 'an oversized draft is not stored');

  const blocked = { get length() { throw new Error('denied'); }, key() { throw new Error('denied'); }, getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  assert.doesNotThrow(() => saveSessionDraft(KEY, 'text', blocked, 1));
  assert.equal(loadSessionDraft(KEY, blocked, 1), '');
  assert.doesNotThrow(() => pruneSessionDrafts(blocked, 1));
  assert.equal(loadSessionDraft(KEY, null), '');
});

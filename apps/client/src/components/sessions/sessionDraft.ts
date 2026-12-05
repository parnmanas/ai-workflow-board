/**
 * The unsent text in a session's composer, kept in this browser's localStorage so a
 * page refresh, a server restart or a deploy reload does not lose what was being typed.
 *
 * Browser-only on purpose: it costs the server nothing, and a draft belongs to the
 * device it was typed on. Writes are debounced by the composer, not synced live.
 * Attached images are not kept — they can be megabytes each and localStorage holds
 * about 5 MB per origin.
 *
 * One entry per session (`awb.sessionDraft:<account>/<host>/<cli>/<session>`), so a
 * keystroke rewrites only that session's draft. Stale entries are pruned when a
 * composer opens: older than MAX_AGE_MS, or beyond the MAX_DRAFTS newest.
 */

export const SESSION_DRAFT_PREFIX = 'awb.sessionDraft:';
export const SESSION_DRAFT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const SESSION_DRAFT_MAX_COUNT = 50;
/** A draft longer than this is not stored — it would crowd out every other draft. */
export const SESSION_DRAFT_MAX_CHARS = 200_000;

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

interface StoredDraft {
  text: string;
  at: number;
}

function defaultStorage(): DraftStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    // Some privacy modes throw on access.
    return null;
  }
}

function parse(raw: string | null): StoredDraft | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (value && typeof value.text === 'string' && typeof value.at === 'number') return value;
  } catch {
    /* not ours or truncated */
  }
  return null;
}

export function sessionDraftKey(accountId: string, managerId: string, cli: string, sessionId: string): string {
  return `${accountId}/${managerId}/${cli}/${sessionId}`;
}

/** The saved draft for this session, or '' (also when it has expired). */
export function loadSessionDraft(key: string, storage: DraftStorage | null = defaultStorage(), now = Date.now()): string {
  if (!storage || !key) return '';
  try {
    const draft = parse(storage.getItem(SESSION_DRAFT_PREFIX + key));
    if (!draft) return '';
    if (now - draft.at > SESSION_DRAFT_MAX_AGE_MS) {
      storage.removeItem(SESSION_DRAFT_PREFIX + key);
      return '';
    }
    return draft.text;
  } catch {
    return '';
  }
}

/** Store the draft; blank text removes it. Never throws — a full or blocked storage just keeps nothing. */
export function saveSessionDraft(key: string, text: string, storage: DraftStorage | null = defaultStorage(), now = Date.now()): void {
  if (!storage || !key) return;
  const name = SESSION_DRAFT_PREFIX + key;
  try {
    if (!text.trim() || text.length > SESSION_DRAFT_MAX_CHARS) {
      storage.removeItem(name);
      return;
    }
    const value = JSON.stringify({ text, at: now } satisfies StoredDraft);
    try {
      storage.setItem(name, value);
      return;
    } catch {
      /* full — the draft being typed now matters more than old ones */
    }
    for (const old of listDrafts(storage).filter((draft) => draft.name !== name).reverse()) {
      storage.removeItem(old.name);
      try {
        storage.setItem(name, value);
        return;
      } catch {
        /* still full */
      }
    }
  } catch {
    /* storage unavailable */
  }
}

/** Every stored draft, newest first. */
function listDrafts(storage: DraftStorage): Array<{ name: string; at: number }> {
  const drafts: Array<{ name: string; at: number }> = [];
  for (let i = 0; i < storage.length; i++) {
    const name = storage.key(i);
    if (!name?.startsWith(SESSION_DRAFT_PREFIX)) continue;
    drafts.push({ name, at: parse(storage.getItem(name))?.at ?? 0 });
  }
  return drafts.sort((a, b) => b.at - a.at);
}

/** Drop expired drafts and all but the `keep` newest. */
export function pruneSessionDrafts(storage: DraftStorage | null = defaultStorage(), now = Date.now(), keep = SESSION_DRAFT_MAX_COUNT): void {
  if (!storage) return;
  try {
    listDrafts(storage).forEach((draft, index) => {
      if (index >= keep || now - draft.at > SESSION_DRAFT_MAX_AGE_MS) storage.removeItem(draft.name);
    });
  } catch {
    /* storage unavailable */
  }
}

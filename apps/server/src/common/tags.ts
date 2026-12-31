/**
 * Tags (docs/tags.md): free words on a ticket, project, host, action, schedule … to find and group it by. One rule for all of
 * them, so that a word typed in two places is the same tag. A column keeps them as JSON text, `[]` when there are none.
 */
export const MAX_TAGS = 30;
export const MAX_TAG_LENGTH = 60;

/** Tags: trimmed, de-duplicated case-insensitively (first spelling wins), bounded. */
export function normalizeTags(input: unknown): string[] {
  let raw: unknown[] = [];
  if (Array.isArray(input)) raw = input;
  else if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('[')) {
      try { raw = JSON.parse(trimmed); } catch { raw = trimmed.split(','); }
    } else raw = trimmed.split(',');
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of raw) {
    const tag = String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, MAX_TAG_LENGTH);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

export function parseTags(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * The tags of a project, host, action, memo … A person may type `#game`; the `#` is only how a tag is shown. (Ticket tags keep
 * theirs: `Action.trigger_label` is compared with them letter by letter.)
 */
export function cleanTags(input: unknown): string[] {
  return normalizeTags(normalizeTags(input).map((tag) => tag.replace(/^#+/, '')));
}

/** The same as a text column stores them. */
export function storedTags(input: unknown): string {
  return JSON.stringify(cleanTags(input));
}

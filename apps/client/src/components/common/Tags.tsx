import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api';
import { useToast } from '../../contexts/ToastContext';
import { usePageQuery } from '../../hooks/usePageQuery';
import { t } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import type { TagKind, TagUse } from '../../types';
import { TagInput } from './TagInput';

/** Two spellings of one tag, as the server and the tag input see it too. */
const sameTag = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

interface Tagged { tags?: string[] | null }

/** The tags of a card or row. Draws nothing where there are none. */
export function TagChips({ tags, style }: Tagged & { style?: React.CSSProperties }) {
  if (!tags?.length) return null;
  return <span className="awb-tags" style={style}>{tags.map((tag) => <span key={tag} className="awb-tag">#{tag}</span>)}</span>;
}

/** One tag to filter by, or all. Pressing the chosen one again shows all. */
export function TagFilter({ tags, value, onChange }: { tags: readonly string[]; value: string; onChange(tag: string): void }) {
  useLocale();
  if (!tags.length) return null;
  return (
    <div className="awb-tag-filter" role="group" aria-label={t('Tags')}>
      {['', ...tags].map((tag) => {
        const chosen = sameTag(tag, value);
        return (
          <button key={tag || ' '} type="button" className="awb-tag" aria-pressed={chosen} onClick={() => onChange(chosen ? '' : tag)}>
            {tag ? `#${tag}` : t('All')}
          </button>
        );
      })}
    </div>
  );
}

/** Every tag on these items, the most used first. */
function tagsOf(items: readonly Tagged[]): string[] {
  const uses = new Map<string, { tag: string; count: number }>();
  for (const tag of items.flatMap((item) => item.tags ?? [])) {
    const use = uses.get(tag.toLowerCase());
    if (use) use.count += 1;
    else uses.set(tag.toLowerCase(), { tag, count: 1 });
  }
  return [...uses.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)).map((use) => use.tag);
}

/**
 * The tag filter of a list, kept in the address (`?tag=`). `ready`: the list has been read — until then a tag from the address
 * stays chosen, afterwards one that nothing carries any more is dropped instead of leaving an empty list without its button.
 */
export function useTagFilter<T extends Tagged>(items: readonly T[], ready: boolean) {
  const [query, updateQuery] = usePageQuery();
  const asked = query.get('tag') ?? '';
  const tags = useMemo(() => tagsOf(items), [items]);
  const tag = ready && !tags.some((name) => sameTag(name, asked)) ? '' : asked;
  const shown = useMemo(() => (tag ? items.filter((item) => item.tags?.some((name) => sameTag(name, tag))) : items), [items, tag]);
  const filter = tags.length > 0 && <TagFilter tags={tags} value={tag} onChange={(next) => updateQuery({ tag: next || null })} />;
  return { tag, shown, filter };
}

/** A tag input that offers the tags in use anywhere in the account, those of the same kind of thing first. */
export function TagField({ kind, ...input }: { kind: TagKind } & Omit<React.ComponentProps<typeof TagInput>, 'suggestions'>) {
  const [uses, setUses] = useState<TagUse[]>([]);
  useEffect(() => {
    let gone = false;
    // Without them, or with an answer of another shape, the field still takes any tag.
    api.listTags().then(({ tags }) => { if (!gone && Array.isArray(tags)) setUses(tags); }).catch(() => undefined);
    return () => { gone = true; };
  }, []);
  const suggestions = useMemo(() => uses.map(({ tag, count, kinds }) => ({ tag, count: (kinds[kind] ?? 0) * 1000 + count })), [uses, kind]);
  return <TagInput {...input} suggestions={suggestions} />;
}

/**
 * The tags of an open item, changed in place: a press on them opens a tag field over them, and every change is saved at once.
 * Give it the item's id as its key, so that a half-typed tag never ends up on the next item.
 */
export function TagEditor({ tags, kind, onSave }: { tags: string[]; kind: TagKind; onSave(next: string[]): Promise<unknown> }) {
  useLocale();
  const { showToast } = useToast();
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  /** What was asked for, as long as the item does not have it yet. */
  const [wanted, setWanted] = useState<string[] | null>(null);
  const latest = useRef<string[] | null>(null);
  const saving = useRef(false);
  const backToOpener = useRef(false);
  const shown = wanted ?? tags;

  const save = async () => {
    saving.current = true;
    try {
      // One request at a time, always with the newest choice: answers that overtake each other would bring old tags back.
      while (latest.current) {
        const next = latest.current;
        await onSave(next);
        if (latest.current === next) latest.current = null;
      }
    } catch (error: any) {
      latest.current = null;
      showToast(error?.message || t('Not saved'), 'error');
    } finally {
      saving.current = false;
      setWanted(null);
    }
  };
  const change = (next: string[]) => {
    latest.current = next;
    setWanted(next);
    if (!saving.current) void save();
  };

  useEffect(() => {
    if (!open) {
      if (backToOpener.current) root.current?.querySelector<HTMLElement>('.awb-tag--add')?.focus();
      backToOpener.current = false;
      return;
    }
    // Opened just now: the pressed button is hidden from here on. Or the button of a removed tag had the focus and is gone.
    const field = root.current?.querySelector('.awb-tag-editor-field');
    if (!field?.contains(document.activeElement)) field?.querySelector('input')?.focus();
  }, [open, shown.length]);

  return (
    <div
      ref={root}
      className="awb-tag-editor"
      data-open={open || undefined}
      // Buttons do not take the focus from the text field: on a phone the keyboard would go down and up again.
      onMouseDown={(event) => { if (open && !(event.target instanceof HTMLInputElement)) event.preventDefault(); }}
      // Another window in front is not the end of it.
      onBlur={(event) => { if (open && document.hasFocus() && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.stopPropagation();
        backToOpener.current = true;
        setOpen(false);
      }}
    >
      <div className="awb-tags" role="group" aria-label={t('Tags')}>
        {shown.map((tag) => <button key={tag} type="button" className="awb-tag" onClick={() => setOpen(true)}>#{tag}</button>)}
        <button type="button" className="awb-tag awb-tag--add" onClick={() => setOpen(true)}>{t('+ Tag')}</button>
      </div>
      {open && <div className="awb-tag-editor-field"><TagField kind={kind} value={shown} onChange={change} /></div>}
    </div>
  );
}

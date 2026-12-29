import React, { useLayoutEffect, useRef } from 'react';
import { flushSync } from 'react-dom';
import Markdown from '../common/Markdown';
import { isPlain, movedPlace, sourceOffset } from './memoText';

/** Memo text as it is read: exactly as typed, or drawn as Markdown when it has any. */
export const MemoText = React.memo(function MemoText({ text }: { text: string }) {
  return isPlain(text) ? <div className="memo-plain">{text}</div> : <Markdown text={text} />;
});

/** The visible text left of a point on the screen; null when the point is not in `root`. */
function textBefore(root: HTMLElement, x: number, y: number): string | null {
  const page = document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null };
  const at = page.caretPositionFromPoint?.(x, y);
  const old = at ? null : document.caretRangeFromPoint?.(x, y);
  const [node, offset] = at ? [at.offsetNode, at.offset] : [old?.startContainer, old?.startOffset ?? 0];
  if (!node || !root.contains(node)) return null;
  const range = document.createRange();
  range.selectNodeContents(root);
  range.setEnd(node, offset);
  return range.toString();
}

/** Browsers that cannot size a text field by its content (`field-sizing` in memo.css) get its height from here. */
const grows = typeof CSS !== 'undefined' && !!CSS.supports?.('field-sizing', 'content');
export function fit(field: HTMLTextAreaElement | null): void {
  if (grows || !field) return;
  field.style.height = 'auto';
  field.style.height = `${field.scrollHeight}px`;
}

/**
 * Words of a memo that turn into a text field where they are tapped, with the caret at that place. Reading shows them drawn, so
 * links open and headings look like headings.
 */
export const MemoWords = React.memo(function MemoWords({ id, text, active, caret, label, placeholder, readOnly, onOpen, onType, onKey, onLeave }: {
  id: string;
  text: string;
  active: boolean;
  /** Where the caret goes; a new object moves it again. */
  caret: { at: number } | null;
  label: string;
  placeholder?: string;
  readOnly?: boolean;
  onOpen: (id: string, at: number) => void;
  onType: (id: string, text: string, caret: number) => void;
  onKey: (id: string, event: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onLeave: (id: string) => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const old = field.current && field.current === document.activeElement ? { text: field.current.value, from: field.current.selectionStart, to: field.current.selectionEnd } : null;
  useLayoutEffect(() => {
    fit(field.current);
    // Words that changed elsewhere are new to the field, and a browser puts the caret behind them. It stays where it was.
    if (old && old.text !== text) field.current?.setSelectionRange(movedPlace(old.text, text, old.from), movedPlace(old.text, text, old.to));
  }, [text, active]);
  useLayoutEffect(() => {
    const box = field.current;
    if (!box || !caret) return;
    box.focus({ preventScroll: true });
    box.setSelectionRange(caret.at, caret.at);
    box.scrollIntoView?.({ block: 'nearest' });
  }, [caret, active]);

  if (active && !readOnly) {
    return <textarea ref={field} className="memo-field" data-block={id} value={text} rows={1} aria-label={label} placeholder={placeholder}
      onChange={event => onType(id, event.target.value, event.target.selectionStart)}
      onKeyDown={event => onKey(id, event)} onBlur={() => onLeave(id)} />;
  }
  const open = (at: number) => { if (!readOnly) flushSync(() => onOpen(id, at)); };
  return <div className="memo-view" data-empty={text ? undefined : ''} {...(readOnly ? {} : {
    tabIndex: 0, role: 'textbox', 'aria-multiline': true, 'aria-readonly': true, 'aria-label': text ? undefined : placeholder || label,
    onClick: (event: React.MouseEvent<HTMLDivElement>) => {
      // A link opens, and marked words can be copied.
      if ((event.target as Element).closest('a, button') || !(window.getSelection()?.isCollapsed ?? true)) return;
      const before = textBefore(event.currentTarget, event.clientX, event.clientY);
      open(before === null ? text.length : sourceOffset(text, before));
    },
    onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'Enter' || event.target !== event.currentTarget) return;
      event.preventDefault();
      open(text.length);
    },
  })}>
    {text ? <MemoText text={text} /> : <span className="memo-hint">{placeholder ?? ''}</span>}
  </div>;
});

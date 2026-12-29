import React, { useEffect, useLayoutEffect, useState } from 'react';
import { t as translate } from '../../i18n/core';
import { tokens } from '../../tokens';
import { Button, Modal } from '../common';
import type { TranscriptBlock } from './sessionTranscript.logic';

interface Props {
  input: Extract<TranscriptBlock, { kind: 'prompt' }> | null;
  inputRef: React.RefObject<HTMLDivElement | null>;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  follow: boolean;
  hasOlder: boolean;
  loadingOlder: boolean;
  error: string | null;
  loadOlder: () => Promise<void>;
}

export default function SessionLastInput({ input, inputRef, scrollRef, follow, hasOlder, loadingOlder, error, loadOlder }: Props) {
  const [open, setOpen] = useState(false);
  const [offscreenKey, setOffscreenKey] = useState<string | null>(null);
  const inputKey = input?.key;
  useEffect(() => {
    const bubble = inputRef.current;
    if (!bubble || !inputKey) return;
    if (typeof IntersectionObserver === 'undefined') {
      setOffscreenKey(inputKey);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      // A busy browser hands over several entries at once; only the last one says how it is now.
      setOffscreenKey(entries[entries.length - 1].intersectionRatio < 0.99 ? inputKey : null);
    }, { root: scrollRef.current, threshold: 0.99 });
    observer.observe(bubble);
    return () => observer.disconnect();
  }, [inputKey, inputRef, scrollRef]);

  // Search only on request. Reuse normal paging so live arrivals, anchoring,
  // retries and navigating away behave exactly like scrolling back manually.
  useEffect(() => {
    if (open && !input && hasOlder && !loadingOlder && !error) void loadOlder();
  }, [open, input, hasOlder, loadingOlder, error, loadOlder]);

  const show = open || (input ? offscreenKey === input.key : hasOlder);
  useLayoutEffect(() => {
    // The viewport shrinks when the preview appears, sometimes partway
    // through smooth scrolling. Re-align when follow resumes as well.
    const el = scrollRef.current;
    if (el && show && follow) el.scrollTop = el.scrollHeight;
  }, [show, follow, scrollRef]);

  if (!show) return null;
  const jump = () => {
    const el = scrollRef.current;
    const bubble = inputRef.current;
    if (el && bubble) el.scrollTop += bubble.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
    setOpen(false);
  };
  return (
    <>
      <button type="button" className="awb-session-last-input" aria-haspopup="dialog"
        aria-label={translate('마지막 입력 보기')} onClick={() => setOpen(true)}>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-6 3V7a3 3 0 0 1 3-3Z" />
          <path d="M8 9h8M8 13h5" />
        </svg>
        <span>{input ? translate('마지막 입력') : translate('마지막 입력 보기')}</span>
        <span className="awb-session-last-input-text">{input?.text}</span>
        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
          <path d="m6 4 4 4-4 4" />
        </svg>
      </button>
      <Modal isOpen={open} onClose={() => setOpen(false)} title={translate('마지막 입력')} scrollBody maxWidth={680}
        footer={<>
          {input && <Button variant="ghost" onClick={jump}>{translate('대화에서 보기')}</Button>}
          {!input && error && <Button variant="secondary" onClick={() => void loadOlder()}>{translate('Retry')}</Button>}
          <Button variant="primary" onClick={() => setOpen(false)}>{translate('Close')}</Button>
        </>}>
        {input ? (
          <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 14, lineHeight: 1.65, color: tokens.colors.textPrimary }}>
            {input.text}
          </div>
        ) : error ? <div role="alert">{error}</div> : (
          <div role="status">{hasOlder ? translate('이전 기록에서 찾는 중…') : translate('불러온 기록에 직접 입력한 메시지가 없습니다.')}</div>
        )}
      </Modal>
    </>
  );
}

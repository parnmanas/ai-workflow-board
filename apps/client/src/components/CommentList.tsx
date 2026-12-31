import { getLocaleTag } from '../i18n/core';
import { t as translate, getLocale } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React, { useRef, useMemo, useCallback, useEffect, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Comment, CommentType } from '../types';
import { rawResourceUrl } from '../api';
import { tokens } from '../tokens';
import { renderMarkdown, handleMentionAwareCopy } from './common/Markdown';
import { effectiveMime } from './chat/utils/attachments';
import { COMMENT_TYPE_STYLES, resolveCommentType } from './comment-types';
import { useMentionViewportReader } from '../hooks/useMentionViewportReader';
import { useNotifications } from '../contexts/NotificationContext';
import MediaLightbox from './common/MediaLightbox';
import { ticketExecutionFailure } from '../tickets/commentVisibility';

interface CommentListProps {
  comments: Comment[];
  // src + mimetype so the modal can pick <img> vs <video>. mimetype is
  // optional so legacy callers (image-only flows) still type-check.
  onImagePreview?: (src: string, mimetype?: string) => void;
  // Phase 2B: lets the question OPEN/RESOLVED pill double as a toggle.
  // Optional so embeddings without question support can omit it.
  onSetCommentStatus?: (commentId: string, status: 'open' | 'resolved') => void;
  // Phase 2C: "Answer" button on open questions. Parent owns the reply state
  // (which question is being answered) so compose-area UX can show a banner.
  onReply?: (commentId: string) => void;
  // Highlight the row currently being replied to so the reply banner doesn't
  // feel disconnected from the question card.
  replyingToCommentId?: string | null;
  // Tier-1 F: comments with created_at > lastReadAt render with an unread
  // cue (small dot + slight tint). Snapshotted by the parent on mount so
  // the cutoff stays stable while the user reads.
  lastReadAt?: string | null;
  // Tier-1 H: per-type notification mute. Comments whose type is in this
  // set keep showing in the list (filter chip controls visibility) but
  // their unread dot is suppressed — "I see this exists, just don't ping me".
  mutedTypes?: Set<CommentType>;
  // Mention deep link target — when set, scroll the comment with this id
  // into view and briefly highlight it. Parent clears it via
  // onScrollToCommentConsumed once the jump has been performed so a
  // subsequent virtual rerender doesn't re-fire the highlight.
  scrollToCommentId?: string | null;
  onScrollToCommentConsumed?: () => void;
  // 동적 로딩: 코멘트는 최신이 위(DESC)라 더 오래된 코멘트는 목록 아래쪽에 있다.
  // 사용자가 하단에 근접하면 onLoadOlder 를 호출해 다음 페이지를 받는다. 아래로
  // append 되므로 스크롤 위치는 자동 유지된다(prepend 복원 hack 불필요).
  onLoadOlder?: () => void;
  hasMoreOlder?: boolean;
  loadingOlder?: boolean;
  // Ticket whose @-mentions should clear as their comments come into view.
  // Set by TicketPanel; omitted wherever this list is rendered outside a
  // ticket context, which simply disables the viewport reader.
  ticketIdForMentions?: string;
}

export default function CommentList({ comments, onImagePreview, onSetCommentStatus, onReply, replyingToCommentId, lastReadAt, mutedTypes, scrollToCommentId, onScrollToCommentConsumed, onLoadOlder, hasMoreOlder, loadingOlder, ticketIdForMentions }: CommentListProps) {
  useLocale();
  const lastReadMs = lastReadAt ? new Date(lastReadAt).getTime() : null;
  const { noteMentionsCleared } = useNotifications();
  const parentRef = useRef<HTMLDivElement>(null);
  const [lightboxId, setLightboxId] = useState<string | null>(null);

  // Phase 2D — visual threading. Comments arrive newest-first from the server.
  // We split them into top-level (no parent_id) and replies (parent_id set),
  // then re-flatten so each top-level row is immediately followed by its
  // replies in chronological (oldest-first) order. This reads naturally:
  //
  //   Q (newest top-level)
  //     ↳ A1 (oldest reply to Q)
  //     ↳ A2 (newer reply to Q)
  //   Q (older top-level)
  //     ↳ A3 …
  //
  // Replies whose parent isn't in the visible set (e.g., the question's type
  // chip is filtered off) fall through as orphan top-level rows so they're
  // never silently dropped.
  const flatRows = useMemo(() => {
    const repliesByParent = new Map<string, Comment[]>();
    const topLevel: Comment[] = [];
    for (const c of comments) {
      if (c.parent_id) {
        const arr = repliesByParent.get(c.parent_id) || [];
        arr.push(c);
        repliesByParent.set(c.parent_id, arr);
      } else {
        topLevel.push(c);
      }
    }
    const out: Array<{ comment: Comment; indent: 0 | 1; orphan?: boolean }> = [];
    const consumed = new Set<string>();
    for (const c of topLevel) {
      out.push({ comment: c, indent: 0 });
      consumed.add(c.id);
      const replies = repliesByParent.get(c.id);
      if (replies) {
        replies
          .slice()
          .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
          .forEach(r => {
            out.push({ comment: r, indent: 1 });
            consumed.add(r.id);
          });
      }
    }
    // Pick up orphans: a reply whose parent is hidden by the current filter.
    for (const c of comments) {
      if (!consumed.has(c.id)) out.push({ comment: c, indent: 0, orphan: true });
    }
    return out;
  }, [comments, getLocale()]);

  // 댓글 전체 미디어 갤러리, 화면에 보이는 순서대로 — 클릭은 다운로드가 아니라 팝업 + prev/next.
  const gallery = useMemo(() => {
    const out: Array<{ key: string; src: string; kind: 'image' | 'video'; caption?: string; filename?: string }> = [];
    for (const { comment } of flatRows) {
      for (const att of comment.attachments || []) {
        const mt = effectiveMime(att.file_mimetype, att.file_name);
        if (!mt.startsWith('image/') && !mt.startsWith('video/')) continue;
        out.push({
          key: att.id,
          src: rawResourceUrl(att.id),
          kind: mt.startsWith('video/') ? 'video' : 'image',
          caption: att.file_name,
          filename: att.file_name,
        });
      }
    }
    return out;
  }, [flatRows, getLocale()]);
  const lightboxIndex = lightboxId ? gallery.findIndex((g) => g.key === lightboxId) : -1;
  const openPreview = useCallback((src: string, mimetype?: string) => {
    const found = gallery.find((g) => g.src === src);
    if (found) {
      setLightboxId(found.key);
      return;
    }
    // 갤러리에 없는 src(레거시 경로) — 부모 폴백이 있으면 위임, 없으면 단건 팝업.
    if (onImagePreview) {
      onImagePreview(src, mimetype);
      return;
    }
  }, [gallery, onImagePreview]);

  const virtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => parentRef.current,
    // Rough initial estimate — real heights come from measureElement. Short
    // one-liner comments are ~50px; agent comments with code blocks easily
    // hit 400+. A mid-range estimate minimizes the post-measure correction.
    estimateSize: () => 120,
    // CRITICAL: track measurements by comment id rather than positional index.
    // Without this, prepending a new comment shifts every index by one and
    // the virtualizer reuses the OLD item's measured height for the NEW item,
    // leaving large blank gaps between cards.
    getItemKey: (index) => flatRows[index].comment.id,
    overscan: 5,
  });

  // @-mentions on this ticket clear when the comment carrying them is
  // actually on screen — not when the panel is opened. The virtual window is
  // the render signal so newly mounted rows get observed; note that overscan
  // mounts rows that are NOT visible, which is exactly why this is an
  // IntersectionObserver against the scroll container and not a "did it
  // render?" check.
  const virtualWindowKey = virtualizer
    .getVirtualItems()
    .map((v) => v.key)
    .join(',');
  useMentionViewportReader({
    containerRef: parentRef,
    source: { ticketId: ticketIdForMentions },
    anchorAttribute: 'data-comment-id',
    renderSignal: virtualWindowKey,
    onCleared: noteMentionsCleared,
  });

  // 하단 근접 시 older-page 로드. onScroll 과, 페이지가 뷰포트를 못 채워 스크롤이
  // 안 생기는 경우(짧은 코멘트뿐)를 대비해 목록 변화 시점에도 한 번 점검한다.
  const onLoadOlderRef = useRef(onLoadOlder);
  onLoadOlderRef.current = onLoadOlder;
  const maybeLoadOlder = useCallback(() => {
    const el = parentRef.current;
    if (!el || !hasMoreOlder || loadingOlder) return;
    const NEAR_BOTTOM = 200;
    if (el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM) {
      onLoadOlderRef.current?.();
    }
  }, [hasMoreOlder, loadingOlder]);
  useEffect(() => {
    // 레이아웃 확정 후 점검(auto-fill).
    const raf = requestAnimationFrame(maybeLoadOlder);
    return () => cancelAnimationFrame(raf);
  }, [maybeLoadOlder, flatRows.length]);

  // Internal jump-to-comment for decision reference chips. Lives on the
  // virtualizer so we don't have to plumb scroll state out to TicketPanel —
  // the reference is always inside the same CommentList instance, so a
  // self-contained scrollToIndex is enough. Falls back to no-op if the
  // referenced id isn't currently in the visible (filtered) list.
  const handleJumpToComment = useCallback((commentId: string) => {
    const index = flatRows.findIndex(r => r.comment.id === commentId);
    if (index < 0) return;
    virtualizer.scrollToIndex(index, { align: 'center', behavior: 'smooth' });
  }, [flatRows, virtualizer]);

  // Mention deep-link jump-and-highlight. Two-stage: ask the virtualizer to
  // scroll the row into the rendered window, then on next paint look the row
  // up by data-comment-id and flash a tinted background that fades out over
  // 1.5s — mirrors the chat MessageList highlight idiom (ChatPage.tsx). If
  // the target id isn't in flatRows (filtered out by chip / parent collapsed)
  // we still call back to onConsumed so the parent doesn't keep retrying.
  useEffect(() => {
    if (!scrollToCommentId) return;
    const index = flatRows.findIndex(r => r.comment.id === scrollToCommentId);
    if (index < 0) {
      onScrollToCommentConsumed?.();
      return;
    }
    virtualizer.scrollToIndex(index, { align: 'center', behavior: 'smooth' });
    // Two rAF ticks lets the virtualizer mount the row before we look it up.
    // 80ms fallback covers the case where the row is already mounted (no
    // additional measurement pass scheduled) but the smooth scroll is still
    // animating — the highlight reads as a deliberate ping either way.
    const timer = window.setTimeout(() => {
      const root = parentRef.current;
      if (!root) { onScrollToCommentConsumed?.(); return; }
      const el = root.querySelector(`[data-comment-id="${scrollToCommentId}"]`) as HTMLElement | null;
      if (el) {
        // Capture the per-type tint that React painted on first render and
        // fade back to it instead of '' — clearing would leave the row with
        // no background because React's reconciler short-circuits the
        // re-apply (same prop value → DOM untouched).
        const originalBg = el.style.background;
        el.style.transition = 'background 0s';
        el.style.background = 'rgba(99,102,241,0.20)';
        window.setTimeout(() => {
          el.style.transition = 'background 1.5s ease';
          el.style.background = originalBg;
        }, 50);
      }
      onScrollToCommentConsumed?.();
    }, 80);
    return () => window.clearTimeout(timer);
  }, [scrollToCommentId, flatRows, virtualizer, onScrollToCommentConsumed]);

  if (comments.length === 0) {
    // Same flex: 1 footprint as the populated state so the parent column
    // doesn't collapse and yank the compose input up to the top of the panel.
    // Without this, an empty Comments tab looks visually broken (input glued
    // under the filter chips instead of pinned to the bottom).
    return (
      <div style={{
        flex: 1, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center',
        color: tokens.colors.borderStrong, fontSize: '12px', textAlign: 'center',
      }}>
        {translate('No comments yet.')}</div>
    );
  }

  return (
    <div ref={parentRef} onScroll={maybeLoadOlder} style={{ flex: 1, overflowY: 'auto', minHeight: 0 }}>
      <div style={{ height: `${virtualizer.getTotalSize()}px`, position: 'relative' }}>
        {virtualizer.getVirtualItems().map(virtualItem => {
          const row = flatRows[virtualItem.index];
          const c = row.comment;
          const isIndented = row.indent === 1;
          // Indent reply rows under their parent question. left:0/right:0
          // positioning is preserved so the virtualizer's vertical math stays
          // intact; the visual offset comes from paddingLeft on the row wrapper.
          const indentPx = isIndented ? 24 : 0;
          const isAgent = c.author_type === 'agent';
          // Author badge stays driven by author_type so the user/agent/system
          // axis remains visible. Type styling is layered on top (left border,
          // type chip), which means a single comment communicates both axes:
          //   "who said it"  +  "what kind of thing they said".
          const authorBadge = c.author_type === 'system'
            ? { bg: tokens.colors.badgeSystemBg, color: tokens.colors.badgeSystemText, label: translate('System') }
            : isAgent
            ? { bg: tokens.colors.badgeAgentBg, color: tokens.colors.accentLight, label: translate('Agent') }
            : { bg: tokens.colors.badgeUserBg, color: tokens.colors.infoLight, label: translate('User') };
          const ctype = resolveCommentType(c.type as string | null | undefined);
          const tstyle = COMMENT_TYPE_STYLES[ctype];
          const isCompact = ctype === 'system';
          const status = c.status;
          const attachments = c.attachments || [];
          const failure = ticketExecutionFailure(c);
          const commentContent = (
            <div onCopy={handleMentionAwareCopy} style={{
              fontSize: isCompact ? '12px' : '13px',
              color: isCompact ? tstyle.text : tokens.colors.textDisabled,
              lineHeight: 1.5, whiteSpace: 'pre-wrap', margin: 0,
              overflowWrap: 'anywhere', wordBreak: 'break-word',
            }}>{renderMarkdown(c.content)}</div>
          );

          const isReplyTarget = replyingToCommentId === c.id;
          // Tier-1 F: row is unread if created after the user's last read
          // marker. NULL marker means "never read" → everything is unread.
          // Tier-1 H: muted types suppress the unread dot — the user
          // explicitly opted out of being signaled about this type.
          const createdMs = new Date(c.created_at).getTime();
          const isUnreadByTime = lastReadMs === null ? true : createdMs > lastReadMs;
          const isUnread = isUnreadByTime && !(mutedTypes && mutedTypes.has(ctype));
          return (
            <div
              key={`comment-${c.id}`}
              ref={virtualizer.measureElement}
              data-index={virtualItem.index}
              data-comment-id={c.id}
              style={{
                position: 'absolute', top: virtualItem.start, left: indentPx, right: 0,
                background: tstyle.bg,
                border: `1px solid ${isReplyTarget ? tstyle.border : tokens.colors.border}`,
                borderLeft: `3px solid ${tstyle.border}`,
                borderRadius: tokens.radii.lg,
                padding: isCompact ? '8px 12px' : 10,
                marginBottom: 6,
                // Subtle outer ring while a reply is being composed for this
                // question, so the user keeps the link in view as they type.
                boxShadow: isReplyTarget ? `0 0 0 2px ${tstyle.border}` : undefined,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: isCompact ? 2 : 5 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <span style={{
                    fontSize: '10px', fontWeight: 700, padding: '1px 6px', borderRadius: tokens.radii.sm,
                    background: authorBadge.bg, color: authorBadge.color, textTransform: 'uppercase',
                  }}>{authorBadge.label}</span>
                  {/* Type chip — only render for non-default types so the common
                     'note' case stays visually quiet. */}
                  {ctype !== 'note' && (
                    <span title={tstyle.label} style={{
                      fontSize: '10px', fontWeight: 700, padding: '1px 6px', borderRadius: tokens.radii.sm,
                      background: 'transparent', color: tstyle.text,
                      border: `1px solid ${tstyle.border}`, textTransform: 'uppercase', letterSpacing: 0.4,
                      display: 'inline-flex', alignItems: 'center', gap: 3,
                    }}>
                      <span aria-hidden="true">{tstyle.icon}</span>
                      <span>{tstyle.label}</span>
                    </span>
                  )}
                  {ctype === 'question' && status === 'open' && onReply && (
                    <button
                      type="button"
                      onClick={() => onReply(c.id)}
                      title={translate('Write an answer to this question')}
                      style={{
                        fontSize: '10px', fontWeight: 700, padding: '1px 6px', borderRadius: tokens.radii.sm,
                        background: 'transparent', color: tokens.colors.infoLight,
                        border: `1px solid ${tokens.colors.info}`, cursor: 'pointer', textTransform: 'uppercase', letterSpacing: 0.4,
                      }}
                    >{'\u2192'} {translate('Answer')}</button>
                  )}
                  {ctype === 'question' && status && (
                    onSetCommentStatus ? (
                      <button
                        type="button"
                        onClick={() => onSetCommentStatus(c.id, status === 'resolved' ? 'open' : 'resolved')}
                        title={status === 'resolved' ? translate('Reopen this question') : translate('Mark this question as resolved')}
                        style={{
                          fontSize: '10px', fontWeight: 700, padding: '1px 6px', borderRadius: tokens.radii.sm,
                          background: status === 'resolved' ? tokens.colors.successBg : tokens.colors.warningBg,
                          color: status === 'resolved' ? tokens.colors.successPale : tokens.colors.warningLight,
                          border: 'none', cursor: 'pointer', textTransform: 'uppercase',
                        }}
                      >{status === 'resolved' ? translate('✓ Resolved') : translate('Open')}</button>
                    ) : (
                      <span style={{
                        fontSize: '10px', fontWeight: 700, padding: '1px 6px', borderRadius: tokens.radii.sm,
                        background: status === 'resolved' ? tokens.colors.successBg : tokens.colors.warningBg,
                        color: status === 'resolved' ? tokens.colors.successPale : tokens.colors.warningLight,
                        textTransform: 'uppercase',
                      }}>{status === 'resolved' ? translate('✓ Resolved') : translate('Open')}</span>
                    )
                  )}
                  {!isCompact && (
                    <span style={{ fontSize: '12px', fontWeight: 600, color: authorBadge.color }}>{c.author}</span>
                  )}
                  {/* Role badge — surfaces which role an agent commented as.
                     Server stores metadata.author_role only when the role is
                     unambiguous (see comment-tools.ts resolveAuthorRole).
                     Legacy rows from before the multi-role fix may carry an
                     array of slugs; treat those as ambiguous and skip the
                     badge entirely rather than stamp every role on the row. */}
                  {!isCompact && isAgent && (() => {
                    const raw = (c.metadata as any)?.author_role;
                    const slug = typeof raw === 'string' && raw ? raw : null;
                    if (!slug) return null;
                    return (
                      <span
                        title={translate('as {0}', { 0: slug })}
                        style={{
                          fontSize: '10px', fontWeight: 700, padding: '1px 6px', borderRadius: tokens.radii.sm,
                          background: 'transparent', color: tokens.colors.textPrimary,
                          border: `1px solid ${tokens.colors.border}`, textTransform: 'uppercase', letterSpacing: 0.4,
                        }}
                      >{translate('as')} {slug}</span>
                    );
                  })()}
                  {/* Dedupe counter — server collapses repeated same-fingerprint
                     system rows (e.g. silent-exit retry loops) into a single
                     comment with repeat_count bumped in place. Render an "×N"
                     pill so the user can tell at a glance that the row stands
                     in for N occurrences instead of one. NULL/1 hides the pill. */}
                  {(() => {
                    const count = typeof c.repeat_count === 'number' ? c.repeat_count : null;
                    if (count === null || count <= 1) return null;
                    const lastRepeated = typeof c.last_repeated_at === 'string' ? c.last_repeated_at : null;
                    const titleParts: string[] = [translate('Repeated {0} times', { 0: count })];
                    if (lastRepeated) {
                      titleParts.push(translate('last at {0}', { 0: new Date(lastRepeated).toLocaleString(getLocaleTag()) }));
                    }
                    return (
                      <span
                        title={titleParts.join(' · ')}
                        style={{
                          fontSize: '10px', fontWeight: 700, padding: '1px 6px', borderRadius: tokens.radii.sm,
                          background: tokens.colors.warningBg, color: tokens.colors.warningLight,
                          border: 'none', textTransform: 'none', letterSpacing: 0.2,
                          fontVariantNumeric: 'tabular-nums',
                        }}
                      >{`×${count}`}</span>
                    );
                  })()}
                </div>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  {/* Tier-1 F unread cue — small accent dot beside the timestamp.
                     Conservative: shown for every unread row, but only when a
                     read marker exists at all (a brand-new ticket with NULL
                     marker would otherwise paint every row as "new", which is
                     just noise on first load). */}
                  {isUnread && lastReadMs !== null && (
                    <span title={translate('Unread')} style={{
                      width: 6, height: 6, borderRadius: '50%',
                      background: tokens.colors.accentMid,
                      display: 'inline-block',
                    }} />
                  )}
                  <span style={{ fontSize: '10px', color: tokens.colors.textMuted }}>
                    {new Date(c.created_at).toLocaleString(getLocaleTag())}
                  </span>
                  {/* When the row is a dedupe survivor, show the last-occurrence
                     time inline so the user doesn't have to hover the ×N pill
                     to know when it last fired. created_at stays pinned to the
                     first occurrence so the row keeps its timeline anchor. */}
                  {(() => {
                    const count = typeof c.repeat_count === 'number' ? c.repeat_count : null;
                    const lastRepeated = typeof c.last_repeated_at === 'string' ? c.last_repeated_at : null;
                    if (!count || count <= 1 || !lastRepeated) return null;
                    return (
                      <span
                        title={translate('Last repeat: {0}', { 0: new Date(lastRepeated).toLocaleString(getLocaleTag()) })}
                        style={{ fontSize: '10px', color: tokens.colors.textMuted, opacity: 0.85 }}
                      >{translate('· last')} {new Date(lastRepeated).toLocaleTimeString(getLocaleTag())}</span>
                    );
                  })()}
                </span>
              </div>
              {/* Comment content — renderMarkdown keeps XSS-safe JSX construction (T-05-02-01)
                 and pills @-mentions (both structured @[type:id|name] tokens and legacy @name). */}
              {failure ? (
                <div style={{ fontSize: '13px', lineHeight: 1.5, overflowWrap: 'anywhere' }}>
                  <strong style={{ color: tokens.colors.warningLight }}>⚠ {failure.title}</strong>
                  <p style={{ margin: '6px 0', color: tokens.colors.textStrong }}>{failure.guidance}</p>
                  <details>
                    <summary style={{ cursor: 'pointer', color: tokens.colors.textMuted }}>{translate('실행 로그 보기')}</summary>
                    {commentContent}
                  </details>
                </div>
              ) : commentContent}
              {attachments.length > 0 && (
                <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
                  {attachments.map((att) => {
                    // Legacy Resource rows can carry an empty or generic
                    // (application/octet-stream) file_mimetype, which would drop
                    // them to a download link. Re-derive from the filename so
                    // these render inline like the chat path already does.
                    const mt = effectiveMime(att.file_mimetype, att.file_name);
                    const isImage = mt.startsWith('image/');
                    const isVideo = mt.startsWith('video/');
                    // Stream from the binary endpoint instead of inlining base64
                    // — large videos seek via HTTP Range and the comment JSON
                    // no longer carries the bytes (ticket ff3e7337).
                    const src = rawResourceUrl(att.id);
                    if (isImage) {
                      return (
                        <img
                          key={att.id}
                          src={src}
                          alt={att.file_name}
                          onClick={() => openPreview(src, mt)}
                          title={translate('{0} — 클릭하면 크게 보기', { 0: att.file_name })}
                          style={{
                            width: 70, height: 70, objectFit: 'cover', borderRadius: tokens.radii.sm,
                            cursor: 'pointer',
                            border: `1px solid ${tokens.colors.border}`,
                          }}
                        />
                      );
                    }
                    if (isVideo) {
                      // 썸네일 클릭은 다운로드가 아니라 팝업 갤러리(큰 재생 + prev/next).
                      return (
                        <div
                          key={att.id}
                          onClick={() => openPreview(src, mt)}
                          title={translate('{0} — 클릭하면 크게 보기', { 0: att.file_name })}
                          style={{
                            width: 120, height: 70, borderRadius: tokens.radii.sm,
                            cursor: 'pointer',
                            border: `1px solid ${tokens.colors.border}`,
                            overflow: 'hidden', position: 'relative',
                            background: '#000',
                          }}
                        >
                          <video
                            src={src}
                            muted
                            playsInline
                            preload="metadata"
                            style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                          />
                          <span
                            aria-hidden="true"
                            style={{
                              position: 'absolute', inset: 0, display: 'flex',
                              alignItems: 'center', justifyContent: 'center',
                              color: 'rgba(255,255,255,0.85)', fontSize: '24px',
                              textShadow: '0 0 4px rgba(0,0,0,0.7)', pointerEvents: 'none',
                            }}
                          >▶</span>
                        </div>
                      );
                    }
                    return (
                      <a
                        key={att.id}
                        href={rawResourceUrl(att.id, { download: true })}
                        download={att.file_name}
                        title={att.file_name}
                        style={{
                          display: 'inline-flex', alignItems: 'center', gap: 6,
                          maxWidth: 240, padding: '6px 10px',
                          borderRadius: tokens.radii.sm,
                          background: tokens.colors.surfaceCard,
                          border: `1px solid ${tokens.colors.border}`,
                          color: tokens.colors.textSecondary,
                          fontSize: '12px', textDecoration: 'none',
                        }}
                      >
                        <span aria-hidden="true">📎</span>
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{att.file_name}</span>
                      </a>
                    );
                  })}
                </div>
              )}
              {/* Tier-1 A: decision references footer.
                 record_decision MCP tool stashes referenced comment ids in
                 metadata.references; render them as click-through chips so
                 the curated decision links back to the discussion it draws
                 from. Falls back to a non-clickable "ref:abcd1234" pill when
                 the parent doesn't pass onJumpToComment. */}
              {ctype === 'decision' && Array.isArray((c.metadata as any)?.references) && (c.metadata as any).references.length > 0 && (
                <div style={{
                  marginTop: 8, paddingTop: 6, borderTop: `1px dashed ${tokens.colors.border}`,
                  display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap',
                }}>
                  <span style={{ fontSize: '10px', fontWeight: 700, color: tokens.colors.textMuted, textTransform: 'uppercase', letterSpacing: 0.4 }}>
                    {translate('References:')}</span>
                  {((c.metadata as any).references as unknown[]).map((rawId, idx) => {
                    if (typeof rawId !== 'string') return null;
                    const refId = rawId;
                    // Show a short suffix so chips stay readable. Full id is
                    // accessible via title/hover for debugging.
                    const label = `ref:${refId.slice(-6)}`;
                    // Disable click when the referenced comment isn't in the
                    // current visible list (filtered out, deleted, or never
                    // existed). Visual cue: muted opacity + default cursor.
                    const inList = flatRows.some(r => r.comment.id === refId);
                    return (
                      <button
                        key={`ref-${refId}-${idx}`}
                        type="button"
                        title={inList ? translate('Jump to {0}', { 0: refId }) : translate('{0} (not in current view)', { 0: refId })}
                        disabled={!inList}
                        onClick={inList ? () => handleJumpToComment(refId) : undefined}
                        style={{
                          fontSize: '10px', fontWeight: 600, padding: '1px 6px', borderRadius: tokens.radii.sm,
                          background: 'transparent', color: tokens.colors.textDisabled,
                          border: `1px solid ${tokens.colors.border}`,
                          cursor: inList ? 'pointer' : 'default',
                          opacity: inList ? 1 : 0.5,
                          fontFamily: 'monospace',
                        }}
                      >{label}</button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {/* older-page 로딩 표시. 가상 목록(절대배치) 아래에 일반 흐름으로 붙어
         스크롤 컨테이너 높이를 늘리므로 위치 점프 없이 추가된다. */}
      {loadingOlder && (
        <div style={{
          textAlign: 'center', padding: '8px 0', fontSize: '11px',
          color: tokens.colors.textMuted,
        }}>
          {translate('Loading older comments…')}</div>
      )}
      {lightboxIndex >= 0 && gallery[lightboxIndex] && (
        <MediaLightbox
          items={gallery}
          index={lightboxIndex}
          onIndexChange={(next) => {
            const item = gallery[next];
            if (item) setLightboxId(item.key);
          }}
          onClose={() => setLightboxId(null)}
        />
      )}
    </div>
  );
}

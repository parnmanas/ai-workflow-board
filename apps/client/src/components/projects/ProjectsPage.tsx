import { useRuntimeHosts } from '../../runtime/useRuntimeHosts';
import { t as translate, getLocale } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { useAuth } from '../../contexts/AuthContext';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePageQuery } from '../../hooks/usePageQuery';
import { api } from '../../api';
import type { Credential, Project } from '../../types';
import { useToast } from '../../contexts/ToastContext';
import { tokens } from '../../tokens';
import PageHeader from '../PageHeader';
import { Button, ConfirmDialog, Input } from '../common';
import { TagChips, useTagFilter } from '../common/Tags';
import { notifyProjectsChanged, useProjects } from '../../projects/useProjects';
import {
  describeProjectUsage,
  mergeSavedProject,
  projectInUseCounts,
  type ProjectUsageCount,
} from '../../projects/projectForm.logic';
import { optionsLabel } from '../../auto-runs/autoRuns.logic';
import ProjectDetailPanel from './ProjectDetailPanel';

/**
 * Projects — one git repository + the knowledge every feature needs to work on
 * it (docs/tickets.md → Project). Replaces repository Resources (same ids).
 * Master/detail like ResourceManager: list on the left, the selected project
 * (settings · host folders · branches/history/files) on the right. Route
 * `/projects` (`?project=<id>` preselects one).
 */

// 이 폭 미만이면 리스트만 보여주고 detail 은 풀폭 오버레이로 띄운다(ResourceManager 와 같은 기준).
const NARROW_BREAKPOINT = 720;
const NEW = '__new__';

export default function ProjectsPage() {
  useLocale();
  const { currentAccountId } = useAuth();
  const accountId = currentAccountId || '';
  const [searchParams, updateQuery] = usePageQuery();
  const { showToast } = useToast();
  const { projects: listed, loading, error, reload } = useProjects(accountId);

  // 마지막 쓰기 결과 — 공유 목록 재조회가 따라오기 전까지 화면에 먼저 반영한다.
  const [lastSaved, setLastSaved] = useState<Project | null>(null);
  const projects = useMemo(() => mergeSavedProject(listed, lastSaved), [listed, lastSaved, getLocale()]);
  useEffect(() => {
    if (!lastSaved) return;
    const row = listed.find((p) => p.id === lastSaved.id);
    if (row && (row.updated_at || '') >= (lastSaved.updated_at || '')) setLastSaved(null);
  }, [listed, lastSaved]);

  const selectedId = searchParams.get('project');
  const setSelectedId = useCallback((id: string | null) => updateQuery({ project: id, tab: null }), [updateQuery]);
  const [query, setQuery] = useState('');
  const selectedProject = selectedId && selectedId !== NEW ? projects.find((p) => p.id === selectedId) || null : null;
  const detailAccountId = selectedProject?.account_id || accountId;
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const { hosts, loading: hostsLoading } = useRuntimeHosts();

  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null);
  const [inUse, setInUse] = useState<{ project: Project; counts: ProjectUsageCount[] } | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [isNarrow, setIsNarrow] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      setIsNarrow(w > 0 && w < NARROW_BREAKPOINT);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!detailAccountId) return;
    let cancelled = false;
    api.listCredentials(detailAccountId)
      .then((rows) => { if (!cancelled) setCredentials(rows || []); })
      .catch(() => { if (!cancelled) setCredentials([]); });
    return () => { cancelled = true; };
  }, [detailAccountId]);


  // 좁은 폭 오버레이는 Esc 로 닫는다.
  useEffect(() => {
    if (!isNarrow || !selectedId) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setSelectedId(null); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [isNarrow, selectedId, setSelectedId]);

  const handleSaved = useCallback((saved: Project, created: boolean) => {
    setLastSaved(saved);
    if (created) setSelectedId(saved.id);
    notifyProjectsChanged();
  }, [setSelectedId]);

  const runDelete = async (project: Project, force: boolean) => {
    setDeleting(true);
    try {
      await api.deleteProject(project.id, force ? { force: true } : undefined);
      showToast(translate('{0} 프로젝트를 삭제했습니다.', { 0: project.name }), 'success');
      setDeleteTarget(null);
      setInUse(null);
      if (selectedId === project.id) setSelectedId(null);
      if (lastSaved?.id === project.id) setLastSaved(null);
      notifyProjectsChanged();
    } catch (err) {
      const counts = force ? null : projectInUseCounts(err);
      setDeleteTarget(null);
      if (counts) {
        setInUse({ project, counts });
      } else {
        setInUse(null);
        showToast((err as Error)?.message || translate('프로젝트를 삭제하지 못했습니다.'), 'error');
      }
    } finally {
      setDeleting(false);
    }
  };

  const { tag, shown, filter: tagFilter } = useTagFilter(projects, !loading && !error);
  const q = query.trim().toLocaleLowerCase();
  const visible = q
    ? shown.filter((p) => [p.name, p.repo_url || '', ...(p.tags || []).map((name) => `#${name}`)].some((text) => text.toLocaleLowerCase().includes(q)))
    : shown;
  const showDetail = selectedId === NEW || !!selectedProject;
  const detailLabel = selectedProject?.name || (selectedId === NEW ? translate('새 프로젝트') : translate('프로젝트를 선택하세요'));

  const detail = showDetail ? (
    <ProjectDetailPanel
      key={selectedId === NEW ? NEW : selectedProject!.id}
      project={selectedId === NEW ? null : selectedProject}
      accountId={detailAccountId}
      credentials={credentials}
      hosts={hosts}
      hostsLoading={hostsLoading}
      newTags={tag ? [tag] : undefined}
      onSaved={handleSaved}
      onDelete={setDeleteTarget}
      onCancelNew={() => setSelectedId(null)}
      onClose={isNarrow ? () => setSelectedId(null) : undefined}
      showToast={showToast}
    />
  ) : (
    <div style={{ minHeight: 240, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', textAlign: 'center', color: tokens.colors.textMuted, padding: 24 }}>
      <div style={{ fontSize: 15, fontWeight: 700, color: tokens.colors.textSecondary, marginBottom: 6 }}>{translate('프로젝트를 선택하세요')}</div>
      <div style={{ fontSize: 12 }}>{translate('왼쪽 목록에서 프로젝트를 고르거나 새 프로젝트를 만드세요.')}</div>
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <PageHeader
        title={translate('Projects')}
        description={translate('Git 저장소와 그 저장소를 작업하는 데 필요한 지식 — 티켓·QA·보안·Action·미션이 같은 프로젝트를 가리킵니다.')}
        actions={<Button variant="primary" size="md" onClick={() => setSelectedId(NEW)}>{translate('+ 새 프로젝트')}</Button>}
      />
      <div ref={containerRef} style={{ flex: 1, minHeight: 0, padding: 24, overflow: 'hidden' }}>
        {loading && projects.length === 0 ? (
          <div style={{ fontSize: 13, color: tokens.colors.textSecondary, padding: 24 }}>{translate('불러오는 중…')}</div>
        ) : error && projects.length === 0 ? (
          <div style={{ fontSize: 13, color: tokens.colors.danger, padding: 24, maxHeight: '100%', overflow: 'auto' }}>
            {error}{' '}
            <Button variant="secondary" size="sm" onClick={() => void reload()}>{translate('다시 시도')}</Button>
          </div>
        ) : (
          <div style={{ display: 'flex', gap: tokens.spacing.md, height: '100%' }}>
            <div style={{ width: isNarrow ? '100%' : 320, flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <Input
                type="search"
                aria-label={translate('프로젝트 검색')}
                placeholder={translate('{0}개 프로젝트 — 이름·URL·태그 검색', { 0: projects.length })}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {tagFilter}
              <div
                data-testid="project-list"
                role="region"
                aria-label={translate('Projects')}
                tabIndex={0}
                style={{
                  minHeight: 0, overflowY: 'auto', overscrollBehaviorY: 'contain', overflowWrap: 'anywhere',
                  border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.md, background: tokens.colors.surface,
                }}
              >
                {visible.length === 0 ? (
                  <div style={{ fontSize: 12, color: tokens.colors.textMuted, padding: 16, lineHeight: 1.5 }}>
                    {projects.length === 0
                      ? translate('아직 프로젝트가 없습니다. "+ 새 프로젝트" 로 저장소를 등록하세요.')
                      : translate('"{0}" 와 일치하는 프로젝트가 없습니다.', { 0: query })}
                  </div>
                ) : visible.map((p) => (
                  <ProjectRow key={p.id} project={p} selected={p.id === selectedId} onSelect={() => setSelectedId(p.id)} />
                ))}
              </div>
            </div>
            {!isNarrow && (
              <div
                key={selectedId}
                data-testid="project-detail-scroll"
                role="region"
                aria-label={detailLabel}
                tabIndex={0}
                style={{
                  alignSelf: 'flex-start', maxHeight: '100%', overflow: 'auto', overscrollBehaviorY: 'contain',
                  flex: 1, minWidth: 0, border: `1px solid ${tokens.colors.border}`, borderRadius: tokens.radii.md,
                  background: tokens.colors.surfaceCard, padding: 20,
                }}
              >
                {detail}
              </div>
            )}
          </div>
        )}
      </div>

      {isNarrow && showDetail && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={detailLabel}
          style={{ position: 'fixed', inset: 0, background: tokens.colors.surface, zIndex: 9000, overflow: 'auto', overscrollBehaviorY: 'contain', padding: 20 }}
        >
          {detail}
        </div>
      )}

      <ConfirmDialog
        isOpen={!!deleteTarget}
        title={translate('프로젝트를 삭제할까요?')}
        confirmLabel={deleting ? translate('삭제 중…') : translate('삭제')}
        cancelLabel={translate('취소')}
        danger
        message={deleteTarget ? translate('{0} 프로젝트와 Host 폴더 지정이 삭제됩니다. 저장소 자체와 Host 의 체크아웃은 지워지지 않습니다.', { 0: deleteTarget.name }) : undefined}
        onConfirm={() => { if (deleteTarget && !deleting) void runDelete(deleteTarget, false); }}
        onCancel={() => setDeleteTarget(null)}
      />

      <ConfirmDialog
        isOpen={!!inUse}
        title={translate('아직 이 프로젝트를 쓰는 항목이 있습니다')}
        confirmLabel={deleting ? translate('삭제 중…') : translate('강제 삭제')}
        cancelLabel={translate('취소')}
        danger
        message={inUse ? (
          <div data-testid="project-in-use">
            <div style={{ marginBottom: 8 }}>{inUse.project.name} {translate('를 참조하는 항목:')} {describeProjectUsage(inUse.counts)}</div>
            {inUse.counts.length > 0 && (
              <ul style={{ margin: '0 0 8px 18px', padding: 0 }}>
                {inUse.counts.map((c) => <li key={c.key}>{c.label}: {c.count}</li>)}
              </ul>
            )}
            <div>{translate('강제 삭제하면 이 참조들은 프로젝트를 잃습니다(티켓·실행은 남고 저장소 지정만 빠집니다).')}</div>
          </div>
        ) : undefined}
        onConfirm={() => { if (inUse && !deleting) void runDelete(inUse.project, true); }}
        onCancel={() => setInUse(null)}
      />
    </div>
  );
}

function ProjectRow({ project, selected, onSelect }: { project: Project; selected: boolean; onSelect(): void }) {
  useLocale();
  const folderCount = (project.host_folders || []).filter((f) => (f.path || '').trim()).length;
  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      data-testid={`project-row-${project.id}`}
      onClick={onSelect}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(); } }}
      style={{
        padding: '10px 12px',
        cursor: 'pointer',
        borderLeft: `3px solid ${selected ? tokens.colors.accent : 'transparent'}`,
        background: selected ? tokens.colors.surfaceCard : 'transparent',
        borderBottom: `1px solid ${tokens.colors.border}`,
        outline: 'none',
      }}
    >
      <div style={{ fontSize: 13, fontWeight: 600, color: tokens.colors.textStrong, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {project.name}
      </div>
      <div style={{ fontSize: 11, color: tokens.colors.textMuted, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {project.repo_url || translate('(URL 없음)')}
      </div>
      <div style={{ fontSize: 11, color: tokens.colors.textMuted, marginTop: 2 }}>
        {project.default_branch ? `${project.default_branch} · ` : ''}{translate('Host 폴더')} {folderCount}{optionsLabel(project) && ` · ↻ ${optionsLabel(project)}`}
      </div>
      <TagChips tags={project.tags} style={{ marginTop: 6, color: tokens.colors.textSecondary }} />
    </div>
  );
}

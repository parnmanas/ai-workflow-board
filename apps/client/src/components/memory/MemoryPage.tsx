import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../contexts/AuthContext';
import { ProjectMemoryPanel, SharedMemoryPanel } from '../knowledge/KnowledgeMemoryPanels';
import { api } from '../../api';
import { tokens } from '../../tokens';
import type { AwbMemoryOverview, MemoryHostInfo, Project } from '../../types';
import { Card, EmptyState, ErrorState } from '../common';
import PageHeader from '../PageHeader';
import { CopyingNotice, HostMemoryPanel, IndexLimitNotice, MemoryEntriesCard, MemoryReviewPanel, type MemoryContext } from './AwbMemoryPanels';
import MemoryHostView from './MemoryHostView';
import { normalizeOverview, projectLeftOut } from './awbMemory.logic';

type MemoryTab = 'shared' | 'projects' | 'hosts' | 'review';

/**
 * Memory — Agent 가 아는 것. 범위로 정리한다(docs/memory.md):
 *   /memory?tab=shared     공용 — 모든 호스트 · 모든 프로젝트. 메모리 항목 + 모든 프롬프트에 실리는 지침
 *   /memory?tab=projects   프로젝트 — 그 프로젝트의 메모리 항목 + 프로젝트 지침
 *   /memory?tab=hosts      호스트 — 동기화 상태, 메모리를 받는 폴더, 그 호스트에만 맞는 항목
 *   /memory?tab=review     사람이 정할 것 — 양쪽에서 바뀐 항목, 비밀값 때문에 옮기지 않은 파일, 에이전트의 제안 —
 *                          그리고 묻지 않고 한 일의 기록(여기서 되돌린다)
 *   /memory/:managerId     그 장비의 CLI 메모리 파일을 직접 본다(docs/cli-memory.md)
 */
export default function MemoryPage() {
  useLocale();
  const { managerId = '' } = useParams();
  const navigate = useNavigate();
  const { hasPermission, currentAccountId, availableAccounts, user } = useAuth();
  const accountId = currentAccountId || availableAccounts[0]?.id || '';
  const canHostFiles = hasPermission('cli_memory.use');
  const canEdit = !!user && availableAccounts.find((a) => a.id === accountId)?.owner_user_id === user.id;
  const [searchParams, setSearchParams] = useSearchParams();
  const requested = searchParams.get('tab') as MemoryTab | null;
  const tab: MemoryTab = requested === 'projects' || requested === 'hosts' || requested === 'review' ? requested : 'shared';
  const setTab = useCallback((next: MemoryTab) => {
    const params = new URLSearchParams(searchParams);
    params.set('tab', next);
    setSearchParams(params, { replace: true });
  }, [searchParams, setSearchParams]);

  const [overview, setOverview] = useState<AwbMemoryOverview | null>(null);
  const [overviewError, setOverviewError] = useState<{ message: string; denied: boolean } | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [fileHosts, setFileHosts] = useState<MemoryHostInfo[]>([]);

  const reload = useCallback(async () => {
    if (!accountId) return;
    try {
      setOverview(normalizeOverview(await api.getAwbMemory(accountId)));
      setOverviewError(null);
    } catch (err: any) {
      setOverviewError({ message: err?.message || translate('Failed to load memory'), denied: err?.status === 403 });
    }
  }, [accountId]);

  useEffect(() => {
    void reload();
    if (accountId) api.listProjects(accountId).then((rows) => setProjects(Array.isArray(rows) ? rows : [])).catch(() => setProjects([]));
  }, [reload, accountId]);
  useEffect(() => { if (canHostFiles) api.listMemoryHosts().then(setFileHosts).catch(() => setFileHosts([])); }, [canHostFiles]);
  // 동기화는 뒤에서 돈다 — 호스트 · 검토 탭을 보고 있는 동안은 가끔 다시 읽는다.
  useEffect(() => {
    if (managerId || (tab !== 'hosts' && tab !== 'review')) return;
    const timer = setInterval(() => { void reload(); }, 20_000);
    return () => clearInterval(timer);
  }, [managerId, tab, reload]);

  const ctx: MemoryContext | null = useMemo(() => (overview ? {
    accountId,
    overview,
    projects,
    canEdit,
    reload,
    names: {
      projects: new Map(projects.map((p) => [p.id, p.name])),
      hosts: new Map(overview.hosts.map((h) => [h.host_id, h.name])),
    },
  } : null), [accountId, overview, projects, canEdit, reload]);

  const projectCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const e of overview?.entries || []) {
      if (e.project_id && (e.scope === 'project' || e.scope === 'local')) counts.set(e.project_id, (counts.get(e.project_id) ?? 0) + 1);
    }
    return counts;
  }, [overview]);

  if (managerId) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
        <MemoryHostView key={managerId} managerId={managerId} hosts={fileHosts} />
      </div>
    );
  }

  const reviewCount = overview ? overview.review.issues + overview.review.proposals : 0;
  const unavailable = !ctx && overviewError && (
    overviewError.denied
      ? <Card><span style={{ color: tokens.colors.textMuted, fontSize: 13 }}>{translate('Memory entries need the Manage Agents permission on this account.')}</span></Card>
      : <ErrorState message={overviewError.message} onRetry={() => void reload()} />
  );
  const loading = !ctx && !overviewError && <div style={{ color: tokens.colors.textMuted, fontSize: 13 }}>{translate('Loading…')}</div>;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <PageHeader
        title={translate('Memory')}
        description={translate('What agents know. AWB keeps it and copies it into each host\'s CLI memory, and takes in what the CLIs write there.')}
      />
      <div role="tablist" aria-label={translate('Memory')} style={{ display: 'flex', gap: 4, padding: '8px 20px', borderBottom: `1px solid ${tokens.colors.border}`, overflowX: 'auto' }}>
        {([
          ['shared', translate('Shared'), 0],
          ['projects', translate('Projects'), 0],
          ['hosts', translate('Hosts'), 0],
          ['review', translate('Review'), reviewCount],
        ] as Array<[MemoryTab, string, number]>).map(([key, label, count]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            onClick={() => setTab(key)}
            style={{
              flex: '0 0 auto', padding: '5px 14px', borderRadius: tokens.radii.md, cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5, fontWeight: 600,
              border: `1px solid ${tab === key ? tokens.colors.accent : tokens.colors.border}`,
              background: tab === key ? tokens.colors.badgeAgentBg : 'transparent',
              color: tab === key ? tokens.colors.accentSubtle : tokens.colors.textSecondary,
            }}
          >
            {label}
            {count > 0 && <span style={{ marginLeft: 6, padding: '0 6px', borderRadius: 999, background: tokens.colors.warning, color: tokens.colors.surface, fontSize: 11 }}>{count}</span>}
          </button>
        ))}
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 20 }}>
        <div style={{ display: 'grid', gap: 14, maxWidth: 1180, margin: '0 auto' }}>
          {ctx && tab !== 'hosts' && <CopyingNotice ctx={ctx} onOpenHosts={() => setTab('hosts')} />}
          {ctx && tab !== 'hosts' && <IndexLimitNotice ctx={ctx} onOpenHosts={() => setTab('hosts')} />}
          {tab === 'shared' ? (
            <SharedMemoryPanel entries={ctx ? (
              <MemoryEntriesCard
                ctx={ctx}
                view={{ kind: 'shared' }}
                title={translate('Shared memory')}
                hint={translate('Working styles and preferences that hold in any project, on any host. Each entry is a file in the CLI memory of every host; sessions load the one-line index and read an entry when it matters.')}
                empty={translate('No shared memory yet. Add an entry, or let a CLI write one with scope: shared.')}
              />
            ) : unavailable || loading}
            />
          ) : tab === 'projects' ? (
            <ProjectMemoryPanel
              counts={ctx ? projectCounts : undefined}
              leftOut={ctx ? (id) => projectLeftOut(ctx.overview.copying, id) : undefined}
              entries={(project) => (ctx ? (
                <MemoryEntriesCard
                  ctx={ctx}
                  view={{ kind: 'project', projectId: project.id }}
                  title={translate('Memory for {0}', { 0: project.name })}
                  hint={translate('What work on this project has learned. Copied into the project\'s folder on every host; what a CLI writes there lands here unless it says otherwise.')}
                  empty={translate('No memory for this project yet.')}
                />
              ) : unavailable || loading)}
            />
          ) : !ctx ? (
            unavailable || loading
          ) : tab === 'hosts' ? (
            ctx.overview.hosts.length === 0
              ? <EmptyState title={translate('No Runtime Host is paired')} description={translate('Memory is copied to machines running awb-agent-manager. Pair one from Runtime Hosts.')} />
              : <HostMemoryPanel ctx={ctx} canBrowseFiles={canHostFiles} />
          ) : (
            <MemoryReviewPanel ctx={ctx} />
          )}
        </div>
      </div>
    </div>
  );
}

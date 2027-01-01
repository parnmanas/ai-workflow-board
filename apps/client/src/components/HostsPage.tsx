import { t as translate } from '../i18n/core';
import { useLocale } from '../i18n/react';
import React from 'react';
import { useSearchParams } from 'react-router-dom';
import AgentTemplatesPanel from './runtime/AgentTemplatesPanel';
import { useAuth } from '../contexts/AuthContext';
import { tokens } from '../tokens';
import PageHeader from './PageHeader';
import PageTabs from './PageTabs';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { PermissionNotice } from './common';
import SessionCleanupPanel from './sessions/SessionCleanupPanel';
import AgentManagerPage from './admin/AgentManagerPage';

export default function HostsPage() {
  useLocale();
  const { hasPermission, currentAccountId } = useAuth();
  const canManage = hasPermission('admin.access');
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = searchParams.get('tab') === 'cleanup' ? 'cleanup' : searchParams.get('tab') === 'templates' ? 'templates' : 'hosts';
  const isMobile = useMediaQuery('(max-width: 767px)');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <PageHeader
        title={translate('HOSTS')}
        description={translate('Agent 템플릿 등록과 Runtime Host 연결, 매니저 버전, CLI와 ACP 어댑터를 관리합니다.')}
      />
      {canManage && <PageTabs activeId={activeTab} tabs={[
        { id: 'hosts', label: translate('Runtime Hosts'), to: '?tab=hosts' },
        { id: 'cleanup', label: translate('Session cleanup'), to: '?tab=cleanup' },
        { id: 'templates', label: translate('Agent 템플릿'), to: '?tab=templates' },
      ]} />}
      <div role={canManage ? 'tabpanel' : undefined} aria-label={canManage ? (activeTab === 'cleanup' ? translate('Session cleanup') : activeTab === 'hosts' ? translate('Runtime Hosts') : translate('Agent 템플릿')) : undefined}
        style={{ flex: 1, minHeight: 0, overflow: activeTab === 'hosts' && canManage ? 'hidden' : 'auto', padding: isMobile ? 12 : 24, background: tokens.colors.surface }}>
        {canManage ? (
          activeTab === 'cleanup' ? <SessionCleanupPanel key={currentAccountId} /> : activeTab === 'templates' ? (
            // 주소에서 지워, 새로 고치거나 돌아와도 창이 다시 열리지 않는다.
            <AgentTemplatesPanel openId={searchParams.get('template')} onOpened={() => setSearchParams({ tab: 'templates' }, { replace: true })} />
          ) : <AgentManagerPage />
        ) : (
          <PermissionNotice title={translate('관리자 권한이 필요합니다')} message={translate('Runtime Host 관리에는 관리자 권한이 필요합니다.')} />
        )}
      </div>
    </div>
  );
}

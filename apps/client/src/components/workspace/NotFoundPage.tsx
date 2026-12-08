import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { useWorkspace } from '../../modes/WorkspaceContext';

/** Unknown address: say so and offer the current workspace's home (no silent redirect). */
export default function NotFoundPage() {
  useLocale();
  const { workspace } = useWorkspace();
  const { pathname } = useLocation();
  return (
    <div className="ui-page" data-testid="not-found">
      <div className="ui-state" role="note" style={{ paddingTop: 64 }}>
        <strong>{translate('This page does not exist')}</strong>
        <span className="ui-mono">{pathname}</span>
        <span>{translate('The link may be old or mistyped.')}</span>
        <Link className="ui-btn ui-btn-primary" to={workspace.home}>{translate('Go to {0} home', { 0: workspace.title() })}</Link>
      </div>
    </div>
  );
}

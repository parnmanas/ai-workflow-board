import React from 'react';
import { WorkspacePage } from '../components/workspace/WorkspacePage';
import './reports.css';

/** Inherit the shell's dynamic viewport height. A pull at the top of a pane shouldn't reload the reader. */
export function ReportsPage(props: Omit<React.ComponentProps<typeof WorkspacePage>, 'workspace'>) {
  return (
    <div className="rp-workspace" data-pull-refresh="ignore">
      <WorkspacePage workspace="assistant" {...props} />
    </div>
  );
}

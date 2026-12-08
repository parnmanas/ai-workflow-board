import React from 'react';
import { tokens, alpha } from '../../tokens';

// 프로젝트 History / Files 탭(projects/ProjectRepoTabs)이 공유하는 소품. 두 탭 모두 같은 monospace 와 에러 박스
// 스타일을 쓰므로 한 곳에 모았다.

export const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

export function ErrorBox({ message }: { message: string }) {
  return (
    <div
      data-testid="repo-error"
      style={{
        fontSize: 12,
        color: tokens.colors.danger,
        background: `${alpha(tokens.colors.danger, 0x14)}`,
        border: `1px solid ${alpha(tokens.colors.danger, 0x40)}`,
        borderRadius: tokens.radii.md,
        padding: '10px 12px',
        lineHeight: 1.5,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        marginTop: 8,
      }}
    >
      {message}
    </div>
  );
}

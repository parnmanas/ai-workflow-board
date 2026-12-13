import { t as translate } from '../../i18n/core';
import React from 'react';
import { effortPickerValue, hostEffortChoices, type EffortNote } from '../../cli/hostEfforts';
import type { HostModelsView } from '../../cli/hostModels';
import { Select } from '../common';
import { tokens } from '../../tokens';

/** One short line: why there is nothing to choose besides "CLI default". */
export function effortNoteText(note: EffortNote): string {
  switch (note) {
    case 'loading': return translate('Effort 선택지를 불러오는 중…');
    case 'launch_unsupported': return translate('이 CLI 실행은 Effort를 받지 않습니다.');
    case 'cli_none': return translate('이 CLI는 Effort 선택지가 없습니다.');
    case 'model_none': return translate('이 모델은 Effort를 지원하지 않습니다.');
    case 'choose_model': return translate('모델을 고르면 그 모델의 Effort가 나옵니다.');
    case 'model_unknown': return translate('이 모델은 호스트 목록에 없어 Effort를 알 수 없습니다.');
    case 'manager_old': return translate('이 호스트의 Agent Manager가 이 모델의 Effort를 알려 주지 않습니다. 매니저를 업데이트하세요.');
    case 'no_session_yet': return translate('이 CLI로 세션을 한 번 열면 Effort를 고를 수 있습니다.');
  }
}

/**
 * The one effort picker of every agent settings form. "CLI default" first, then the chosen model's levels from
 * the Host (cli/hostEfforts.ts). A stored value the list lacks stays visible and selectable; when there is nothing
 * to choose, one short line says why.
 */
export default function EffortSelect({ id, view, cli, model, value, onChange, disabled = false, session = false, launch = true, loading = false }: {
  id: string;
  view: HostModelsView | null;
  cli: string;
  model: string | null;
  value: string | null;
  onChange(effort: string | null): void;
  disabled?: boolean;
  /** Stored as a session setting (needs the adapter's config id). */
  session?: boolean;
  /** This run can set an effort for this CLI. */
  launch?: boolean;
  loading?: boolean;
}) {
  const choices = hostEffortChoices(view, cli, model, { launch, session, loading });
  const current = effortPickerValue(value, choices);
  const unlisted = !!current && !choices.options.some((o) => o.value === current);
  const noteId = `${id}-note`;
  return (
    <div>
      <Select id={id} aria-label={translate('Effort')} label={translate('Effort')} value={current}
        aria-describedby={choices.note ? noteId : undefined}
        disabled={disabled || !cli} options={[
          { value: '', label: translate('CLI 기본값') },
          ...choices.options,
          ...(unlisted ? [{ value: current, label: translate('{0} (이 모델 목록에 없음)', { 0: current }) }] : []),
        ]} onChange={(e: React.ChangeEvent<HTMLSelectElement>) => onChange(e.target.value || null)} />
      {choices.note && (
        <div id={noteId} role="status" data-effort-note={choices.note}
          style={{ fontSize: 11.5, color: tokens.colors.textMuted, marginTop: 4 }}>
          {effortNoteText(choices.note)}
        </div>
      )}
    </div>
  );
}

import type { HostModelsView } from './hostModels';

// Runtime Host 별 Effort 선택지 — Effort 가 보이는 모든 화면(새 세션, 세션 기본값, Agent 템플릿, 보고서 작성자,
// 자동화, 팀 슬롯, QA·보안 실행 …)이 이 함수 하나로 고른다. 데이터는 모델 목록과 같은 호스트 스냅샷의
// `efforts`(server host-effort-options.ts)다: 매니저가 새 세션과 같은 경로로 어댑터에 물은 모델별 단계.
// 여기에 단계 이름을 적어 두지 않는다 — 모르면 모른다고 말한다.

/** Server `HostEffortCatalog` (apps/server/src/modules/agent-manager/host-effort-options.ts). */
export interface HostEffortCatalog {
  /** ACP config id of the effort setting (`effort`, `reasoning_effort` …) — the key a session default uses. */
  config_id: string | null;
  /** Model id → levels a session on that model accepts, lowest first. `[]` = the model takes no effort. */
  models: Record<string, string[]>;
  /** The model a new session runs when none is chosen ("CLI default"). */
  default_model: string | null;
  /** Level → the adapter's display name. */
  labels: Record<string, string>;
  /** The adapter's own "no pin" level (`default`) — shown as "CLI default". */
  default_value: string | null;
  /** current_model: an older Agent Manager reported only one model's levels. */
  coverage: 'all_models' | 'current_model';
}

/** Why the picker offers nothing besides "CLI default". One short line under the picker. */
export type EffortNote =
  | 'loading'
  | 'launch_unsupported'
  | 'cli_none'
  | 'model_none'
  | 'choose_model'
  | 'model_unknown'
  | 'manager_old'
  | 'no_session_yet';

export interface EffortChoices {
  /** Where a session stores the choice (`config_overrides[config_id]`). Null when unknown. */
  config_id: string | null;
  /** The chosen model's levels, lowest first, without the adapter's "no pin" level. */
  options: Array<{ value: string; label: string }>;
  /** The adapter's "no pin" level — a stored value equal to it is "CLI default". */
  default_value: string | null;
  /** Set exactly when `options` is empty. */
  note: EffortNote | null;
}

export function hostEffortCatalog(view: HostModelsView | null | undefined, cli: string | null | undefined): HostEffortCatalog | null {
  return (cli && view?.efforts?.[cli]) || null;
}

/**
 * The levels of `model` (null/'' = the CLI default model) on this Host × CLI.
 * `launch`: this run can set an effort for this CLI (sessions always can; other runs only when the CLI takes an
 * effort flag). `session`: the choice is stored as a session setting, which needs the adapter's config id.
 */
export function hostEffortChoices(
  view: HostModelsView | null | undefined,
  cli: string | null | undefined,
  model: string | null | undefined,
  { launch = true, session = false, loading = false }: { launch?: boolean; session?: boolean; loading?: boolean } = {},
): EffortChoices {
  const none = (note: EffortNote | null, catalog: HostEffortCatalog | null = null): EffortChoices => ({
    config_id: catalog?.config_id ?? null, options: [], default_value: catalog?.default_value ?? null, note,
  });
  if (!cli) return none(null);
  if (!launch) return none('launch_unsupported');
  // No snapshot yet (or one from before effort lists existed): the Host's lists are on their way.
  if (!view?.efforts) return none('loading');
  const catalog = hostEffortCatalog(view, cli);
  if (!catalog) return none(loading ? 'loading' : 'cli_none');
  const id = model || catalog.default_model;
  if (!id) return none('choose_model', catalog);
  if (!Object.prototype.hasOwnProperty.call(catalog.models, id)) {
    return none(catalog.coverage === 'current_model' ? 'manager_old' : 'model_unknown', catalog);
  }
  const levels = catalog.models[id].filter((level) => level !== catalog.default_value);
  if (!levels.length) return none('model_none', catalog);
  if (session && !catalog.config_id) return none('no_session_yet', catalog);
  return {
    config_id: catalog.config_id,
    options: levels.map((value) => ({ value, label: catalog.labels[value] ?? value })),
    default_value: catalog.default_value,
    note: null,
  };
}

/** The picker value of a stored effort: the adapter's "no pin" level and nothing both read as "CLI default" (''). */
export function effortPickerValue(stored: string | null | undefined, choices: Pick<EffortChoices, 'default_value'>): string {
  return !stored || stored === choices.default_value ? '' : stored;
}

/**
 * The effort to keep when the model changes: the same level if the new model offers it, else "CLI default".
 * When nothing is known about the new model's levels the value stays (nothing says it is wrong); a CLI the Host
 * lists no effort for drops it.
 */
export function effortAfterModelChange(
  view: HostModelsView | null | undefined,
  cli: string | null | undefined,
  model: string | null | undefined,
  effort: string | null | undefined,
): string | null {
  if (!effort) return null;
  if (!view?.efforts) return effort;
  const catalog = hostEffortCatalog(view, cli);
  if (!catalog) return null;
  const id = model || catalog.default_model;
  if (!id || !Object.prototype.hasOwnProperty.call(catalog.models, id)) return effort;
  return catalog.models[id].includes(effort) && effort !== catalog.default_value ? effort : null;
}

import type { AgentSessionConfigOption } from '../../common/types/agent-sessions';

/**
 * Effort choices of one Runtime Host × CLI — the **one** value behind every effort picker (new session, session
 * defaults, agent templates, report writers, schedules, team slots, QA/security runs …) and the MCP
 * `open_session` / `update_session_settings` choices. Built next to the model list, from the same answer
 * (HostModelsService), so a model and its effort levels never come from different places.
 *
 * Where the levels come from (docs/agent-sessions.md "Effort 선택지"):
 *   - claude · codex: the manager's new-session probe (`session_options`) asks the ACP adapter as an AIR client,
 *     and the adapter puts each model's levels on that model's choice (`efforts`). One answer covers every model.
 *   - opencode: its ACP has no `session/options`, so the manager lists `opencode models --verbose` variants on the
 *     heartbeat (`available_model_efforts`).
 *   - older managers: only the adapter's `thought_level` option, i.e. the levels of the model the session was on.
 * Nothing is written down here: a CLI that reports no levels gets no levels, and the picker says why.
 */
export interface HostEffortCatalog {
  /** The ACP config id of the effort option (`effort`, `reasoning_effort` …) — the key a session default uses. */
  config_id: string | null;
  /**
   * Model id → the levels a session on that model accepts, in the adapter's order (lowest first). `[]` means the
   * model takes no effort. A model that is not a key is unknown (the picker says so).
   */
  models: Record<string, string[]>;
  /** The model a new session runs when none is chosen — its levels are those of "CLI default". */
  default_model: string | null;
  /** Level → display name, where the adapter named it. */
  labels: Record<string, string>;
  /** The adapter's own "no pin" row (claude, opencode: `default`) — the pickers show it as "CLI default". */
  default_value: string | null;
  /**
   * all_models: every listed model's levels came from the adapter / CLI. current_model: only the levels of the model
   * the answer was on (an older Agent Manager) — other models are unknown until the host's manager is updated.
   */
  coverage: 'all_models' | 'current_model';
}

const LEVELS_MAX = 32;
const LEVEL_MAX_LENGTH = 64;

/** A level list as reported (strings only, deduplicated, capped); null when it is not a list. */
export function cleanEffortLevels(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const level of raw) {
    if (typeof level !== 'string' || !level.trim() || level.length > LEVEL_MAX_LENGTH || out.includes(level)) continue;
    out.push(level);
    if (out.length >= LEVELS_MAX) break;
  }
  return out;
}

/** Heartbeat `available_model_efforts` → cli → model → levels. Drops malformed parts; undefined when empty. */
export function sanitizeModelEfforts(raw: unknown): Record<string, Record<string, string[]>> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, Record<string, string[]>> = {};
  for (const [cli, byModel] of Object.entries(raw as Record<string, unknown>).slice(0, 64)) {
    if (!cli || !byModel || typeof byModel !== 'object' || Array.isArray(byModel)) continue;
    const models: Record<string, string[]> = {};
    for (const [model, levels] of Object.entries(byModel as Record<string, unknown>).slice(0, 1000)) {
      const clean = model && model.length <= 256 ? cleanEffortLevels(levels) : null;
      if (clean) models[model] = clean;
    }
    if (Object.keys(models).length) out[cli] = models;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * The effort catalog of one set of ACP config options (a probe answer or a session report), with the CLI's
 * heartbeat levels for models the options do not cover. Null when nothing says anything about effort.
 */
export function effortCatalogFromConfigOptions(raw: unknown, heartbeat?: Record<string, string[]> | null): HostEffortCatalog | null {
  let options: any;
  try { options = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { options = null; }
  if (!Array.isArray(options)) options = [];
  const model = options.find((o: any) => o?.category === 'model');
  const effort = options.find((o: any) => o?.category === 'thought_level' && o.type === 'select');
  const choices: any[] = Array.isArray(effort?.options) ? effort.options : [];
  const values = choices.map((c) => c?.value).filter((v): v is string => typeof v === 'string' && !!v);
  const defaultValue = values.includes('default') ? 'default' : null;
  const labels: Record<string, string> = {};
  for (const choice of choices) {
    if (typeof choice?.value === 'string' && typeof choice.name === 'string' && choice.name.trim()) labels[choice.value] = choice.name.trim().slice(0, 120);
  }
  const current = typeof model?.current_value === 'string' && model.current_value ? model.current_value : null;

  const models: Record<string, string[]> = {};
  const modelChoices: any[] = Array.isArray(model?.options) ? model.options : [];
  // An adapter that lists levels per model omits them for a model without effort — so once any choice carries
  // them, the rest have none. Without any, the options only know the current model's levels.
  const perModel = modelChoices.some((c) => Array.isArray(c?.efforts));
  if (perModel) {
    for (const choice of modelChoices) {
      if (typeof choice?.value === 'string' && choice.value) models[choice.value] = cleanEffortLevels(choice.efforts) ?? [];
    }
  }
  let coverage: HostEffortCatalog['coverage'] = perModel ? 'all_models' : 'current_model';
  if (!perModel && heartbeat && Object.keys(heartbeat).length) {
    for (const [id, levels] of Object.entries(heartbeat)) models[id] = [...levels];
    coverage = 'all_models';
  }
  // The current model's levels are exactly what a new session offers — they win over any list.
  if (current && effort) models[current] = values.filter((v) => v !== defaultValue);
  else if (current && !effort && (perModel || model)) models[current] ??= [];

  if (!effort && !Object.keys(models).some((id) => models[id].length)) return null;
  return {
    config_id: typeof effort?.config_id === 'string' && effort.config_id ? effort.config_id : null,
    models,
    default_model: current,
    labels,
    default_value: defaultValue,
    coverage,
  };
}

/**
 * The levels a session on `model` accepts (`null`/`''` = the model a new session runs). `null` when the catalog
 * does not know that model.
 */
export function effortLevelsFor(catalog: HostEffortCatalog | null | undefined, model: string | null | undefined): string[] | null {
  if (!catalog) return null;
  const id = model || catalog.default_model;
  if (!id) return null;
  return Object.prototype.hasOwnProperty.call(catalog.models, id) ? catalog.models[id] : null;
}

/**
 * The effort select a session on `model` offers, built from the catalog: the adapter's "no pin" row (if it has one)
 * then the model's levels. MCP checks a requested effort against it when the session is not on that model yet
 * (the model changes in the same call, or the session is not running). Null when the catalog does not know the
 * model or has no config id; an empty `options` means the model takes no effort.
 */
export function effortOptionFor(
  catalog: HostEffortCatalog | null | undefined,
  model: string | null | undefined,
  name = 'Effort',
): AgentSessionConfigOption | null {
  const levels = effortLevelsFor(catalog, model);
  if (!catalog?.config_id || levels === null) return null;
  const values = levels.length && catalog.default_value ? [catalog.default_value, ...levels] : levels;
  return {
    config_id: catalog.config_id,
    name,
    category: 'thought_level',
    type: 'select',
    current_value: null,
    options: values.map((value) => ({ value, name: catalog.labels[value] ?? value })),
  };
}

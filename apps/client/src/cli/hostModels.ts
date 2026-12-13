import { t as translate } from '../i18n/core';
import { relativeTime } from '../utils/time';
import type { HostEffortCatalog } from './hostEfforts';
// Runtime Host 별 CLI 모델 목록 — 모델이 보이는 모든 화면이 쓰는 하나의 스토어.
//
// 원칙: 모델 dropdown 은 **서버가 가진 호스트 목록 그대로**이고, 그 자리에서 새로고침할 수 있다.
//   - 읽기는 `GET /api/agent-manager/hosts/:id/models`. 서버는 매니저가 새 세션과 같은 경로로
//     어댑터에 물은 목록(`session_options`)을 준다(server host-models.service.ts).
//   - 갱신은 `POST …/models/refresh` — 서버가 매니저에 다시 묻고 끝날 때까지 기다린 뒤 새 목록을
//     돌려주므로 브라우저는 폴링하지 않는다. 사람이 누른 Refresh 는 `force` 로 무조건 다시 묻고,
//     화면의 자동 갱신은 서버가 오래됐다고 한 목록만 다시 묻는다.
//   - 훅이 마운트될 때 스냅샷을 다시 읽고(RELOAD_MS), 서버가 그 목록을 다시 묻는 중/물어야 한다고
//     하면(`catalogs[cli].stale`) 또는 비었으면 자동 갱신으로 새 목록을 기다린다.
//
// 살아 있는 세션의 선택지는 그 세션의 것이다(세션 화면 드롭다운). 이 스토어에 넣지 않는다 — 예전에는
// 세션 화면이 자기 목록을 여기에 밀어 넣어, 옛 어댑터로 뜬 세션 하나가 새 세션 화면의 목록을 덮었고
// 서버의 새 목록 응답까지 버리게 했다(gpt-6.3-astra 가 안 보이던 원인 중 하나, 2026-12-12).

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { AgentSessionConfigOption } from '../types';

export interface HostModelsView {
  manager_agent_id: string;
  manager_name: string;
  is_online: boolean;
  instance_id: string | null;
  refreshed_at: string | null;
  models: Record<string, string[]>;
  /** cli → (모델 id → 표시 이름). ACP 어댑터가 보고한 이름(`opus` → `Opus 5.5`). 구버전 서버는 없음. */
  labels?: Record<string, Record<string, string>>;
  /** cli → 그 목록이 어디서 언제 왔는가. 구버전 서버는 없음. */
  catalogs?: Record<string, HostCatalogInfo>;
  /** cli → 모델마다 고를 수 있는 Effort(hostEfforts.ts 가 화면의 선택지로 바꾼다). Effort 를 모르는 CLI 는 키가 없다. */
  efforts?: Record<string, HostEffortCatalog>;
}

export interface HostCatalogInfo {
  /** probe: 매니저가 새 세션과 같은 경로로 어댑터에 물은 목록 / session: 세션이 보고한 것(구버전 매니저) / heartbeat: CLI 열거. */
  source: 'probe' | 'session' | 'heartbeat';
  at: string | null;
  adapter: { package: string | null; version: string | null; source: string | null; core: string | null } | null;
  /** 마지막 자동 점검이 실패한 이유 — 목록은 그 전 것이다. */
  error: string | null;
  /** 서버가 이 목록을 다시 묻는 중이거나 물어야 한다. */
  stale: boolean;
  /** 이 CLI 의 어댑터는 세션 없이 목록을 알려 주지 못한다 — 목록은 세션 보고에서 온다. */
  unsupported?: boolean;
}

/** 하트비트 재열거가 이보다 오래됐으면 화면이 열릴 때 조용히 갱신한다. */
export const HOST_MODELS_STALE_MS = 10 * 60 * 1000;
/** 이보다 오래 전에 받은 스냅샷은 화면이 열릴 때 다시 읽는다(서버 메모리 조회라 싸다). */
export const HOST_MODELS_RELOAD_MS = 30 * 1000;
/** 서버가 오래됐다고 한 목록을 자동 갱신으로 기다리는 최소 간격 — 같은 페이지에서 되풀이하지 않게. */
const CATALOG_WAIT_MIN_MS = 60 * 1000;

interface HostEntry {
  view: HostModelsView | null;
  loadedAt: number;
  loading: Promise<HostModelsView | null> | null;
  refreshing: Promise<HostModelsView | null> | null;
  /** 진행 중인 갱신이 사람이 누른 Refresh(force)인가. */
  refreshingForce: boolean;
  /** 이 페이지 로드에서 빈 목록 자동 프로브를 이미 시도한 cli. */
  probed: Set<string>;
  /** 이 페이지 로드에서 마지막으로 재열거를 시킨 시각 — 시각을 안 싣는 구버전 매니저를 매 마운트마다 두드리지 않기 위한 하한. */
  lastRefreshAt: number;
  error: string | null;
}

const entries = new Map<string, HostEntry>();
const listeners = new Set<() => void>();
let version = 0;

function entry(id: string): HostEntry {
  let e = entries.get(id);
  if (!e) {
    e = { view: null, loadedAt: 0, loading: null, refreshing: null, refreshingForce: false, probed: new Set(), lastRefreshAt: 0, error: null };
    entries.set(id, e);
  }
  return e;
}

function notify(): void {
  version += 1;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// `api.ts` 를 모듈 평가 시점에 끌어오지 않는다(catalog.ts 와 같은 이유 — 테스트가
// 스토어만 따로 쓸 수 있어야 한다).
async function apiModule() {
  return (await import('../api')).api;
}

/** 스냅샷을 (다시) 읽는다. 진행 중이면 그 약속을 공유한다. */
export function loadHostModels(managerAgentId: string): Promise<HostModelsView | null> {
  const e = entry(managerAgentId);
  if (e.loading) return e.loading;
  e.loading = apiModule()
    .then((api) => api.getHostModels(managerAgentId))
    .then((view) => {
      e.view = view;
      e.loadedAt = Date.now();
      e.error = null;
      return view;
    })
    .catch((err: any) => {
      e.error = err?.message || String(err);
      return e.view;
    })
    .finally(() => {
      e.loading = null;
      notify();
    });
  notify();
  return e.loading;
}

/**
 * 호스트에 목록을 다시 묻게 하고 새 목록을 받는다. 진행 중이면 그 약속을 공유한다(버튼 연타·여러 화면 동시
 * 마운트). `force` 는 사람이 누른 Refresh — 자동 갱신이 도는 중이면 그것이 끝난 뒤 한 번 더 무조건 묻는다.
 */
export function refreshHostModels(managerAgentId: string, options: { force?: boolean } = {}): Promise<HostModelsView | null> {
  const e = entry(managerAgentId);
  const force = options.force === true;
  if (e.refreshing && (e.refreshingForce || !force)) return e.refreshing;
  const previous = e.refreshing;
  e.lastRefreshAt = Date.now();
  e.refreshingForce = force;
  const run = () => apiModule().then((api) => api.refreshHostModels(managerAgentId, { force }));
  const promise: Promise<HostModelsView | null> = (previous ? previous.then(run, run) : run())
    .then((view) => {
      e.view = view;
      e.loadedAt = Date.now();
      e.error = null;
      return view;
    })
    .catch((err: any) => {
      e.error = err?.message || String(err);
      return e.view;
    })
    .finally(() => {
      if (e.refreshing === promise) {
        e.refreshing = null;
        e.refreshingForce = false;
      }
      notify();
    });
  e.refreshing = promise;
  notify();
  return promise;
}

/** 스토어의 현재 값(동기). 모르는 호스트/CLI 는 빈 배열. */
export function hostModelsFor(managerAgentId: string | null | undefined, cli: string | null | undefined): string[] {
  if (!managerAgentId || !cli) return [];
  const list = entries.get(managerAgentId)?.view?.models[cli];
  return Array.isArray(list) ? list : [];
}

const NO_LABELS: Record<string, string> = Object.freeze({}) as Record<string, string>;

/**
 * 목록이 어디서 왔는지 한 줄 — 왜 이 목록인지 사람이 볼 수 있게. 설명할 것이 없으면(하트비트 열거) null.
 * `error` 는 마지막 자동 점검이 실패해 그 전 목록을 보여 주는 중이라는 뜻이다.
 */
export function describeHostCatalog(info: HostCatalogInfo | null | undefined): { text: string; error: boolean; title?: string } | null {
  if (!info) return null;
  const when = info.at ? relativeTime(info.at) : '';
  if (info.error) {
    return { text: translate('Could not re-check the model list: {0}. Showing the list from {1}.', { 0: info.error, 1: when || '—' }), error: true };
  }
  if (info.source === 'probe') {
    const adapter = info.adapter;
    const name = adapter?.package ? adapter.package.replace(/^@[^/]+\//, '') : '';
    const listedBy = [name, adapter?.version].filter(Boolean).join(' ');
    return {
      text: listedBy ? translate('Models listed by {0}, checked {1}.', { 0: listedBy, 1: when || '—' }) : translate('Models checked {0}.', { 0: when || '—' }),
      error: false,
      ...(adapter?.core ? { title: adapter.core } : {}),
    };
  }
  if (info.source === 'session') {
    return {
      text: info.unsupported
        ? translate('Models reported by the last session on this host. Its adapter cannot list them without a session.')
        : translate('Models reported by the last session on this host. Update its Agent Manager to list them directly.'),
      error: false,
    };
  }
  return null;
}

/** 지금 스토어에 있는 호스트 스냅샷(구독 없이 읽는다 — 이벤트 핸들러·effect 용). */
export function peekHostModels(managerAgentId: string | null | undefined): HostModelsView | null {
  return managerAgentId ? entries.get(managerAgentId)?.view ?? null : null;
}

/** 스토어의 현재 목록 출처(동기). */
export function hostCatalogFor(managerAgentId: string | null | undefined, cli: string | null | undefined): HostCatalogInfo | null {
  if (!managerAgentId || !cli) return null;
  return entries.get(managerAgentId)?.view?.catalogs?.[cli] ?? null;
}

/** Preserve the host's complete list, including ACP's named default and saved values. */
export function modelChoices(models: readonly string[], labels: Record<string, string>, saved?: string | null): Array<{ value: string; label: string }> {
  return [
    ...(models.includes('default') ? [] : [{ value: '', label: translate('CLI default') }]),
    ...models.map((model) => ({ value: model, label: labels[model] ?? model })),
    ...(saved && !models.includes(saved)
      ? [{ value: saved, label: translate('{0} (not listed by this host)', { 0: saved }) }] : []),
  ];
}

/** 이 host×cli 의 모델 이름(id → 이름). 모르면 빈 객체 — 화면은 id 를 그대로 쓴다. */
export function hostModelLabelsFor(
  managerAgentId: string | null | undefined,
  cli: string | null | undefined,
): Record<string, string> {
  if (!managerAgentId || !cli) return NO_LABELS;
  return entries.get(managerAgentId)?.view?.labels?.[cli] ?? NO_LABELS;
}

/** 하트비트가 남긴 재열거 시각 기준으로 오래됐는가. 시각이 없으면(구버전 매니저) 오래된 것으로 본다. */
export function isHostModelsStale(view: HostModelsView | null, now = Date.now()): boolean {
  if (!view) return true;
  if (!view.refreshed_at) return true;
  const at = Date.parse(view.refreshed_at);
  return !Number.isFinite(at) || now - at > HOST_MODELS_STALE_MS;
}

/** 테스트용 — 스토어를 비운다. */
export function resetHostModelsStore(): void {
  entries.clear();
  notify();
}

/** 다른 경로(예: 인스턴스 목록)에서 이미 받은 목록을 스토어에 밀어 넣는다 — 첫 렌더가 비지 않게. */
export function seedHostModels(managerAgentId: string, models: Record<string, string[]>, refreshedAt: string | null = null): void {
  const e = entry(managerAgentId);
  if (e.view) return;
  e.view = { manager_agent_id: managerAgentId, manager_name: '', is_online: true, instance_id: null, refreshed_at: refreshedAt, models };
  e.loadedAt = Date.now();
  notify();
}

export interface UseHostModelsResult {
  /** 이 host×cli 의 모델 id. 비었으면 자유 입력으로 떨어진다. */
  models: string[];
  /** 같은 host×cli 의 모델 이름(id → 이름). 세션 화면과 같은 출처다. */
  labels: Record<string, string>;
  view: HostModelsView | null;
  /** 이 host×cli 목록의 출처·시각·마지막 점검 실패. 구버전 서버는 null. */
  catalog: HostCatalogInfo | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  /** 사람이 누른 Refresh — 서버가 매니저에 무조건 다시 묻는다. */
  refresh: () => Promise<HostModelsView | null>;
}

/**
 * 한 host×cli 의 모델 목록. `auto`(기본 true)면 마운트 시 스냅샷을 다시 읽고, 목록이 비었거나 서버가
 * 오래됐다고 하면 조용히 갱신해 새 목록을 기다린다. 온라인이 아닌 호스트에는 갱신을 보내지 않는다.
 */
export function useHostModels(
  managerAgentId: string | null | undefined,
  cli: string | null | undefined,
  options: { auto?: boolean } = {},
): UseHostModelsResult {
  const auto = options.auto !== false;
  useSyncExternalStore(subscribe, () => version, () => version);
  const e = managerAgentId ? entries.get(managerAgentId) ?? null : null;
  const view = e?.view ?? null;
  const models = hostModelsFor(managerAgentId, cli);
  const labels = hostModelLabelsFor(managerAgentId, cli);
  const catalog = hostCatalogFor(managerAgentId, cli);

  useEffect(() => {
    if (!auto || !managerAgentId) return;
    let cancelled = false;
    void (async () => {
      const current = entry(managerAgentId);
      const snapshot = current.view && Date.now() - current.loadedAt < HOST_MODELS_RELOAD_MS
        ? current.view
        : await loadHostModels(managerAgentId);
      if (cancelled || !snapshot || !snapshot.is_online) return;
      const empty = !!cli && (snapshot.models[cli] ?? []).length === 0;
      const stale = isHostModelsStale(snapshot) && Date.now() - current.lastRefreshAt > HOST_MODELS_STALE_MS;
      // 서버가 이 목록을 다시 묻는 중이거나 물어야 한다(어댑터·CLI·로그인이 바뀌었거나 오래됐다) — 그 답을 기다린다.
      const catalogStale = !!cli && snapshot.catalogs?.[cli]?.stale === true && Date.now() - current.lastRefreshAt > CATALOG_WAIT_MIN_MS;
      if (empty && cli && !current.probed.has(cli)) {
        current.probed.add(cli);
        void refreshHostModels(managerAgentId);
      } else if (stale || catalogStale) {
        void refreshHostModels(managerAgentId);
      }
    })();
    return () => { cancelled = true; };
  }, [auto, managerAgentId, cli]);

  const refresh = useCallback(
    () => (managerAgentId ? refreshHostModels(managerAgentId, { force: true }) : Promise.resolve(null)),
    [managerAgentId],
  );

  return {
    models,
    labels,
    view,
    catalog,
    loading: !!e?.loading,
    refreshing: !!e?.refreshing,
    error: e?.error ?? null,
    refresh,
  };
}

/** cli → 모델 수 요약("claude=12, codex=8"). 토스트용. */
export function summarizeHostModels(view: HostModelsView | null): string {
  return Object.entries(view?.models ?? {})
    .map(([cli, list]) => `${cli}=${list.length}`)
    .sort()
    .join(', ');
}

/**
 * Model choices come only from the shared catalog. Keep the ACP setting id/current value,
 * replace obsolete choices and labels, and synthesize the setting only when it is missing.
 */
export function withHostModelOption(
  options: AgentSessionConfigOption[],
  models: string[],
  labels: Record<string, string> = {},
): AgentSessionConfigOption[] {
  const choice = (value: string) => ({ value, name: labels[value] ?? value });
  const idx = options.findIndex((o) => o.category === 'model');
  if (idx === -1) {
    if (!models.length) return options;
    return [
      ...options,
      {
        config_id: 'model',
        name: translate('Model'),
        description: translate('Models reported by this Runtime Host’s session adapter.'),
        category: 'model',
        type: 'select',
        current_value: null,
        options: models.map(choice),
      },
    ];
  }
  const existing = options[idx];
  return options.map((o, i) => (i === idx ? { ...existing, options: models.map(choice) } : o));
}

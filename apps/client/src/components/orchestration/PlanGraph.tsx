import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import React from 'react';
import type { OrchestrationGraphSpec, OrchestrationGraphEdge, OrchestrationStep } from '../../types';
import { tokens, alpha } from '../../tokens';
import { stepStyle } from './status';
import { relativeTime, shortDuration } from '../../utils/time';
import {
  compactActivityLabel,
  describeStepActivity,
  describeStepQuiet,
  runningLabel,
} from './step-activity';

/**
 * The plan, drawn as dependency waves.
 *
 * Steps are laid out in columns by dependency DEPTH (a step's column is one
 * past the deepest step it depends on), which is exactly the order the engine
 * dispatches them in: everything in column 0 can start immediately, column 1
 * waits for column 0, and so on. Anything sharing a column is genuinely
 * parallel work — that is the single most important thing an operator wants to
 * read off this view, and a plain list cannot show it.
 *
 * Dependencies are rendered as key chips on each card rather than drawn edges.
 * Edges look better on a whiteboard, but with 10+ steps and re-planning they
 * become an unreadable tangle in a scrolling panel, and a chip is
 * click-to-focus in a way a line is not.
 *
 * 그래프 모드(티켓 1ca9e49b)에서는 depth를 `depends_on`이 아니라 GraphSpec의
 * forward edge로 계산한다 — 조건 분기는 depends_on에 나타나지 않으므로 그대로
 * 두면 분기 하류가 전부 wave 1로 접혀 보인다. loop_back edge는 depth 계산에서
 * 제외한다(정의상 상류로 돌아가므로 세면 열이 무한히 깊어진다).
 */

export function computeDepths(
  steps: OrchestrationStep[],
  graph?: OrchestrationGraphSpec | null,
): Map<string, number> {
  const byKey = new Map(steps.map((s) => [s.step_key, s]));
  const depth = new Map<string, number>();

  // 그래프가 있으면 forward edge에서 역방향 인접(= 이 node가 기다리는 것들)을 만든다.
  const graphDeps = new Map<string, string[]>();
  if (graph) {
    for (const e of graph.edges) {
      if (e.kind === 'loop_back') continue;
      if (!graphDeps.has(e.to)) graphDeps.set(e.to, []);
      graphDeps.get(e.to)!.push(e.from);
    }
  }

  const resolve = (key: string, seen: Set<string>): number => {
    if (depth.has(key)) return depth.get(key)!;
    // Cycles are rejected server-side at plan submission, but a stale row from
    // an older plan version could still produce one — degrade to depth 0
    // instead of recursing forever.
    if (seen.has(key)) return 0;
    seen.add(key);
    const deps = graph ? graphDeps.get(key) ?? [] : byKey.get(key)?.depends_on ?? [];
    const d = deps.length === 0 ? 0 : Math.max(...deps.map((k) => (byKey.has(k) ? resolve(k, seen) + 1 : 0)));
    depth.set(key, d);
    return d;
  };

  for (const s of steps) resolve(s.step_key, new Set());
  return depth;
}

/** edge 조건을 사람이 읽을 짧은 문구로. 없으면 null(무조건 edge). */
export function describeEdgeCondition(edge: OrchestrationGraphEdge): string | null {
  if (edge.label) return edge.label;
  const bits: string[] = [];
  if (edge.when?.verdict?.length) bits.push(edge.when.verdict.join(' / '));
  if (edge.when?.status?.length) bits.push(edge.when.status.join(' / '));
  return bits.length ? bits.join(' + ') : null;
}

export default function PlanGraph({
  steps,
  selectedId,
  onSelect,
  graph = null,
  stepTimeoutMinutes = 0,
}: {
  steps: OrchestrationStep[];
  selectedId: string | null;
  onSelect: (step: OrchestrationStep) => void;
  graph?: OrchestrationGraphSpec | null;
  /** 미션의 step 무신호 허용 시간(분). 0 = 모름 → 카드에 리퍼 시계를 그리지 않는다. */
  stepTimeoutMinutes?: number;
}) {
  useLocale();
  const depths = computeDepths(steps, graph);
  const maxDepth = steps.reduce((max, s) => Math.max(max, depths.get(s.step_key) ?? 0), 0);
  const columns: OrchestrationStep[][] = Array.from({ length: maxDepth + 1 }, () => []);
  for (const s of steps) columns[depths.get(s.step_key) ?? 0].push(s);
  for (const col of columns) col.sort((a, b) => a.position - b.position);

  return (
    <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', overflowX: 'auto', paddingBottom: 6 }}>
      {columns.map((col, index) => (
        <div key={index} style={{ minWidth: 240, flex: '0 0 240px', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div
            style={{
              fontSize: 10,
              fontWeight: 700,
              letterSpacing: '0.06em',
              textTransform: 'uppercase',
              color: tokens.colors.textMuted,
              paddingLeft: 2,
            }}
          >
            {graph
              ? index === 0
                ? translate('Entry · starts immediately')
                : translate('Stage {0}', { 0: index + 1 })
              : index === 0
                ? translate('Wave 1 · starts immediately')
                : translate('Wave {0} · after wave {1}', { 0: index + 1, 1: index })}
          </div>
          {col.map((step) => (
            <StepCard
              key={step.id}
              step={step}
              graph={graph}
              stepTimeoutMinutes={stepTimeoutMinutes}
              selected={step.id === selectedId}
              onClick={() => onSelect(step)}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

function StepCard({
  step,
  graph,
  stepTimeoutMinutes,
  selected,
  onClick,
}: {
  step: OrchestrationStep;
  graph: OrchestrationGraphSpec | null;
  stepTimeoutMinutes: number;
  selected: boolean;
  onClick: () => void;
}) {
  useLocale();
  const style = stepStyle(step.status);
  const node = graph?.nodes.find((n) => n.key === step.step_key) ?? null;
  const incoming = graph ? graph.edges.filter((e) => e.to === step.step_key && e.kind !== 'loop_back') : [];
  const outgoing = graph ? graph.edges.filter((e) => e.from === step.step_key) : [];
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        display: 'block',
        width: '100%',
        textAlign: 'left',
        padding: '10px 11px',
        borderRadius: 9,
        border: `1px solid ${selected ? tokens.colors.accent : tokens.colors.border}`,
        borderLeft: `3px solid ${style.color}`,
        background: selected ? tokens.colors.surfaceHover : tokens.colors.surfaceCard,
        color: tokens.colors.textPrimary,
        cursor: 'pointer',
        fontFamily: 'inherit',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span
          style={{
            padding: '1px 6px',
            borderRadius: 999,
            fontSize: 9,
            fontWeight: 700,
            letterSpacing: '0.04em',
            textTransform: 'uppercase',
            color: style.color,
            background: style.background,
          }}
        >
          {style.label}
        </span>
        {style.live && (
          <span
            aria-hidden="true"
            className="awb-activity-live"
            style={{
              width: 6,
              height: 6,
              borderRadius: '50%',
              background: style.color,
            }}
          />
        )}
        {step.attempt > 1 && (
          <span style={{ fontSize: 9, color: tokens.colors.warningLight }}>{translate('retry')} {step.attempt}/{step.max_attempts}</span>
        )}
        {node && node.kind !== 'task' && (
          <span
            data-testid="node-kind-chip"
            style={{
              fontSize: 9,
              fontWeight: 700,
              letterSpacing: '0.04em',
              textTransform: 'uppercase',
              // confirm 은 "사람이 개입해야 하는 node" 라 나머지 kind(에이전트가 실행)와
              // 다른 색을 쓴다 — 그래프만 보고 어디서 멈출지 알 수 있어야 한다.
              color: node.kind === 'confirm' ? tokens.colors.warningLight : tokens.colors.accent,
            }}
            title={
              node.kind === 'evaluator'
                ? translate('Judges upstream work and reports a verdict that selects the next branch')
                : node.kind === 'confirm'
                  ? translate('A person answers Pass/Fail here — the mission pauses until they do')
                  : translate('Only picks a branch — every edge out of it is conditional')
            }
          >
            {node.kind === 'confirm' ? translate('user confirm') : node.kind}
          </span>
        )}
        {node && node.max_visits > 1 && (
          <span
            style={{ fontSize: 9, color: tokens.colors.textMuted }}
            title={translate('This node may run up to {0} times (bounded loop)', { 0: node.max_visits })}
          >
            {translate('pass')} {Math.max(step.visit, 1)}/{node.max_visits}
          </span>
        )}
      </div>

      <div style={{ marginTop: 5, fontSize: 12.5, fontWeight: 600, lineHeight: 1.35 }}>{step.title}</div>
      <div style={{ marginTop: 2, fontSize: 10, color: tokens.colors.textMuted, fontFamily: 'monospace' }}>
        {step.step_key}
      </div>

      <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: tokens.colors.textSecondary }}>
        <span
          style={{
            width: 6,
            height: 6,
            borderRadius: '50%',
            background: step.assignee_online ? tokens.colors.successLight : tokens.colors.textMuted,
            flexShrink: 0,
          }}
        />
        {step.assignee_name || translate('unassigned')}
      </div>

      {/* 어느 project 의 어느 폴더에서 도는가 — 멤버는 step 의 project 폴더(자기 Host)에서
          일하고, isolated 미션이면 그 아래 step 별 체크아웃에서 일한다. */}
      {(step.project_name || step.workspace_folder) && (
        <div
          style={{
            marginTop: 3,
            fontSize: 9.5,
            fontFamily: 'monospace',
            color: tokens.colors.textMuted,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={[step.working_dir, step.workspace_folder].filter(Boolean).join('/')}
        >
          {[step.project_name, step.workspace_folder].filter(Boolean).join(' · ')}
        </div>
      )}

      {style.live && <LiveActivity step={step} stepTimeoutMinutes={stepTimeoutMinutes} />}

      {step.verdict && (
        <div style={{ marginTop: 6, fontSize: 10, color: tokens.colors.textSecondary }}>
          {translate('verdict:')}{' '}
          <span style={{ fontFamily: 'monospace', fontWeight: 700, color: tokens.colors.accent }}>{step.verdict}</span>
        </div>
      )}

      {graph ? (
        (incoming.length > 0 || outgoing.length > 0) && (
          <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            {incoming.map((edge) => (
              <EdgeChip key={`in-${edge.from}-${edge.kind}`} edge={edge} direction="in" />
            ))}
            {outgoing.map((edge) => (
              <EdgeChip key={`out-${edge.to}-${edge.kind}`} edge={edge} direction="out" />
            ))}
          </div>
        )
      ) : (
        step.depends_on.length > 0 && (
          <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 4 }}>
            {step.depends_on.map((key) => (
              <span
                key={key}
                style={{
                  fontSize: 9,
                  fontFamily: 'monospace',
                  padding: '1px 5px',
                  borderRadius: 4,
                  background: `${alpha(tokens.colors.border, 0x70)}`,
                  color: tokens.colors.textMuted,
                }}
              >
                ← {key}
              </span>
            ))}
          </div>
        )
      )}

      {step.finished_at && (
        <div style={{ marginTop: 6, fontSize: 10, color: tokens.colors.textMuted }}>
          {relativeTime(step.finished_at)}
        </div>
      )}
    </button>
  );
}

/**
 * 진행 중인 카드에만 붙는 "지금 실제로 무엇을 하고 있나" 블록.
 *
 * 서로 다른 **두 개의 시계**를 나란히 보여준다. 하나로 합치면 안 된다:
 *
 *   - **활동(activity)** — CLI 가 마지막으로 무엇을 건드렸는지. 매니저가 step 방에
 *     중계하는 툴 하트비트라 에이전트가 한 번도 보고하지 않아도 찍히고, 그래서 "떠서
 *     즉시 죽었는지"를 이것으로만 구분할 수 있다.
 *   - **무신호 시계(quiet)** — AWB 가 개입을 판단하는 기준은 CLI 활동이 아니라
 *     에이전트 자신의 진행 보고다. 활동이 방금 찍혔는데도 이 시계는 허용 시간을 향해
 *     계속 흐를 수 있고, 그 어긋남이 2026-09-25 EmberDelve 에서 열심히 일한 step 이
 *     100분 뒤 lease 만료로 실패한 이유였다.
 *
 * 판정은 `step-activity.ts` 의 순수 함수에 있다 — 좌측 레일이 같은 판정을 쓰기 때문에
 * (같은 step 이 두 곳에서 다른 상태로 읽히면 안 된다) 여기서는 그리기만 한다.
 */
function LiveActivity({
  step,
  stepTimeoutMinutes,
}: {
  step: OrchestrationStep;
  stepTimeoutMinutes: number;
}) {
  useLocale();
  const now = Date.now();
  const view = describeStepActivity(step, now);
  const quiet = describeStepQuiet(step, stepTimeoutMinutes, now);
  const running = runningLabel(view);

  return (
    <div
      data-testid="step-activity"
      style={{
        marginTop: 7,
        padding: '5px 6px',
        borderRadius: 6,
        background: view.stalled ? `${alpha(tokens.colors.warningBg, 0x40)}` : `${alpha(tokens.colors.border, 0x45)}`,
        borderLeft: `2px solid ${view.stalled ? tokens.colors.warningLight : tokens.colors.infoLight}`,
      }}
    >
      {view.text ? (
        <>
          <div
            style={{
              fontSize: 10.5,
              lineHeight: 1.35,
              color: tokens.colors.textSecondary,
              display: '-webkit-box',
              WebkitLineClamp: 2,
              WebkitBoxOrient: 'vertical',
              overflow: 'hidden',
            }}
            title={view.text}
          >
            <span
              style={{ color: tokens.colors.textMuted, fontWeight: 700, marginRight: 4 }}
              title={
                view.source === 'cli'
                  ? translate('CLI 가 실제로 실행한 도구 — 에이전트의 보고와 무관하게 찍힌다')
                  : translate('에이전트가 직접 남긴 진행 보고')
              }
            >
              {view.source === 'cli' ? 'CLI' : translate('REPORT')}
            </span>
            {view.text}
          </div>
          <div style={{ marginTop: 2, fontSize: 9.5, color: tokens.colors.textMuted }}>
            {view.at && relativeTime(view.at)}
            {running && ` · ${running}`}
          </div>
        </>
      ) : (
        <div
          style={{
            fontSize: 10,
            color: view.stalled ? tokens.colors.warningLight : tokens.colors.textMuted,
            lineHeight: 1.35,
          }}
          title={
            view.stalled
              ? translate('디스패치된 뒤 CLI 활동이 한 번도 없습니다 — 원격 CLI 가 뜨지 못했을 수 있습니다(Runtime Host 의 매니저 로그를 확인하세요).')
              : translate('CLI 가 첫 도구를 실행하면 여기에 표시됩니다')
          }
        >
          {compactActivityLabel(view)}
          {view.runningFor !== null && ` · ${shortDuration(view.runningFor)}`}
        </div>
      )}
      {quiet && (
        <div
          style={{
            marginTop: 2,
            fontSize: 9.5,
            color: quiet.overdue ? tokens.colors.dangerLight : tokens.colors.textMuted,
          }}
          title={
            translate('AWB 는 에이전트의 진행 보고가 {0}분간 없으면 재접속을 요청하고, ', { 0: quiet.timeoutMinutes }) +
            translate('유예 안에 답이 없으면 이 시도를 실패로 처리합니다. CLI 활동은 이 시계를 되돌리지 않습니다 — ') +
            translate('report_orchestration_progress 호출만 되돌립니다.')
          }
        >
          {quiet.label} {translate('to reconnect check')}</div>
      )}
    </div>
  );
}

/**
 * 하나의 edge를 칩으로. 방향(들어옴/나감)·종류·조건을 한 눈에 구분할 수 있어야
 * "이 node가 무엇을 기다리는지"와 "여기서 어디로 갈라지는지"가 카드에서 바로 읽힌다.
 */
function EdgeChip({ edge, direction }: { edge: OrchestrationGraphEdge; direction: 'in' | 'out' }) {
  useLocale();
  const condition = describeEdgeCondition(edge);
  const color =
    edge.kind === 'loop_back'
      ? tokens.colors.warningLight
      : edge.kind === 'conditional'
        ? tokens.colors.accent
        : tokens.colors.textMuted;
  const peer = direction === 'in' ? edge.from : edge.to;
  const arrow = edge.kind === 'loop_back' ? '↺' : direction === 'in' ? '←' : '→';
  return (
    <span
      title={
        translate('{0} edge {1} → {2}', { 0: edge.kind, 1: edge.from, 2: edge.to }) +
        (condition ? translate(' · taken when {0}', { 0: condition }) : translate(' · always taken once the source finishes'))
      }
      style={{
        fontSize: 9,
        fontFamily: 'monospace',
        padding: '1px 5px',
        borderRadius: 4,
        background: `${alpha(tokens.colors.border, 0x70)}`,
        border: edge.kind === 'sequence' ? 'none' : `1px solid ${alpha(color, 0x55)}`,
        color,
      }}
    >
      {arrow} {peer}
      {condition ? ` · ${condition}` : ''}
    </span>
  );
}

import React, { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { StatusBadge, relativeTime, type StatusTone } from '../components/workspace/WorkspacePage';
import { t } from '../i18n/core';
import { useLocale } from '../i18n/react';
import { shortDuration } from '../utils/time';
import { kindLabel, runDuration, runProblem, runState, type StateLine } from './autoRuns.logic';
import type { AutoCommit, AutoRun } from './types';

/** 자동 실행 화면과 프로젝트 화면의 탭이 함께 쓰는 조각(docs/auto-runs.md). 색과 간격은 `design/ui.css` 를 따른다. */

export const projectLink = (projectId: string) => `/projects?project=${encodeURIComponent(projectId)}&tab=auto`;
/** 프로젝트의 호스트별 폴더를 등록하는 탭. */
export const foldersLink = (projectId: string) => `/projects?project=${encodeURIComponent(projectId)}&tab=folders`;
/** Agent 템플릿을 등록하고 고치는 화면 — `templateId` 를 주면 그 템플릿을 고치는 창까지 연다. 관리자만 볼 수 있다. */
export const templatesLink = (templateId?: string) => `/hosts?tab=templates${templateId ? `&template=${encodeURIComponent(templateId)}` : ''}`;

export function Switch({ checked, label, describedBy, onChange, disabled, id }: {
  checked: boolean;
  /** `id` 를 가리키는 `<label>` 이 없을 때 읽어 줄 이름. */
  label?: string;
  /** 덧붙여 읽어 줄 글의 id. */
  describedBy?: string;
  onChange(next: boolean): void;
  disabled?: boolean;
  id?: string;
}) {
  return (
    <input type="checkbox" role="switch" className="ar-switch" id={id} aria-label={label} aria-describedby={describedBy}
      checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
  );
}

/** 쉼표로 이은 이름들 — 좁으면 이름 가운데가 아니라 이름 사이에서 줄이 바뀐다. */
export function Names({ text }: { text: string }) {
  return <span>{text.split(', ').map((name, at) => <React.Fragment key={at}>{at > 0 && ', '}<span className="ar-name">{name}</span></React.Fragment>)}</span>;
}

/** "?" — 누르면 `controls` 가 가리키는 설명을 편다. */
export function HelpButton({ label, help, open, controls, onToggle }: { label: string; help: string; open: boolean; controls: string; onToggle(): void }) {
  return (
    <button type="button" className="ar-help" title={help} aria-label={t('About {0}', { 0: label })} aria-expanded={open} aria-controls={controls} onClick={onToggle}>?</button>
  );
}

/** 이름 · "?" · 오른쪽의 조작 하나. 설명은 "?" 를 눌렀을 때만 아래에 편다. */
export function Setting({ label, help, problem, children, htmlFor }: { label: string; help: string; problem?: string; children: React.ReactNode; htmlFor: string }) {
  const [open, setOpen] = useState(false);
  const helpId = useId();
  return (
    <div className="ar-setting">
      <div className="ar-setting-row">
        <label htmlFor={htmlFor}>{label}</label>
        <HelpButton label={label} help={help} open={open} controls={helpId} onToggle={() => setOpen(!open)} />
        <div className="ar-setting-control">{children}</div>
      </div>
      {problem && <p className="ar-problem" role="alert">{problem}</p>}
      <p id={helpId} className="ar-help-text" hidden={!open}>{help}</p>
    </div>
  );
}

const TONE_ICON: Record<StatusTone, string> = { plan: '○', run: '▶', wait: '⏸', fail: '✕', alert: '!', done: '✓', info: '•' };

/** 지금 상태 한 줄 — 배지보다 긴 문장이라 줄을 바꿀 수 있다. 뜻은 표시와 글로 전하고 색은 거든다. */
export function StateText({ line }: { line: StateLine }) {
  return (
    <span className="ar-state" data-tone={line.tone}>
      <span aria-hidden="true">{line.icon ?? TONE_ICON[line.tone]}</span>
      <span>
        {line.path ? <Link to={line.path}>{line.text}</Link> : line.text}
        {line.hint && <small>{line.hint}</small>}
      </span>
    </span>
  );
}

export function When({ iso }: { iso: string | null }) {
  if (!iso) return null;
  return <time dateTime={iso} title={new Date(iso).toLocaleString()}>{relativeTime(iso)}</time>;
}

export function SessionLink({ run }: { run: AutoRun }) {
  return run.session_path ? <Link className="ui-link" to={run.session_path}>{t('Open session')}</Link> : null;
}

/** 마지막 커밋 — 언제, 어디의 커밋인지. 원격에 없는 커밋은 어느 호스트에 있는지 적는다. */
export function LastCommit({ commit }: { commit: AutoCommit | null }) {
  if (!commit) return <span className="ar-dim">{t('Not known yet')}</span>;
  return (
    <span title={[commit.branch, commit.sha.slice(0, 8)].filter(Boolean).join(' · ')}>
      <When iso={commit.at} />
      {commit.host && <small>{t('Not pushed · {0}', { 0: commit.host })}</small>}
    </span>
  );
}

export function LastRun({ run, showAgent }: { run: AutoRun | null; showAgent?: boolean }) {
  if (!run) return <span className="ar-dim">{t('None yet')}</span>;
  const { tone, text } = runState(run);
  return (
    <span className="ar-last-run">
      <StatusBadge tone={tone} label={text} />
      <When iso={run.finished_at ?? run.created_at} />
      <SessionLink run={run} />
      {showAgent && <small>{run.agent_name}</small>}
    </span>
  );
}

const LONG_SUMMARY = 160;

function Notes({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <div>
      <h4>{title}</h4>
      <ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul>
    </div>
  );
}

/** 끝난 실행 하나 — 결과와 두 줄 요약, 펼치면 정할 것 · 제안 · 문제. 세션 링크는 접힌 채로도 누를 수 있다. */
export function RunRow({ run, showProject }: { run: AutoRun; showProject?: boolean }) {
  useLocale();
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const { tone, text } = runState(run);
  const problem = runProblem(run);
  const took = runDuration(run);
  const more = run.summary.length > LONG_SUMMARY || run.summary.includes('\n') || !!run.decisions.length || !!run.proposals.length;
  return (
    <li className="ar-run" data-testid="auto-run">
      <div className="ar-run-head">
        <StatusBadge tone={tone} label={text} />
        {showProject && <Link className="ar-run-project" to={projectLink(run.project_id)}>{run.project_name}</Link>}
        <span>{kindLabel(run.kind)}</span>
      </div>
      <div className="ar-run-meta">
        <When iso={run.finished_at ?? run.started_at ?? run.created_at} />
        {took !== null && <span>{shortDuration(took)}</span>}
        <span>{run.agent_name}</span>
        <SessionLink run={run} />
      </div>
      {problem && <p className="ar-run-problem" data-tone={tone}>{problem}</p>}
      {run.summary && <p className="ar-run-summary" data-open={open}>{run.summary}</p>}
      {more && (
        <>
          <button type="button" className="ui-link ar-run-more" aria-expanded={open} aria-controls={detailsId} onClick={() => setOpen(!open)}>
            {open ? t('Show less') : [
              run.decisions.length ? t('For you to decide: {0}', { 0: run.decisions.length }) : '',
              run.proposals.length ? t('Proposals: {0}', { 0: run.proposals.length }) : '',
            ].filter(Boolean).join(' · ') || t('Show all')}
          </button>
          <div id={detailsId} className="ar-run-notes" hidden={!open}>
            <Notes title={t('For you to decide')} items={run.decisions} />
            <Notes title={t('Proposals')} items={run.proposals} />
          </div>
        </>
      )}
    </li>
  );
}

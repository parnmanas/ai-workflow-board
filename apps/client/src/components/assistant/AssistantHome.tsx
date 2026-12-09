import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { t as translate } from '../../i18n/core';
import { useLocale } from '../../i18n/react';
import { api } from '../../api';
import { inventoryApi } from '../../inventory/api';
import { useAuth } from '../../contexts/AuthContext';
import { useWorkspace } from '../../modes/WorkspaceContext';
import { KEEP_FRAME, workspaceById } from '../../modes/registry';
import { loadAssistantResults, rememberAssistantResult, type AssistantResult } from '../../modes/memory';
import {
  INTAKE_CREATES,
  INTAKE_PERMISSION,
  INTAKE_WORKSPACE,
  classifyIntake,
  decideCompany,
  decideProject,
  decideStockItem,
  intakeTitle,
  mentioned,
  newIntakeKey,
  scheduleDraft,
  stockRequest,
  type IntakeKind,
  type IntakeResult,
} from '../../assistant/intake';
import { createBusinessTask, createDevTicket, findStock, lookupInventory, reserveInventory, type IntakeApi } from '../../assistant/run';
import { useVoiceOperators } from '../../voice/operator';
import { sessionPath } from '../sessions/sessionList.logic';
import { LoadableList, RowLink, Section, StatusBadge, WorkspacePage, relativeTime, useLoad, type StatusTone } from '../workspace/WorkspacePage';

/**
 * Assistant (비서) — the unified intake home. Not a new chatbot: one request
 * box that files work in the workspace that owns it through that workspace's
 * existing service, plus what waits for you, recent results, and the
 * existing chat, voice and operators.
 *
 * Rules (docs/app-modes.md "비서 접수"):
 *  - a routine request with enough input is created at once and the card links
 *    to the record's own screen;
 *  - an unclear workspace, project, company or account is asked, never guessed;
 *  - permissions and confirmations are those of the owning screen; payments,
 *    sending, secrets and stock movements are never done from here;
 *  - a stock check answers from Inventory and records nothing; a reservation
 *    goes through Inventory's own service (inventory.manage, its available-stock
 *    guard) only once project, item and quantity are each settled;
 *  - schedules are previews in this release;
 *  - a retry reuses the request key, so it never creates a second record;
 *  - nothing is stored for the assistant itself except recent result links.
 */

const KIND_LABEL: Record<IntakeKind, () => string> = {
  'dev.ticket': () => translate('Dev · ticket'),
  'business.task': () => translate('Business · task'),
  'inventory.lookup': () => translate('Inventory · stock check'),
  'inventory.reserve': () => translate('Inventory · reservation'),
  'automation.schedule': () => translate('Automation · schedule draft'),
};

const STATUS: Record<IntakeResult['status'], { tone: StatusTone; label: () => string }> = {
  created: { tone: 'done', label: () => translate('Created') },
  replayed: { tone: 'done', label: () => translate('Already created') },
  answered: { tone: 'done', label: () => translate('Checked') },
  preview: { tone: 'plan', label: () => translate('Preview only') },
  choose: { tone: 'wait', label: () => translate('Needs your choice') },
  denied: { tone: 'fail', label: () => translate('No permission') },
  failed: { tone: 'fail', label: () => translate('Not created') },
};

interface Pending {
  key: string;
  text: string;
  kind: IntakeKind;
  /** Answers to earlier questions of this request (reservation: project, then item). Same key throughout. */
  picked?: { project?: string; item?: string };
}

interface Choice {
  /** Set when the answer is one of several steps; it is kept on the request instead of passed once. */
  step?: 'project' | 'item';
  reason: 'target' | 'account';
  label: string;
  options: Array<{ id: string; name: string; hint: string }>;
}

const intakeApi: IntakeApi = {
  createTicket: (accountId, data) => api.createTicket(accountId, data),
  getBusinessCompany: (id) => api.getBusinessCompany(id),
  saveBusinessTask: (companyId, taskId, input) => api.saveBusinessTask(companyId, taskId, input),
  lookupStock: (accountId, q, limit) => inventoryApi.lookup(accountId, q, limit),
  reserveStock: (accountId, key, input) => inventoryApi.reserve(accountId, key, input),
};

function draftKey(userId?: string | null, accountId?: string | null): string | null {
  return userId && accountId ? `awb.assistant.draft:${userId}:${accountId}` : null;
}

export default function AssistantHome() {
  useLocale();
  const { user, currentAccountId, availableAccounts, hasPermission } = useAuth();
  const { scope } = useWorkspace();
  const location = useLocation();
  const storageKey = draftKey(user?.id, currentAccountId);
  const [text, setText] = useState(() => {
    const handed = (location.state as { assistantDraft?: string } | null)?.assistantDraft;
    if (handed) return handed;
    try { return (storageKey && sessionStorage.getItem(storageKey)) || ''; } catch { return ''; }
  });
  const [override, setOverride] = useState<IntakeKind | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [choice, setChoice] = useState<Choice | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<IntakeResult | null>(null);
  const [recent, setRecent] = useState<AssistantResult[]>(() => loadAssistantResults(scope));
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Draft survives switching workspaces in this tab (it may hold private text, so not localStorage).
  useEffect(() => {
    if (!storageKey) return;
    try {
      if (text) sessionStorage.setItem(storageKey, text);
      else sessionStorage.removeItem(storageKey);
    } catch { /* ignore */ }
  }, [text, storageKey]);

  const classification = useMemo(() => classifyIntake(text), [text]);
  const kind = override ?? (classification.ambiguous ? null : classification.kind);
  const accountName = (id?: string | null) => availableAccounts.find((a) => a.id === id)?.name ?? '';

  const canKind = (k: IntakeKind) => {
    const perm = INTAKE_PERMISSION[k];
    return !perm || hasPermission(perm);
  };

  const finish = (next: IntakeResult) => {
    setResult(next);
    setChoice(null);
    if (next.status === 'created' || next.status === 'replayed' || next.status === 'answered' || next.status === 'preview') {
      setPending(null);
      setText('');
      setOverride(null);
      const entry: AssistantResult = {
        key: next.key, workspace: next.workspace, kind: next.kind, title: next.title,
        status: next.status, path: next.path || '/assistant', at: new Date().toISOString(),
      };
      rememberAssistantResult(scope, entry);
      setRecent(loadAssistantResults(scope));
    }
  };

  const run = async (request: Pending, chosenId?: string | null) => {
    setBusy(true);
    setResult(null);
    setChoice(null);
    try {
      const base = { key: request.key, kind: request.kind, workspace: INTAKE_WORKSPACE[request.kind], title: intakeTitle(request.text) };
      if (!canKind(request.kind)) {
        finish({ ...base, status: 'denied', path: null, message: translate('Your role cannot do this in {0}. Nothing was created.', { 0: workspaceById(base.workspace)?.title() ?? '' }) });
        return;
      }
      if (request.kind === 'dev.ticket') {
        const projects = await api.listProjects(currentAccountId ?? '');
        const decision = decideProject(request.text, projects, chosenId);
        if (decision.state === 'choose') {
          setChoice({
            reason: decision.reason,
            label: decision.reason === 'account'
              ? translate('Your projects are in more than one account. Which project (and account) should this ticket go to?')
              : translate('Which project should this ticket go to?'),
            options: [
              ...decision.options.map((p) => ({ id: p.id, name: p.name, hint: accountName(p.account_id) })),
              ...(decision.reason === 'target' ? [{ id: '', name: translate('No project'), hint: accountName(currentAccountId) }] : []),
            ],
          });
          setResult({ ...base, status: 'choose', path: null, message: translate('Choose where this goes — nothing is created until you do.') });
          return;
        }
        finish(await createDevTicket(intakeApi, { text: request.text, key: request.key, accountId: currentAccountId ?? '', project: decision.target }));
        return;
      }
      if (request.kind === 'business.task') {
        const companies = await api.listBusinessCompanies();
        if (companies.length === 0) {
          finish({ ...base, status: 'failed', path: '/business', message: translate('There is no company yet. Add one in Business first.') });
          return;
        }
        const decision = decideCompany(request.text, companies, chosenId);
        if (decision.state === 'choose') {
          setChoice({
            reason: decision.reason,
            label: decision.reason === 'account'
              ? translate('Your companies belong to more than one account. Which company should this go to?')
              : translate('Which company is this for?'),
            options: decision.options.map((c) => ({ id: c.id, name: c.name, hint: accountName(c.account_id) })),
          });
          setResult({ ...base, status: 'choose', path: null, message: translate('Choose the company — this is a business record, not your sign-in account.') });
          return;
        }
        finish(await createBusinessTask(intakeApi, { text: request.text, key: request.key, company: decision.target! }));
        return;
      }
      if (request.kind === 'automation.schedule') {
        const draft = scheduleDraft(request.text);
        finish({ ...base, status: 'preview', path: '/schedules', message: translate('Schedule draft — {0}, cron {1}. Not created: a schedule needs a runtime and your confirmation in Schedules.', { 0: draft.cadence, 1: draft.cron }) });
        return;
      }
      // Inventory belongs to the account chosen in the header account menu, like the Inventory screens.
      const accountId = currentAccountId ?? '';
      if (request.kind === 'inventory.lookup') {
        finish(await lookupInventory(intakeApi, { text: request.text, key: request.key, accountId }));
        return;
      }
      const ask = (message: string) => setResult({ ...base, status: 'choose', path: null, message });
      const projects = (await api.listProjects(accountId)).filter((p) => !p.account_id || p.account_id === accountId);
      const stock = stockRequest(request.text, mentioned(request.text, projects).map((p) => p.name));
      // A model number, size or voltage is never the count ("28BYJ-48 5 V", "220 mm"). Two different counts, or
      // only a bare number, are asked back — nothing is sent to Inventory until the count is unmistakable.
      if (stock.quantityState === 'ambiguous') {
        ask(translate('Which quantity? I read {0}. A model number, size or voltage is not a count — write the count with a unit, for example “3개” or “3 pcs”. Nothing was reserved.', { 0: stock.candidates.join(', ') }));
        return;
      }
      if (stock.quantityState !== 'ok' || !stock.quantity) { ask(translate('How many? Add the quantity to the request — for example “Reserve 3 motors for Rover”. Nothing was reserved.')); return; }
      if (!stock.item) { ask(translate('Which item? Add its name, model or SKU. Nothing was reserved.')); return; }
      if (projects.length === 0) {
        finish({ ...base, status: 'failed', path: '/projects', message: translate('There is no project in this account. A reservation is always for a project. Nothing was reserved.') });
        return;
      }
      const project = decideProject(request.text, projects, request.picked?.project);
      if (project.state === 'choose' || !project.target) {
        setChoice({
          step: 'project',
          reason: 'target',
          label: translate('Which project is this reservation for?'),
          options: (project.state === 'choose' ? project.options : projects).map((p) => ({ id: p.id, name: p.name, hint: '' })),
        });
        ask(translate('Choose the project — nothing is reserved until you do.'));
        return;
      }
      const found = await findStock(intakeApi, accountId, stock.item);
      if (found.matches.length === 0) {
        finish({ ...base, status: 'failed', path: `/inventory?q=${encodeURIComponent(stock.item)}`, message: translate('No item matches “{0}” in Inventory. Nothing was reserved.', { 0: stock.item }) });
        return;
      }
      // The exact-name check uses the term that found the matches ("motors" found "Motor" through "motor"); the
      // size/spec check uses the whole item phrase, because a fallback word ("MGN9H") drops the size ("220 mm").
      const item = decideStockItem(found.query, found.matches, request.picked?.item, stock.item);
      if (item.state === 'mismatch') {
        finish({
          ...base,
          status: 'failed',
          path: `/inventory?q=${encodeURIComponent(found.query)}`,
          message: translate('No item matches “{0}”. {1} has a different size or spec, so it was not used. Nothing was reserved.', {
            0: stock.item,
            1: item.options.slice(0, 3).map((m) => m.name).join(', '),
          }),
        });
        return;
      }
      if (item.state === 'choose') {
        setChoice({
          step: 'item',
          reason: 'target',
          label: translate('Which item should be reserved?'),
          options: item.options.map((m) => ({ id: m.item_id, name: m.name, hint: translate('{0} {1} available', { 0: m.available, 1: m.unit }) })),
        });
        ask(item.reason === 'unconfirmed'
          ? translate('No item has everything in “{0}”. If one of these is it, choose it — nothing is reserved until you do.', { 0: stock.item })
          : translate('Several items match “{0}”. Choose one — nothing is reserved until you do.', { 0: found.query }));
        return;
      }
      finish(await reserveInventory(intakeApi, { text: request.text, key: request.key, accountId, project: project.target, item: item.target, quantity: stock.quantity }));
    } catch (err) {
      const status = (err as { status?: number }).status;
      const base = { key: request.key, kind: request.kind, workspace: INTAKE_WORKSPACE[request.kind], title: intakeTitle(request.text) };
      if (status === 403) finish({ ...base, status: 'denied', path: null, message: translate('Your role cannot do this. Nothing was created.') });
      else finish({ ...base, status: 'failed', path: null, message: translate('Could not finish: {0}. Retrying is safe.', { 0: (err as Error)?.message || '' }) });
    } finally {
      setBusy(false);
    }
  };

  const submit = (event?: React.FormEvent) => {
    event?.preventDefault();
    const value = text.trim();
    if (!value || busy) return;
    if (!kind) {
      setResult({ key: '', kind: 'dev.ticket', workspace: 'assistant', title: intakeTitle(value), status: 'choose', path: null, message: classification.ambiguous ? translate('This could go to more than one workspace. Pick one below.') : translate('Where should this go? Pick a workspace below.') });
      return;
    }
    // Same text and target → same key, so a retry can never create a second record.
    const request = pending && pending.text === value && pending.kind === kind ? pending : { key: newIntakeKey(), text: value, kind };
    setPending(request);
    void run(request);
  };

  const canSessions = hasPermission('agent_sessions.use');
  const operators = useVoiceOperators(canSessions && hasPermission('voice.use'));
  const canBusiness = hasPermission('business.manage');
  const canMarketing = hasPermission('marketing.manage') || hasPermission('marketing.approve_spend');

  const [waiting, reloadWaiting] = useLoad(async () => {
    const rows: Array<{ key: string; title: string; where: string; path: string; tone: StatusTone; label: string }> = [];
    const jobs: Array<Promise<void>> = [];
    if (canBusiness) jobs.push(api.listBusinessMail({ reply_status: 'review', limit: '5' }).then((r) => {
      for (const m of r.messages) rows.push({ key: `mail-${m.id}`, title: m.subject || translate('(no subject)'), where: translate('Business · mail'), path: `/business/mail?message=${encodeURIComponent(m.id)}`, tone: 'wait', label: translate('Approve reply') });
    }).catch(() => undefined));
    if (canMarketing) jobs.push(api.getMarketingInbox().then((r) => {
      for (const c of r.campaigns) {
        const n = c.spend_pending + c.posts_draft + c.channels_proposed + c.allocations_proposed + c.lists_held;
        if (n > 0) rows.push({ key: `mkt-${c.campaign_id}`, title: c.name, where: translate('Business · marketing'), path: `/marketing/${encodeURIComponent(c.campaign_id)}`, tone: 'wait', label: translate('승인 대기 {0}건', { 0: n }) });
      }
    }).catch(() => undefined));
    jobs.push(api.listOrchestrationMissions(currentAccountId ?? '', { status: 'paused', limit: 5 }).then((list) => {
      for (const m of list) rows.push({ key: `mission-${m.id}`, title: m.title, where: translate('Automation · mission'), path: `/missions/${encodeURIComponent(m.id)}`, tone: 'wait', label: translate('Waiting') });
    }).catch(() => undefined));
    await Promise.all(jobs);
    return rows;
  }, [canBusiness, canMarketing, currentAccountId], !!currentAccountId);

  const targets: IntakeKind[] = ['dev.ticket', 'business.task', 'inventory.lookup', 'automation.schedule'];

  return (
    <WorkspacePage
      workspace="assistant"
      testId="assistant-home"
      eyebrow={<><span aria-hidden="true">✦</span>{translate('Assistant')}</>}
      title={translate('What do you need?')}
      description={translate('Say or type one request. The assistant files it in the right workspace with that workspace’s own rules, and shows you where it went.')}
      actions={<>
        <Link className="ui-btn" to="/chat"><span aria-hidden="true">💬</span>{translate('Chat')}</Link>
        {(hasPermission('voice.use') || hasPermission('voice.call')) && <Link className="ui-btn" to="/voice"><span aria-hidden="true">☎</span>{translate('Voice assistant')}</Link>}
      </>}
    >
      <form className="ui-section" onSubmit={submit} aria-label={translate('New request')} data-testid="assistant-intake" style={{ padding: 16, display: 'grid', gap: 12 }}>
        <div className="ui-field">
          <label htmlFor="assistant-request">{translate('Request')}</label>
          <textarea
            id="assistant-request"
            ref={inputRef}
            className="ui-textarea"
            value={text}
            placeholder={translate('e.g. “Login button crashes on Android — fix it”, “Check whether the vendor replied”, “Run the tests every Monday”')}
            onChange={(event) => { setText(event.target.value); setResult(null); setChoice(null); }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) submit();
            }}
            rows={3}
          />
        </div>
        <div role="radiogroup" aria-label={translate('Where it goes')} style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--awb-text-secondary)' }}>{translate('Goes to')}</span>
          {targets.map((k) => {
            const inventory = k === 'inventory.lookup';
            const selected = inventory ? !!kind?.startsWith('inventory.') : kind === k;
            const shown: IntakeKind = inventory && kind === 'inventory.reserve' ? 'inventory.reserve' : k;
            return (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={selected}
                className="ui-chip"
                onClick={() => setOverride(inventory && classification.matches.includes('inventory.reserve') ? 'inventory.reserve' : k)}
              >
                {selected && <span aria-hidden="true">✓</span>}
                {KIND_LABEL[shown]()}
                {!INTAKE_CREATES[k] && <small style={{ color: 'var(--awb-text-muted)' }}>({translate('preview')})</small>}
              </button>
            );
          })}
          {text.trim() && !kind && <span className="ui-status" data-tone="wait"><span aria-hidden="true">?</span>{translate('Choose where this goes')}</span>}
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <button type="submit" className="ui-btn ui-btn-primary" disabled={!text.trim() || busy}>
            {busy ? translate('Working…') : kind && !INTAKE_CREATES[kind] ? translate('Show preview') : kind === 'inventory.lookup' ? translate('Check stock') : kind === 'inventory.reserve' ? translate('Reserve') : translate('Create')}
          </button>
          <span style={{ fontSize: 12, color: 'var(--awb-text-muted)' }}>{translate('Ctrl+Enter to send. Payments, sending mail, secrets and moving or using stock are never done from here.')}</span>
        </div>

        {result && (
          <div className="ui-callout" role={result.status === 'failed' || result.status === 'denied' ? 'alert' : 'status'} data-testid="assistant-result" data-status={result.status}
            data-tone={result.status === 'failed' || result.status === 'denied' ? 'fail' : result.status === 'choose' ? 'warn' : 'done'}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <StatusBadge tone={STATUS[result.status].tone} label={STATUS[result.status].label()} />
              {result.workspace !== 'assistant' && <strong>{KIND_LABEL[result.kind]()}</strong>}
              <span style={{ color: 'var(--awb-text-primary)' }}>{result.title}</span>
            </div>
            <p style={{ margin: '6px 0 0' }}>{result.message}</p>
            {result.path && result.status !== 'choose' && (
              <p style={{ margin: '6px 0 0' }}>
                <Link className="ui-link" to={result.path}>{result.status === 'preview' ? translate('Open {0}', { 0: workspaceById(result.workspace)?.title() ?? '' }) : translate('Open it')} →</Link>
              </p>
            )}
            {result.status === 'failed' && pending && (
              <p style={{ margin: '6px 0 0' }}>
                <button type="button" className="ui-btn" onClick={() => void run(pending)} disabled={busy}>{translate('다시 시도')}</button>
              </p>
            )}
            {choice && pending && (
              <div role="group" aria-label={choice.label} style={{ marginTop: 8, display: 'grid', gap: 6 }}>
                <span style={{ fontWeight: 700, color: 'var(--awb-text-primary)' }}>{choice.label}</span>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {choice.options.map((o) => (
                    <button key={o.id || 'none'} type="button" className="ui-chip" disabled={busy} onClick={() => {
                      if (!choice.step) { void run(pending, o.id); return; }
                      const next = { ...pending, picked: { ...pending.picked, [choice.step]: o.id } };
                      setPending(next);
                      void run(next);
                    }}>
                      {o.name}{o.hint && <small style={{ color: 'var(--awb-text-muted)' }}> · {o.hint}</small>}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </form>

      <div className="ui-grid-2">
        <Section title={translate('Waiting for you')} testId="assistant-waiting">
          <LoadableList value={waiting} retry={reloadWaiting} empty={translate('Nothing waits for your approval.')}>
            {(rows) => rows.map((row) => (
              <RowLink key={row.key} to={row.path} title={row.title} aside={<StatusBadge tone={row.tone} label={row.label} />} meta={<span>{row.where}</span>} />
            ))}
          </LoadableList>
        </Section>
        <Section title={translate('Recent results')} testId="assistant-recent">
          {recent.length === 0 ? (
            <div className="ui-state">{translate('Work you file here shows up with a link to where it went.')}</div>
          ) : (
            <ul className="ui-list">
              {recent.map((r) => (
                <RowLink
                  key={r.key}
                  to={r.path}
                  title={r.title}
                  aside={<StatusBadge tone={STATUS[r.status as IntakeResult['status']]?.tone ?? 'info'} label={STATUS[r.status as IntakeResult['status']]?.label() ?? r.status} />}
                  meta={<><span>{KIND_LABEL[r.kind as IntakeKind]?.() ?? r.kind}</span><span>{relativeTime(r.at)}</span></>}
                />
              ))}
            </ul>
          )}
        </Section>
        {operators.length > 0 && (
          <Section title={translate('Operators')} testId="assistant-operators" note={translate('Say “hey <name>” with voice support on, or open one here.')}>
            <ul className="ui-list">
              {operators.map((op) => (
                <RowLink key={op.id} to={sessionPath('', op.manager_id, op.cli, op.session_id)} state={KEEP_FRAME} title={op.name} meta={<span>{op.title}</span>} />
              ))}
            </ul>
          </Section>
        )}
      </div>
    </WorkspacePage>
  );
}

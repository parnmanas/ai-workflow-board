import { t as translate } from '../i18n/core';
import type { BusinessCompany, BusinessDetail, BusinessTask, BusinessTaskInput } from '../business.types';
import { ticketPath } from '../utils/ticketPath';
import { businessTaskInput, intakeMarker, intakeTitle, ticketInput, type IntakeResult } from './intake';

/**
 * Calls the owning workspace's existing API for an intake request. The API
 * object is injected so tests can stand in for the server. Every failure is
 * reported as a result card; nothing is retried behind the user's back.
 */

export interface IntakeApi {
  createTicket: (accountId: string, data: ReturnType<typeof ticketInput>) => Promise<{ id: string; title: string; account_id?: string; replayed?: boolean }>;
  getBusinessCompany: (id: string) => Promise<BusinessDetail>;
  saveBusinessTask: (companyId: string, taskId: string | null, input: BusinessTaskInput & { revision: number }) => Promise<BusinessTask>;
}

type ApiError = { status?: number; message?: string };

function statusOf(err: unknown): number | undefined {
  return (err as ApiError | null)?.status;
}

function messageOf(err: unknown): string {
  return (err as ApiError | null)?.message || translate('문제가 발생했습니다');
}

export function businessTaskPath(companyId: string, task: Pick<BusinessTask, 'id' | 'stage'>): string {
  return `/business/operations?company=${encodeURIComponent(companyId)}&stage=${encodeURIComponent(task.stage)}&task=${encodeURIComponent(task.id)}`;
}

export async function createDevTicket(
  api: IntakeApi,
  input: { text: string; key: string; accountId: string; project: { id: string; name: string; account_id?: string } | null },
): Promise<IntakeResult> {
  const base = { key: input.key, kind: 'dev.ticket' as const, workspace: 'dev' as const, title: intakeTitle(input.text) };
  const owner = input.project?.account_id || input.accountId;
  try {
    const ticket = await api.createTicket(owner, ticketInput(input.text, input.key, input.project?.id ?? null));
    const where = input.project ? translate('Dev · {0} ticket', { 0: input.project.name }) : translate('Dev · ticket');
    return {
      ...base,
      title: ticket.title || base.title,
      status: ticket.replayed ? 'replayed' : 'created',
      path: ticketPath(owner, ticket.id),
      message: ticket.replayed
        ? translate('{0} already existed from this request; nothing new was created.', { 0: where })
        : translate('Created in {0}.', { 0: where }),
    };
  } catch (err) {
    const status = statusOf(err);
    if (status === 403) return { ...base, status: 'denied', path: null, message: translate('Your role cannot create tickets here. Nothing was created.') };
    if (status === 409) return { ...base, status: 'failed', path: null, message: translate('This request was already used for different work. Start a new request.') };
    return { ...base, status: 'failed', path: null, message: translate('The ticket was not created: {0}. Retrying is safe — it will not make a second ticket.', { 0: messageOf(err) }) };
  }
}

function findByMarker(detail: BusinessDetail, key: string): BusinessTask | null {
  const marker = intakeMarker(key);
  return detail.tasks.find((t) => (t.notes || '').includes(marker)) ?? null;
}

/**
 * Business task through the company's own revision check. A retry first
 * looks for the task this request already made (its marker is in the notes);
 * a stale revision re-reads the company once before trying again.
 */
export async function createBusinessTask(
  api: IntakeApi,
  input: { text: string; key: string; company: Pick<BusinessCompany, 'id' | 'name'> },
  today = new Date(),
): Promise<IntakeResult> {
  const base = { key: input.key, kind: 'business.task' as const, workspace: 'business' as const, title: intakeTitle(input.text) };
  const done = (task: BusinessTask, replayed: boolean): IntakeResult => ({
    ...base,
    title: task.title,
    status: replayed ? 'replayed' : 'created',
    path: businessTaskPath(input.company.id, task),
    message: replayed
      ? translate('This task already existed in {0}; nothing new was created.', { 0: input.company.name })
      : translate('Created as a task in {0}.', { 0: input.company.name }),
  });
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const detail = await api.getBusinessCompany(input.company.id);
      const existing = findByMarker(detail, input.key);
      if (existing) return done(existing, true);
      try {
        const task = await api.saveBusinessTask(input.company.id, null, { ...businessTaskInput(input.text, input.key, today), revision: detail.company.revision });
        return done(task, false);
      } catch (err) {
        if (statusOf(err) === 409 && attempt === 0) continue;
        throw err;
      }
    }
    return { ...base, status: 'failed', path: null, message: translate('The company changed while saving. Try again.') };
  } catch (err) {
    const status = statusOf(err);
    if (status === 403) return { ...base, status: 'denied', path: null, message: translate('Your role cannot add tasks to this company. Nothing was created.') };
    if (status === 404) return { ...base, status: 'failed', path: null, message: translate('That company is not available to you.') };
    return { ...base, status: 'failed', path: null, message: translate('The task was not created: {0}. Retrying is safe — it will not make a second task.', { 0: messageOf(err) }) };
  }
}

import type { WorkspaceId } from '../modes/registry';
import type { BusinessStage, BusinessTaskStatus } from '../business.types';

/**
 * Assistant intake (docs/app-modes.md "비서 접수").
 *
 * One request box files work in the workspace that owns it, through that
 * workspace's existing service. This module is pure: it classifies the text,
 * decides whether there is enough to act, and builds the input for the
 * existing API. It never stores work of its own and never widens a
 * permission — the caller passes `can` and the server checks again.
 *
 * What each kind does:
 *   dev.ticket          → created (POST /api/tickets, TicketService)
 *   business.task       → created (POST /api/business/companies/:id/tasks)
 *   inventory.lookup    → answered, records nothing (GET /api/inventory/lookup,
 *                         InventoryService.lookupStock; account access only)
 *   inventory.reserve   → created (POST /api/inventory/reservations,
 *                         InventoryService.requestReservation; inventory.manage,
 *                         idempotency key = request key) — only when project,
 *                         item and quantity are each settled; never moves stock
 *   automation.schedule → preview only (a schedule needs a runtime target;
 *                         there is no disabled/draft schedule path to reuse)
 */

export type IntakeKind = 'dev.ticket' | 'business.task' | 'inventory.lookup' | 'inventory.reserve' | 'automation.schedule';

export const INTAKE_WORKSPACE: Record<IntakeKind, WorkspaceId> = {
  'dev.ticket': 'dev',
  'business.task': 'business',
  'inventory.lookup': 'inventory',
  'inventory.reserve': 'inventory',
  'automation.schedule': 'automation',
};

/** Kinds that really act (create, or answer from live data). Everything else is a preview. */
export const INTAKE_CREATES: Record<IntakeKind, boolean> = {
  'dev.ticket': true,
  'business.task': true,
  'inventory.lookup': true,
  'inventory.reserve': true,
  'automation.schedule': false,
};

/** The owning screen's own permission — never a wider one. A stock check needs account access only. */
export const INTAKE_PERMISSION: Partial<Record<IntakeKind, string>> = {
  'dev.ticket': 'tickets.create',
  'business.task': 'business.manage',
  'inventory.reserve': 'inventory.manage',
};

const RULES: Array<{ kind: IntakeKind; words: RegExp }> = [
  { kind: 'automation.schedule', words: /(every\s+(day|week|month|monday|tuesday|wednesday|thursday|friday|morning|night)|weekly|daily|nightly|monthly|on a schedule|cron|schedule|매일|매주|매달|매월|정기|주기적|반복|스케줄|아침마다|밤마다)/i },
  { kind: 'inventory.reserve', words: /(reserve|set aside|hold\s+\d|put .* on hold|예약|잡아\s*(둬|놔|줘)|확보해|빼\s*둬|빼놔)/i },
  { kind: 'inventory.lookup', words: /(in stock|stock|inventory|how many .* (left|have)|재고|몇\s*개|수량|남았|남아\s*있)/i },
  { kind: 'business.task', words: /(vendor|supplier|invoice|contract|customer|reply from|follow up with|quote|tax|bank|payroll|거래처|업체|공급사|회신|답장|견적|계약|세금|회계|은행|송장|청구|고객|납품)/i },
  { kind: 'dev.ticket', words: /(bug|crash|error|exception|broken|fix|regression|feature request|stack ?trace|build fail|test fail|버그|오류|에러|깨져|깨짐|안\s*돼|안\s*됨|고쳐|수정해|크래시|티켓|기능 요청|빌드 실패)/i },
];

export interface Classification {
  /** Best match, or null when nothing matched. */
  kind: IntakeKind | null;
  /** Every kind whose words matched, strongest first. */
  matches: IntakeKind[];
  /** More than one workspace matched: ask which one. */
  ambiguous: boolean;
}

export function classifyIntake(text: string): Classification {
  const value = text.trim();
  if (!value) return { kind: null, matches: [], ambiguous: false };
  const matches = RULES.filter((rule) => rule.words.test(value)).map((rule) => rule.kind);
  // A recurring request is a schedule even when it mentions tests or stock.
  if (matches[0] === 'automation.schedule') return { kind: 'automation.schedule', matches, ambiguous: false };
  // Reserving implies stock; a lookup word next to it is not a second target.
  const distinct = matches.filter((k) => !(k === 'inventory.lookup' && matches.includes('inventory.reserve')));
  const workspaces = new Set(distinct.map((k) => INTAKE_WORKSPACE[k]));
  return { kind: distinct[0] ?? null, matches: distinct, ambiguous: workspaces.size > 1 };
}

/** First line, trimmed to a title. */
export function intakeTitle(text: string, max = 120): string {
  const first = text.trim().split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

export interface NamedRecord { id: string; name: string; account_id?: string }

/** Records whose name appears in the text (case-insensitive, whole name). */
export function mentioned<T extends NamedRecord>(text: string, records: T[]): T[] {
  const hay = text.toLowerCase();
  return records.filter((r) => r.name.trim().length >= 2 && hay.includes(r.name.trim().toLowerCase()));
}

export type TargetDecision<T> =
  | { state: 'ready'; target: T | null }
  | { state: 'choose'; reason: 'target' | 'account'; options: T[] };

/**
 * Which project a Dev ticket goes to. Mentioned → that one. One project →
 * it. Projects in more than one account and none named → ask (the account
 * would be a guess). Otherwise ask which project, with "no project" allowed.
 */
export function decideProject<T extends NamedRecord>(text: string, projects: T[], chosenId?: string | null): TargetDecision<T> {
  if (chosenId === '') return { state: 'ready', target: null };
  if (chosenId) {
    const chosen = projects.find((p) => p.id === chosenId);
    return chosen ? { state: 'ready', target: chosen } : { state: 'choose', reason: 'target', options: projects };
  }
  const named = mentioned(text, projects);
  if (named.length === 1) return { state: 'ready', target: named[0] };
  if (named.length > 1) return { state: 'choose', reason: 'target', options: named };
  if (projects.length === 0) return { state: 'ready', target: null };
  if (projects.length === 1) return { state: 'ready', target: projects[0] };
  const accounts = new Set(projects.map((p) => p.account_id || ''));
  return { state: 'choose', reason: accounts.size > 1 ? 'account' : 'target', options: projects };
}

/** Which company a Business task goes to — the same rule, companies are never guessed. */
export function decideCompany<T extends NamedRecord>(text: string, companies: T[], chosenId?: string | null): TargetDecision<T> {
  if (chosenId) {
    const chosen = companies.find((c) => c.id === chosenId);
    return chosen ? { state: 'ready', target: chosen } : { state: 'choose', reason: 'target', options: companies };
  }
  const named = mentioned(text, companies);
  if (named.length === 1) return { state: 'ready', target: named[0] };
  if (named.length > 1) return { state: 'choose', reason: 'target', options: named };
  if (companies.length === 1) return { state: 'ready', target: companies[0] };
  const accounts = new Set(companies.map((c) => c.account_id || ''));
  return { state: 'choose', reason: accounts.size > 1 ? 'account' : 'target', options: companies };
}

export function businessStageFor(text: string): BusinessStage {
  if (/(trademark|상표|브랜드)/i.test(text)) return 'trademark';
  if (/(tax|accounting|bookkeep|세금|회계|장부|결산)/i.test(text)) return 'accounting';
  if (/(bank|계좌|은행|입출금)/i.test(text)) return 'banking';
  if (/(invoice|payment|vendor|supplier|payout|결제|정산|송장|청구|거래처|업체|공급사|납품)/i.test(text)) return 'payments';
  if (/(marketing|campaign|마케팅|캠페인|광고)/i.test(text)) return 'growth';
  if (/(formation|incorporat|llc|ein|설립|법인)/i.test(text)) return 'formation';
  return 'support';
}

export function businessStatusFor(text: string): BusinessTaskStatus {
  return /(reply|respond|answer|waiting|회신|답장|답변|기다)/i.test(text) ? 'waiting' : 'todo';
}

function isoDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** A due date only when the text states one plainly; otherwise none. */
export function dueDateFor(text: string, today = new Date()): string | null {
  const explicit = text.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (explicit) return explicit[1];
  if (/(today|오늘)/i.test(text)) return isoDay(today);
  if (/(tomorrow|내일)/i.test(text)) return isoDay(new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1));
  return null;
}

/** Marker kept on the created record so a retried request finds it instead of creating another. */
export function intakeMarker(key: string): string {
  return `[${key}]`;
}

export function newIntakeKey(random: () => string = defaultRandom): string {
  return `intake:${random()}`;
}

function defaultRandom(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** Ticket create body. The dedupe key makes the server return the same ticket on a retry. */
export function ticketInput(text: string, key: string, projectId: string | null) {
  return {
    title: intakeTitle(text),
    description: `${text.trim()}\n\n— ${intakeMarker(key)} via Assistant`,
    project_id: projectId,
    operational_dedupe_key: key,
  };
}

/** Business task create body (company revision is added by the caller). */
export function businessTaskInput(text: string, key: string, today = new Date()) {
  return {
    title: intakeTitle(text),
    description: text.trim(),
    notes: `${intakeMarker(key)} via Assistant`,
    stage: businessStageFor(text),
    status: businessStatusFor(text),
    due_on: dueDateFor(text, today),
  };
}

/** What a recurring request would become — shown, never created, in this release. */
export function scheduleDraft(text: string): { name: string; cron: string; cadence: string } {
  const name = intakeTitle(text, 80);
  if (/(every\s+day|daily|nightly|매일|밤마다|아침마다)/i.test(text)) return { name, cron: '0 9 * * *', cadence: 'daily' };
  if (/(every\s+month|monthly|매달|매월)/i.test(text)) return { name, cron: '0 9 1 * *', cadence: 'monthly' };
  return { name, cron: '0 9 * * 1', cadence: 'weekly' };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A count on its own ("4", "4개", "4 pcs"); digits inside a name ("M3", "12V") are part of the item. */
const QUANTITY = /(?<![\p{L}\p{N}._-])(\d+)(?:\s*(?:개|ea|pcs|units?)\b|\s*개|(?![\p{L}\p{N}]))/iu;

/**
 * Quantity and item named in a stock request ("모터 4개 예약", "reserve 4 motors"). `exclude` takes names
 * that are not the item — the project a reservation is for — so "reserve 3 motors for Rover" asks for motors.
 */
export function stockRequest(text: string, exclude: string[] = []): { item: string; quantity: number | null } {
  let rest = text;
  for (const name of exclude) if (name.trim().length >= 2) rest = rest.replace(new RegExp(escapeRegExp(name.trim()), 'gi'), ' ');
  const qty = QUANTITY.exec(rest);
  const item = rest
    .replace(new RegExp(QUANTITY.source, 'giu'), ' ')
    .replace(/(reserve|set aside|hold|check|how many|in stock|stock|inventory|please|예약|잡아\s*(둬|놔|줘)?|확보해?|재고|확인|해\s*줘|해줘|좀|몇\s*개|몇|수량|남았(어|나)?|있(어|나)\??)/gi, ' ')
    .replace(/\b(for|to|the|a|an|of|do|we|have|are|is|there|left|any)\b/gi, ' ')
    .replace(/프로젝트(용으로|용|에서|에|로|으로)?/g, ' ')
    .replace(/[?.!,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { item, quantity: qty ? Number(qty[1]) : null };
}

const PARTICLE = /(용으로|으로|에서|에게|용|을|를|은|는|이|가|도|에|로)$/;

/**
 * What to search for, most specific first: the whole phrase, then its words (longest first) without a Korean
 * particle or an English plural "s". Inventory search matches a substring, so "motor" finds "Motor 12V".
 */
export function stockQueries(phrase: string, max = 4): string[] {
  const whole = phrase.trim();
  if (!whole) return [];
  const out = [whole];
  const add = (value: string) => { if (value.length >= 2 && !out.some((o) => o.toLowerCase() === value.toLowerCase())) out.push(value); };
  const words = whole.split(/\s+/).map((w) => w.replace(PARTICLE, '')).sort((a, b) => b.length - a.length);
  for (const word of words) {
    add(word);
    if (/[a-z]{3,}s$/i.test(word) && !/ss$/i.test(word)) add(word.slice(0, -1));
  }
  return out.slice(0, max);
}

export interface StockCandidate { item_id: string; name: string; sku: string; model: string }

/**
 * Which item a reservation is for. A chosen one → it. One match → it. Several → the one whose name, SKU or
 * model is exactly the phrase, otherwise ask. Never picks among look-alikes.
 */
export function decideStockItem<T extends StockCandidate>(phrase: string, matches: T[], chosenId?: string | null): TargetDecision<T> {
  if (chosenId) {
    const chosen = matches.find((m) => m.item_id === chosenId);
    return chosen ? { state: 'ready', target: chosen } : { state: 'choose', reason: 'target', options: matches };
  }
  if (matches.length === 1) return { state: 'ready', target: matches[0] };
  const wanted = phrase.trim().toLowerCase();
  const exact = matches.filter((m) => [m.name, m.sku, m.model].some((v) => !!v && v.trim().toLowerCase() === wanted));
  if (exact.length === 1) return { state: 'ready', target: exact[0] };
  return { state: 'choose', reason: 'target', options: matches };
}

/** Reservation create body. The request key is the idempotency key, so a retry returns the same reservation. */
export function reservationInput(text: string, key: string, target: { projectId: string; itemId: string; quantity: number }) {
  return {
    project_id: target.projectId,
    item_id: target.itemId,
    quantity: target.quantity,
    note: `${intakeTitle(text, 300)}\n— ${intakeMarker(key)} via Assistant`,
  };
}

/** `answered`: a read-only request (stock check) was answered from live data; nothing was recorded. */
export type IntakeStatus = 'created' | 'replayed' | 'answered' | 'preview' | 'choose' | 'denied' | 'failed';

export interface IntakeResult {
  key: string;
  kind: IntakeKind;
  workspace: WorkspaceId;
  status: IntakeStatus;
  title: string;
  /** Owning screen of the created record (or the screen to finish a preview in). */
  path: string | null;
  message: string;
}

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

/**
 * Units that make a number a COUNT ("3개", "2 pcs", "4 sets"). Korean counters may be followed directly by a
 * particle or verb ("4개예약", "3개만"); English ones need a word boundary.
 */
// "개월" is a duration; other counters must end the word or take a particle/verb ("3대를", "2장만", "3통 예약"),
// so "3 장비" or "5 줄자" keep their number in the item.
const COUNT_UNIT_KO = '(?:개(?!월)|(?:세트|셋트|묶음|박스|대|쌍|롤|장|줄|벌|통|팩|봉)(?=$|[^가-힣]|을|를|이|가|만|씩|은|는|도|짜리|정도|예약|잡아|확보|빼|좀))';
const COUNT_UNIT_EN = '(?:pieces|piece|pcs|pc|ea|units|unit|sets|set|packs|pack|boxes|box)';
/**
 * Units that make a number part of the item's SPECIFICATION, never its count: size, voltage, current, power,
 * frequency, weight… ("220 mm", "5 V", "12V", "2.5 A", "8 mm 파이"). "in"/"n" are left out on purpose — they
 * read as words in English requests.
 */
const SPEC_UNIT = '(?:mm|cm|km|µm|um|nm|m|inches|inch|ft|vac|vdc|kv|mv|v|mah|ah|wh|ma|a|kw|mw|w|kω|ω|ohms|ohm|ghz|mhz|khz|hz|rpm|kgf|kg|mg|g|lbs|lb|oz|mp|bit|kb|mb|gb|tb|t|미리|밀리|센치|센티|미터|파이|볼트|와트|암페어|킬로|그램)';
const KO_NUMERAL: Record<string, number> = { 한: 1, 두: 2, 세: 3, 네: 4, 다섯: 5, 여섯: 6, 일곱: 7, 여덟: 8, 아홉: 9, 열: 10 };
const COUNT_AFTER = new RegExp(`^(\\s*)(${COUNT_UNIT_KO}|${COUNT_UNIT_EN}(?![\\p{L}\\p{N}]))`, 'iu');
const SPEC_AFTER = new RegExp(`^\\s*(?:${SPEC_UNIT}(?![\\p{L}\\p{N}])|["%°])`, 'iu');
/** English request verbs whose bare number is the count: "reserve 3 motors", "hold 2 12V fans". */
const COUNT_VERB_BEFORE = /\b(?:reserve|hold|book|set\s+aside|put\s+aside|keep|grab|need)\s+$/i;

type QuantityState = 'ok' | 'missing' | 'ambiguous';

export interface StockRequest {
  /** What to search for. Model numbers, sizes and voltages stay in it ("MGN9H 220 mm 레일"). */
  item: string;
  /** The count to reserve — only when exactly one count was stated. */
  quantity: number | null;
  /** `missing`: no count; `ambiguous`: several different counts, or a bare number that may or may not be one. */
  quantityState: QuantityState;
  /** Numbers that could be the count, for the confirmation question. Empty when settled or missing. */
  candidates: number[];
}

interface CountSpan { value: number; start: number; end: number; strong: boolean }

/**
 * Finds the numbers that could be a count. A number glued to letters or a hyphen ("M3", "B87", "28BYJ-48",
 * "12V"), or followed by a size/electrical unit ("220 mm", "5 V") belongs to the item. A number followed by a
 * counter ("3개", "2 pcs") or right after an English request verb ("reserve 3 motors") is a strong count. Any
 * other free-standing number is a weak candidate: never used without asking.
 */
function countSpans(text: string): CountSpan[] {
  const spans: CountSpan[] = [];
  const digits = /\d+(?:\.\d+)?/g;
  for (let m = digits.exec(text); m; m = digits.exec(text)) {
    const start = m.index;
    const end = start + m[0].length;
    const before = text.slice(0, start);
    const after = text.slice(end);
    if (/[\p{L}\p{N}._\-/#×x]$/u.test(before) && !/(?:^|\s)[×x]$/u.test(before)) continue; // inside a model or code
    if (/^[.\-/]\d/.test(after)) continue;
    const isInteger = !m[0].includes('.');
    const count = COUNT_AFTER.exec(after);
    if (count) {
      if (isInteger) spans.push({ value: Number(m[0]), start, end: end + count[0].length, strong: true });
      continue;
    }
    if (SPEC_AFTER.test(after)) continue; // 220 mm, 5 V, 12%
    if (/^[\p{L}]/u.test(after)) continue; // glued to a word that is not a counter: part of a name
    if (!isInteger) continue;
    const verbAdjacent = COUNT_VERB_BEFORE.test(before) && /^\s+[\p{L}\p{N}]/u.test(after);
    spans.push({ value: Number(m[0]), start, end, strong: verbAdjacent });
  }
  const numerals = new RegExp(`(?<![\\p{L}])(${Object.keys(KO_NUMERAL).sort((a, b) => b.length - a.length).join('|')})\\s*${COUNT_UNIT_KO}`, 'gu');
  for (let m = numerals.exec(text); m; m = numerals.exec(text)) {
    spans.push({ value: KO_NUMERAL[m[1]], start: m.index, end: m.index + m[0].length, strong: true });
  }
  return spans.sort((a, b) => a.start - b.start);
}

/**
 * Quantity and item named in a stock request ("모터 4개 예약", "reserve 4 motors"). `exclude` takes names
 * that are not the item — the project a reservation is for — so "reserve 3 motors for Rover" asks for motors.
 *
 * The count is taken only when it is unmistakable: exactly one stated count (repeats of the same number are
 * one). A model number, size or voltage is never the count ("28BYJ-48 5 V B87 모터 3개" → 3,
 * "MGN9H 220 mm 레일 잡아줘" → no count). Two different counts, or only a bare number, ask instead.
 */
export function stockRequest(text: string, exclude: string[] = []): StockRequest {
  let rest = text;
  for (const name of exclude) if (name.trim().length >= 2) rest = rest.replace(new RegExp(escapeRegExp(name.trim()), 'gi'), ' ');
  const spans = countSpans(rest);
  const strong = spans.filter((s) => s.strong);
  const weak = spans.filter((s) => !s.strong);
  const distinct = (list: CountSpan[]) => [...new Set(list.map((s) => s.value))];
  let quantity: number | null = null;
  let quantityState: QuantityState = 'missing';
  let candidates: number[] = [];
  let removed: CountSpan[] = [];
  if (strong.length) {
    const values = distinct(strong);
    if (values.length === 1 && values[0] > 0) {
      quantity = values[0];
      quantityState = 'ok';
      removed = strong;
    } else if (values.length === 1) {
      removed = strong; // "0개": not a count to reserve — ask how many
    } else {
      quantityState = 'ambiguous';
      candidates = values;
      removed = strong;
    }
  } else if (weak.length) {
    // "모터 3 잡아줘", "MGN9H 220 레일 잡아줘": maybe a count, maybe a size. Ask; keep it in the item.
    quantityState = 'ambiguous';
    candidates = distinct(weak);
  }
  let itemText = rest;
  for (const span of [...removed].sort((a, b) => b.start - a.start)) itemText = `${itemText.slice(0, span.start)} ${itemText.slice(span.end)}`;
  const item = itemText
    .replace(/(reserve|set aside|put aside|hold|book|check|how many|in stock|stock|inventory|please|예약|잡아\s*(둬|놔|줘)?|확보해?|재고|확인|해\s*줘|해줘|좀|몇\s*개|몇|수량|남았(어|나)?|있(어|나)\??)/gi, ' ')
    .replace(/(?<!\d\s?)\b(for|to|the|a|an|of|do|we|have|are|is|there|left|any)\b/gi, ' ') // "2.5 A" keeps its unit
    .replace(/프로젝트(용으로|용|에서|에|로|으로)?/g, ' ')
    .replace(/[?!,]|(?<!\d)\.|\.(?!\d)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { item, quantity, quantityState, candidates };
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

// ─── Size / spec check ────────────────────────────────────────────────────────
// Inventory search matches a substring, and findStock falls back to single words, so "MGN9H 220 mm 레일" can
// find only "MGN9H 150 mm 레일" through "MGN9H". Before an item is picked without asking, every size, model
// and word of the request must be on it; a different value of the same unit (150 mm for 220 mm) rules it out.

/** Unit spellings → one canonical unit, so "220 미리" and "220mm" compare equal. */
const UNIT_CANON: Record<string, string> = {
  미리: 'mm', 밀리: 'mm', 센치: 'cm', 센티: 'cm', 미터: 'm', 볼트: 'v', vdc: 'v', 와트: 'w', 암페어: 'a', 그램: 'g',
  inches: 'in', inch: 'in', ohms: 'ohm', 'ω': 'ohm', 'kω': 'kohm', lbs: 'lb', um: 'µm',
};
const MEASURE = new RegExp(`(?<![\\p{L}\\d.])(\\d+(?:\\.\\d+)?)\\s*(${SPEC_UNIT})(?![a-z\\d])`, 'giu');

export interface StockMeasure { value: number; unit: string; text: string }

function measuresIn(text: string): { measures: StockMeasure[]; rest: string } {
  const measures: StockMeasure[] = [];
  // NFKC turns the micro sign into Greek mu; SPEC_UNIT spells µm with the micro sign.
  const rest = text.normalize('NFKC').replace(/μ/g, 'µ').toLowerCase().replace(MEASURE, (whole, value: string, unit: string) => {
    const canon = UNIT_CANON[unit] ?? unit;
    measures.push({ value: Number(value), unit: canon, text: `${value} ${canon}` });
    return ' ';
  });
  return { measures, rest };
}

/** Letters, digits and Hangul only — "28BYJ-48" and "28byj48" compare equal. */
const squash = (text: string) => text.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '');

/** The words of a request that the item must carry (particle and English plural removed). */
function requestWords(rest: string): string[] {
  return rest.split(/\s+/)
    .map((w) => w.replace(PARTICLE, ''))
    .map((w) => (/^[a-z]{3,}s$/i.test(w) && !/ss$/i.test(w) ? w.slice(0, -1) : w))
    // A bare number keeps its decimal point; anything else is compared squashed.
    .map((w) => (/^\d+(?:\.\d+)?$/.test(w.replace(/[^\d.]+$/, '')) && /^\d/.test(w) ? w.replace(/[^\d.]+$/, '') : squash(w)))
    .filter(Boolean);
}

/** `value` appears in `label` as a number of its own (not part of 1220 or 22.05). */
const hasNumber = (label: string, value: string) => new RegExp(`(?<![\\d.])${value.replace('.', '\\.')}(?!\\d|\\.\\d)`).test(label);

export type StockSpecFit = 'fits' | 'unconfirmed' | 'conflicts';

/**
 * How an item relates to the requested phrase. `fits`: every size, model and word is on it. `conflicts`: it
 * has a different value for a requested unit (150 mm for 220 mm). `unconfirmed`: something requested is not
 * on it, so it may or may not be the one.
 */
export function stockSpecFit(requested: string, item: StockCandidate): { fit: StockSpecFit; conflicts: string[] } {
  const want = measuresIn(requested);
  const words = requestWords(want.rest);
  const label = [item.name, item.sku, item.model].filter(Boolean).join(' ');
  const have = measuresIn(label);
  const haystack = squash(label);
  const conflicts: string[] = [];
  let unconfirmed = false;
  for (const m of want.measures) {
    const sameUnit = have.measures.filter((h) => h.unit === m.unit);
    if (sameUnit.some((h) => h.value === m.value)) continue;
    if (sameUnit.length > 0) { conflicts.push(m.text); continue; }
    // A size written into a SKU without its unit ("RAIL-MGN9H-220") still counts.
    if (hasNumber(label, String(m.value))) continue;
    unconfirmed = true;
  }
  for (const word of words) {
    if (/^\d+(?:\.\d+)?$/.test(word)) {
      if (!hasNumber(label, word)) unconfirmed = true;
    } else if (!haystack.includes(word)) {
      unconfirmed = true;
    }
  }
  return { fit: conflicts.length ? 'conflicts' : unconfirmed ? 'unconfirmed' : 'fits', conflicts };
}

export type StockDecision<T> =
  | { state: 'ready'; target: T }
  /** `unconfirmed`: nothing carries everything that was asked for; these might be it, so the user picks. */
  | { state: 'choose'; reason: 'target' | 'unconfirmed'; options: T[] }
  /** Every match has a different size or spec than requested — nothing to offer, nothing is reserved. */
  | { state: 'mismatch'; options: T[]; conflicts: string[] };

/**
 * Which item a reservation is for. A chosen one → it. Otherwise only items that carry every size, model and
 * word of the request (`requested`, the whole item phrase) are picked without asking: one → it; several → the
 * one whose name, SKU or model is exactly the search phrase, otherwise ask. Items missing part of the request
 * are offered as a choice; items with a different size (150 mm for 220 mm) are never picked or offered.
 * Never picks among look-alikes.
 */
export function decideStockItem<T extends StockCandidate>(phrase: string, matches: T[], chosenId?: string | null, requested: string = phrase): StockDecision<T> {
  if (chosenId) {
    const chosen = matches.find((m) => m.item_id === chosenId);
    return chosen ? { state: 'ready', target: chosen } : { state: 'choose', reason: 'target', options: matches };
  }
  const checked = matches.map((m) => ({ item: m, ...stockSpecFit(requested, m) }));
  const fits = checked.filter((c) => c.fit === 'fits').map((c) => c.item);
  if (fits.length === 1) return { state: 'ready', target: fits[0] };
  if (fits.length > 1) {
    const wanted = phrase.trim().toLowerCase();
    const exact = fits.filter((m) => [m.name, m.sku, m.model].some((v) => !!v && v.trim().toLowerCase() === wanted));
    if (exact.length === 1) return { state: 'ready', target: exact[0] };
    return { state: 'choose', reason: 'target', options: fits };
  }
  const unconfirmed = checked.filter((c) => c.fit === 'unconfirmed').map((c) => c.item);
  if (unconfirmed.length) return { state: 'choose', reason: 'unconfirmed', options: unconfirmed };
  return { state: 'mismatch', options: matches, conflicts: [...new Set(checked.flatMap((c) => c.conflicts))] };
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

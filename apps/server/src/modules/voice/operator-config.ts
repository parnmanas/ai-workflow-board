import { createHash, randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';

/**
 * Operators — 사이트를 관리하는 에이전트들(docs/voice-operator.md "Operator").
 *
 * 하나하나의 실체는 **고정(pin)된 Agent Session** 이다: 운영자가 Runtime Host · CLI 를 골라 세션을 띄우고
 * (agent-manager 가 실행한다) 그 세션에 이름을 붙여 operator 로 등록한다. 여기에는 세션의 주소와 이름만
 * 둔다 — 세션 내용은 AWB 가 저장하지 않는다는 Agent Session 의 원칙 그대로다.
 *
 * 이름은 부르는 말(웨이크워드)이다: "헤이 자비스" 하고 부르면 그 operator 가 깨어난다. 음성 인식이 이름을
 * 다른 철자로 적을 수 있어서(`Jarvis` 를 `자비스` 로) 별칭을 함께 둔다. 이름과 별칭은 operator 끼리
 * 겹칠 수 없다 — 누구를 불렀는지 모호해지므로.
 *
 * 저장은 SystemSettings 한 행(`operator.sessions`, JSON 배열). Admin Settings 의 정의 목록에는 넣지
 * 않는다 — 운영자가 손으로 고칠 값이 아니라 세션 화면·Voice 화면이 쓰는 값이다. 한 개만 두던 시절의
 * `operator.session` 은 처음 읽을 때 목록으로 옮긴다.
 */

export const OPERATORS_SETTING_KEY = 'operator.sessions';
export const LEGACY_OPERATOR_SETTING_KEY = 'operator.session';
export const MAX_OPERATORS = 12;
export const MAX_OPERATOR_ALIASES = 8;
const MAX_NAME_CHARS = 32;
/** 프로젝트 점검 주기(시간) — 기본 하루. */
export const PROJECT_CHECK_DEFAULT_HOURS = 24;
export const PROJECT_CHECK_MIN_HOURS = 1;
export const PROJECT_CHECK_MAX_HOURS = 24 * 30;

export interface OperatorEntry {
  id: string;
  /** 부르는 이름 — "헤이 <name>". */
  name: string;
  /** 음성 인식이 이름을 적을 수 있는 다른 철자들. */
  aliases: string[];
  manager_id: string;
  cli: string;
  session_id: string;
  cwd: string;
  title: string;
  /**
   * 이 세션을 다루던 계정 — 서버가 대신 프롬프트를 보낼 때(작업 보고) 그 계정의 CLI 설정
   * (credential 바인딩·기억된 설정)으로 세션을 연다. 등록 때 화면의 계정로 정해진다.
   */
  account_id: string;
  /** 사용자가 이 operator 와 마지막으로 대화한 시각 — 보고를 받을 operator 를 고르는 데 쓴다(같은 호스트가 없을 때). */
  last_conversation_at: string;
  /**
   * 이 계정의 세션 점검 전담 — 정시·매니저 시작 점검을 이 operator 하나가 계정의 모든 호스트에 대해 한다
   * (docs/voice-operator.md "호스트 세션 정기 점검"). 계정마다 하나. 작업 보고는 다른 operator 가 받는다.
   */
  session_checker: boolean;
  /**
   * 이 계정의 프로젝트 점검 전담 — `project_check_interval_hours` 마다 계정의 모든 호스트에서 끝나지 않은 git 상태를
   * 모아 이 operator 가 보고받고 사용자에게 알린다(docs/project-check.md). 계정마다 하나.
   */
  project_checker: boolean;
  /** 프로젝트 점검 주기(시간). */
  project_check_interval_hours: number;
  created_at: string;
  created_by: string;
  updated_at: string;
}

function str(v: unknown, max = 512): string {
  return typeof v === 'string' ? v.trim().slice(0, max) : '';
}

/**
 * 이름 비교 키 — 대소문자·공백·문장부호를 무시한다("Jarvis" = "jarvis" = "JAR VIS").
 * 화면의 웨이크워드 매칭(`apps/client/src/voice/wake.logic.ts` `compactKey`)과 같은 규칙이다.
 */
export function operatorNameKey(value: string): string {
  return value.normalize('NFC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '');
}

/** 주기 입력 → 시간 수. 숫자가 아니면 기본값, 범위를 벗어나면 가까운 끝으로. */
export function projectCheckIntervalHours(v: unknown): number {
  const hours = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  if (!Number.isFinite(hours)) return PROJECT_CHECK_DEFAULT_HOURS;
  return Math.min(PROJECT_CHECK_MAX_HOURS, Math.max(PROJECT_CHECK_MIN_HOURS, Math.round(hours)));
}

function parseName(v: unknown): string {
  return str(v, MAX_NAME_CHARS * 2).replace(/\s+/g, ' ').slice(0, MAX_NAME_CHARS);
}

/** 배열이든 쉼표 구분 문자열이든 받는다. 이름과 같은 것·빈 것·중복은 버린다. */
function parseAliases(v: unknown, name: string): string[] {
  const raw = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[,\n]/) : [];
  const seen = new Set<string>([operatorNameKey(name)]);
  const out: string[] = [];
  for (const item of raw) {
    const alias = parseName(item);
    const key = operatorNameKey(alias);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(alias);
    if (out.length >= MAX_OPERATOR_ALIASES) break;
  }
  return out;
}

function sanitizeEntry(raw: any): OperatorEntry | null {
  const name = parseName(raw?.name);
  const entry: OperatorEntry = {
    id: str(raw?.id, 64),
    name,
    aliases: parseAliases(raw?.aliases, name),
    manager_id: str(raw?.manager_id, 128),
    cli: str(raw?.cli, 64),
    session_id: str(raw?.session_id, 256),
    cwd: str(raw?.cwd, 1024),
    title: str(raw?.title, 256),
    account_id: str(raw?.account_id, 128),
    last_conversation_at: str(raw?.last_conversation_at, 64),
    session_checker: raw?.session_checker === true,
    project_checker: raw?.project_checker === true,
    project_check_interval_hours: projectCheckIntervalHours(raw?.project_check_interval_hours),
    created_at: str(raw?.created_at, 64),
    created_by: str(raw?.created_by, 128),
    updated_at: str(raw?.updated_at, 64) || str(raw?.created_at, 64),
  };
  return entry.id && entry.name && entry.manager_id && entry.cli && entry.session_id ? entry : null;
}

export class OperatorInputError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'OperatorInputError';
  }
}

/** 다른 operator 의 이름·별칭과 겹치면 던진다. */
function assertNamesFree(candidate: Pick<OperatorEntry, 'id' | 'name' | 'aliases'>, list: OperatorEntry[]): void {
  const taken = new Map<string, string>();
  for (const op of list) {
    if (op.id === candidate.id) continue;
    for (const n of [op.name, ...op.aliases]) taken.set(operatorNameKey(n), op.name);
  }
  for (const n of [candidate.name, ...candidate.aliases]) {
    const owner = taken.get(operatorNameKey(n));
    if (owner) {
      throw new OperatorInputError(409, 'operator_name_taken', `"${n}" is already used by the operator "${owner}" — each name and alias must call exactly one operator.`);
    }
  }
}

/** 등록 요청 → 새 항목. 같은 세션이 이미 operator 거나 이름이 겹치면 던진다. */
export function createOperatorEntry(body: any, createdBy: string, list: OperatorEntry[], now: Date = new Date()): OperatorEntry {
  const name = parseName(body?.name);
  if (!operatorNameKey(name)) throw new OperatorInputError(400, 'operator_name_required', 'Give the operator a name — it is what you call to wake it.');
  const manager_id = str(body?.manager_id, 128);
  const cli = str(body?.cli, 64);
  const session_id = str(body?.session_id, 256);
  if (!manager_id || !cli || !session_id) {
    throw new OperatorInputError(400, 'operator_session_required', 'manager_id, cli and session_id are required.');
  }
  const same = list.find((op) => op.manager_id === manager_id && op.cli === cli && op.session_id === session_id);
  if (same) throw new OperatorInputError(409, 'operator_session_taken', `This session is already the operator "${same.name}".`);
  if (list.length >= MAX_OPERATORS) throw new OperatorInputError(409, 'operator_limit', `At most ${MAX_OPERATORS} operators.`);
  const at = now.toISOString();
  const entry: OperatorEntry = {
    id: randomUUID(),
    name,
    aliases: parseAliases(body?.aliases, name),
    manager_id,
    cli,
    session_id,
    cwd: str(body?.cwd, 1024),
    title: str(body?.title, 256),
    account_id: str(body?.account_id, 128),
    last_conversation_at: '',
    session_checker: body?.session_checker === true,
    project_checker: body?.project_checker === true,
    project_check_interval_hours: projectCheckIntervalHours(body?.project_check_interval_hours),
    created_at: at,
    created_by: createdBy,
    updated_at: at,
  };
  assertNamesFree(entry, list);
  return entry;
}

/** 이름·별칭·제목·점검 전담(세션 · 프로젝트)과 프로젝트 점검 주기만 바꾼다. 세션 주소는 바꾸지 않는다 — 다른 세션이면 새로 등록한다. */
export function patchOperatorEntry(current: OperatorEntry, body: any, list: OperatorEntry[], now: Date = new Date()): OperatorEntry {
  const name = body?.name !== undefined ? parseName(body.name) : current.name;
  if (!operatorNameKey(name)) throw new OperatorInputError(400, 'operator_name_required', 'Give the operator a name — it is what you call to wake it.');
  const next: OperatorEntry = {
    ...current,
    name,
    aliases: parseAliases(body?.aliases !== undefined ? body.aliases : current.aliases, name),
    title: body?.title !== undefined ? str(body.title, 256) : current.title,
    session_checker: typeof body?.session_checker === 'boolean' ? body.session_checker : current.session_checker,
    project_checker: typeof body?.project_checker === 'boolean' ? body.project_checker : current.project_checker,
    project_check_interval_hours: body?.project_check_interval_hours !== undefined
      ? projectCheckIntervalHours(body.project_check_interval_hours) : current.project_check_interval_hours,
    updated_at: now.toISOString(),
  };
  assertNamesFree(next, list);
  return next;
}

/**
 * `saved` 를 목록에 넣는다(같은 id 는 바꾸고, 없으면 덧붙인다). 세션 점검 전담과 프로젝트 점검 전담은 각각 계정마다
 * 하나라 `saved` 가 맡으면 같은 계정의 다른 operator 는 그 역할을 내려놓는다. 한 operator 가 둘 다 맡을 수는 있다.
 */
export function putOperatorEntry(list: OperatorEntry[], saved: OperatorEntry): OperatorEntry[] {
  const next = list.some(op => op.id === saved.id) ? list.map(op => (op.id === saved.id ? saved : op)) : [...list, saved];
  if (!saved.session_checker && !saved.project_checker) return next;
  return next.map((op) => {
    if (op.id === saved.id || op.account_id !== saved.account_id) return op;
    const session_checker = op.session_checker && !saved.session_checker;
    const project_checker = op.project_checker && !saved.project_checker;
    return session_checker === op.session_checker && project_checker === op.project_checker
      ? op : { ...op, session_checker, project_checker, updated_at: saved.updated_at };
  });
}

/** 이 계정의 세션 점검 전담 operator. */
export function sessionCheckerOf(list: readonly OperatorEntry[], accountId: string): OperatorEntry | undefined {
  return list.find(op => op.session_checker && op.account_id === accountId);
}

/** 이 계정의 프로젝트 점검 전담 operator. */
export function projectCheckerOf(list: readonly OperatorEntry[], accountId: string): OperatorEntry | undefined {
  return list.find(op => op.project_checker && op.account_id === accountId);
}

// ─── 저장 ─────────────────────────────────────────────────────────────────

async function readSetting(dataSource: DataSource, key: string): Promise<any> {
  return dataSource.getRepository('SystemSetting').findOne({ where: { key } });
}

/** 한 개만 두던 시절의 값 → 목록의 한 항목. id 는 세션 주소에서 정해진다(두 번 옮겨도 같다). */
function fromLegacy(raw: string): OperatorEntry | null {
  try {
    const old = JSON.parse(raw);
    if (!old?.manager_id || !old?.cli || !old?.session_id) return null;
    const id = `op-${createHash('sha256').update(`${old.manager_id}/${old.cli}/${old.session_id}`).digest('hex').slice(0, 24)}`;
    return sanitizeEntry({
      ...old,
      id,
      name: 'Operator',
      aliases: ['오퍼레이터'],
      created_at: old.pinned_at,
      created_by: old.pinned_by,
    });
  } catch {
    return null;
  }
}

export async function readOperators(dataSource: DataSource): Promise<OperatorEntry[]> {
  const row: any = await readSetting(dataSource, OPERATORS_SETTING_KEY);
  if (row) {
    try {
      const parsed = JSON.parse(row.value || '[]');
      return Array.isArray(parsed) ? parsed.map(sanitizeEntry).filter((e): e is OperatorEntry => !!e) : [];
    } catch {
      return [];
    }
  }
  const legacy: any = await readSetting(dataSource, LEGACY_OPERATOR_SETTING_KEY);
  const migrated = legacy?.value ? fromLegacy(legacy.value) : null;
  if (!legacy) return [];
  await writeOperators(dataSource, migrated ? [migrated] : []);
  return migrated ? [migrated] : [];
}

export async function writeOperators(dataSource: DataSource, list: OperatorEntry[]): Promise<void> {
  invalidateOperatorCache();
  const repo = dataSource.getRepository('SystemSetting');
  const value = JSON.stringify(list);
  const existing: any = await readSetting(dataSource, OPERATORS_SETTING_KEY);
  if (existing) {
    existing.value = value;
    await repo.save(existing);
  } else {
    await repo.save(repo.create({ key: OPERATORS_SETTING_KEY, value }));
  }
  // 옛 단일 값은 옮겨진 뒤 남기지 않는다 — 두 곳에 있으면 어느 쪽이 맞는지 다시 물어야 한다.
  const legacy: any = await readSetting(dataSource, LEGACY_OPERATOR_SETTING_KEY);
  if (legacy) await repo.remove(legacy);
}

let writeChain: Promise<unknown> = Promise.resolve();

/**
 * 읽고-고치고-쓰기를 한 줄로 세운다 — 두 등록이 겹쳐 한쪽이 다른 쪽을 덮어쓰지 않게(한 프로세스 안).
 * `fn` 이 던지면 아무것도 쓰지 않는다.
 */
export function updateOperators<T>(dataSource: DataSource, fn: (list: OperatorEntry[]) => { next: OperatorEntry[]; result: T }): Promise<T> {
  const run = writeChain.then(async () => {
    const { next, result } = fn(await readOperators(dataSource));
    await writeOperators(dataSource, next);
    return result;
  });
  writeChain = run.catch(() => undefined);
  return run;
}

const OPERATOR_CACHE_MS = 5_000;
let operatorCache: { at: number; value: OperatorEntry[] } | null = null;

export function invalidateOperatorCache(): void {
  operatorCache = null;
}

/** MCP 요청마다·전사마다 읽으므로 잠깐 캐시한다. 쓰기는 캐시를 곧바로 버린다. */
export async function cachedOperators(dataSource: DataSource): Promise<OperatorEntry[]> {
  const now = Date.now();
  if (operatorCache && now - operatorCache.at < OPERATOR_CACHE_MS) return operatorCache.value;
  const value = await readOperators(dataSource);
  operatorCache = { at: now, value };
  return value;
}

/**
 * 사용자가 operator 와 대화했다 — 보고 받을 operator 를 고를 때 "가장 최근에 대화한" 의 근거다.
 * 턴마다 설정 행을 다시 쓰지 않도록, 저장된 값이 `minGapMs` 보다 최근이면 쓰지 않는다.
 */
export async function touchOperatorConversation(dataSource: DataSource, operatorId: string, at: Date, minGapMs = 60_000): Promise<void> {
  const current = (await cachedOperators(dataSource)).find((op) => op.id === operatorId);
  if (!current) return;
  if (current.last_conversation_at && at.getTime() - Date.parse(current.last_conversation_at) < minGapMs) return;
  await updateOperators(dataSource, (list) => ({
    next: list.map((op) => (op.id === operatorId ? { ...op, last_conversation_at: at.toISOString() } : op)),
    result: undefined,
  }));
}

/** 음성 인식 용어집에 더할 이름들 — 부르는 이름을 엔진이 알아듣게. */
export async function operatorVocabulary(dataSource: DataSource): Promise<string[]> {
  return (await cachedOperators(dataSource)).flatMap((op) => [op.name, ...op.aliases]);
}

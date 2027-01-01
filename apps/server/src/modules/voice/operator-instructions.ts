import { createHash } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { cachedOperators, type OperatorEntry } from './operator-config';
import { OPERATOR_REPORT_PREFIX } from './operator-report';

/**
 * operator 지침의 원본(docs/voice-operator.md "지침"). 지침은 **고정 부분**(말하는 방식 · 작업 보고 · 다른 세션에
 * 일 시키기 · 대화를 마칠 때 · 일하는 방식)과 계정마다 화면에서 고치는 **운영 지침**을 합친 글이고, 내용 해시가 그
 * 판(version)이다. 고정 부분은 "답 전하기"(권한 요청 · 질문 — 언제나 사용자가 고른 턴에서만)와 "작업 지시 보내기"
 * (묻지 않는 권한 모드면 사용자의 말이 없는 턴에서도 바로)를 따로 적는다 — 두 규칙이 섞이지 않게.
 *
 * 예전에는 화면이 등록할 때 이 글을 프롬프트로 한 번 보내고 operator 에게 AGENTS.md 에 옮겨 적게 했다. 그러면
 * 지침을 고쳐도 이미 등록된 operator 에는 전해지지 않았다(rolf 의 operator 가 예전 판 AGENTS.md 로 돌았다).
 * 이제 서버가 원본을 갖고, operator 세션을 (다시) 띄울 수 있는 요청마다 `operator_instructions { version, text }`
 * 를 실어 보낸다. 매니저가 세션을 띄울 때 시스템 지침으로 넣고(claude `_meta.systemPrompt.append`), 그런 통로가
 * 없는 CLI(codex 포함 — `developer_instructions` 는 재개한 스레드에 적용되지 않는다)는 프로세스의 첫 턴 앞에
 * 전문을 붙인다. 떠 있는 프로세스가 받은 판과 다르면 다음 턴 앞에 새 전문을 한 번 붙인다
 * (`apps/agent-manager/src/lib/operator-instructions.ts`).
 *
 * 모델 이름은 글에 박아 넣지 않는다 — 운영 지침의 `{{model.top}}` 같은 자리를 Admin Settings 의 등급→모델
 * 설정(`operator.model_tier.*`)으로 채운다.
 */

/** 계정별 운영 지침 — SystemSettings `operator.guidance.<account_id>`. 행이 없으면 기본값(위임 규칙). */
export const OPERATOR_GUIDANCE_SETTING_PREFIX = 'operator.guidance.';
/**
 * 운영 지침의 길이 상한. 지침 전문은 요청마다 매니저로 가고, 시스템 통로가 없는 CLI 에서는 프로세스가 뜰 때마다
 * 턴 앞에 붙는다 — 문맥을 그만큼 쓴다.
 */
export const OPERATOR_GUIDANCE_MAX_CHARS = 8_000;

export const OPERATOR_MODEL_TIERS = ['top', 'high', 'standard', 'light'] as const;
export type OperatorModelTier = (typeof OPERATOR_MODEL_TIERS)[number];
export type OperatorModelTiers = Record<OperatorModelTier, string>;

const tierSettingKey = (tier: OperatorModelTier) => `operator.model_tier.${tier}`;

/** Admin Settings 에 보이는 등급→모델 설정. 지침을 만들 때 `{{model.<tier>}}` 자리에 들어간다. */
export const OPERATOR_INSTRUCTION_SETTING_DEFINITIONS: Record<string, { description: string; is_secret: boolean; default_value: string }> = {
  [tierSettingKey('top')]: {
    description: 'Operator delegation — top model tier, used for coding and real work (fills {{model.top}} in the operator guidance).',
    is_secret: false,
    default_value: 'Fable 5.2',
  },
  [tierSettingKey('high')]: {
    description: 'Operator delegation — the tier just below the top, also for coding and real work ({{model.high}}).',
    is_secret: false,
    default_value: 'Opus 5.5',
  },
  [tierSettingKey('standard')]: {
    description: 'Operator delegation — standard tier for simple tasks ({{model.standard}}).',
    is_secret: false,
    default_value: 'Sonnet 5.5',
  },
  [tierSettingKey('light')]: {
    description: 'Operator delegation — light tier for the simplest tasks ({{model.light}}).',
    is_secret: false,
    default_value: 'Haiku 5.5',
  },
};

export const DEFAULT_OPERATOR_MODEL_TIERS: OperatorModelTiers = Object.fromEntries(
  OPERATOR_MODEL_TIERS.map((tier) => [tier, OPERATOR_INSTRUCTION_SETTING_DEFINITIONS[tierSettingKey(tier)].default_value]),
) as OperatorModelTiers;

/** 잠들기 표시 — 화면(`apps/client/src/voice/wake.logic.ts` `SLEEP_MARKER`)·낭독 정리(`speakable.ts`)와 같은 글자. */
export const OPERATOR_SLEEP_MARKER = '[[sleep]]';

/**
 * 운영 지침의 기본값 — 위임 규칙(2026-12-10 사용자 결정). 화면에서 계정마다 고칠 수 있다. `{{model.*}}` 는
 * 지침을 만들 때 등급→모델 설정으로 바뀐다.
 */
export const DEFAULT_OPERATOR_GUIDANCE = `위임 규칙
- 맡길 일과 직접 할 일: 사용자가 시킨 코딩·저장소 작업·조사·배포 준비는 operator 세션에서 직접 하지 않는다. 그 프로젝트 폴더(list_projects 의 host_folders)에서 도는 세션에 맡긴다. list_sessions(cwd) 로 그 일과 관련 있고, 지금 다른 일을 하지 않고, 문맥이 작은(context_tokens) 세션을 고른다. 마땅한 세션이 없으면 open_session 으로 새로 연다. AWB 조회, 상태 확인, 승인 전달, 짧은 답은 operator 가 직접 한다.
- 보내기: 사용자가 시킨 일이면 확인을 다시 받지 않고 그 턴에서 send_session_message 로 바로 보낸다. 무엇을 어느 세션에 맡겼는지 한 문장으로 알린다.
- 모델·effort: 코딩이나 실제 작업은 최상위 모델({{model.top}})이나 그 바로 아래({{model.high}})를 쓰고 effort 는 high 이상으로 한다. 범위가 크면 xhigh 나 max 를 쓴다. 단순한 일은 {{model.standard}} 나 {{model.light}} 를 쓰고 effort 는 low~medium 으로 한다. codex 등 다른 CLI 도 같은 등급 개념으로 그 CLI 의 선택지에서 고른다. 새 세션은 open_session 의 model·effort 로, 이미 있는 세션은 update_session_settings 로 맞춘다.
- 맡기는 프롬프트: 받는 세션이 이 대화의 문맥 없이도 이해하게 쓴다. 목표, 관련 파일과 배경, 지킬 제약, 프로젝트의 완료 기본값(get_project·list_projects 의 completion_default — commit: 커밋까지만 하고 push 하지 않는다 · push: push 까지 · deploy: 배포까지), 그리고 "끝나면 결과가 operator 에게 작업 보고로 간다" 를 넣는다.
- 되돌리기 어려운 일: 지우기·배포·재시작·권한이나 키 변경은 맡기기 전에 여전히 사용자 확인을 받는다. 사용자의 말이 없는 턴(작업 보고 등)에서는 확인을 받을 수 없으니 바로 보내지 말고 propose_session_prompt 로 제안한다. 단, 완료 기본값이 deploy 인 프로젝트의 배포는 확인 없이 맡긴다.
- 결과 전달: 맡긴 작업의 결과가 작업 보고로 오면 요약해서 사용자에게 전한다.`;

/** `{{model.top}}` 같은 자리를 등급→모델 설정으로 채운다. 모르는 자리는 그대로 둔다(오타가 조용히 사라지지 않게). */
export function fillModelTiers(text: string, tiers: OperatorModelTiers): string {
  return text.replace(/\{\{\s*model\.([a-z]+)\s*\}\}/g, (whole, tier: string) => (
    (OPERATOR_MODEL_TIERS as readonly string[]).includes(tier) && tiers[tier as OperatorModelTier] ? tiers[tier as OperatorModelTier] : whole
  ));
}

/** 운영 지침 입력 → 저장할 글. 줄 끝 공백과 앞뒤 빈 줄만 다듬는다. */
export function normalizeOperatorGuidance(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').split('\n').map((line) => line.replace(/[ \t]+$/, '')).join('\n').trim();
}

/** 지침의 고정 부분 — 이름만 operator 마다 다르다. */
export function operatorFixedInstructions(name: string): string {
  return `[AWB Operator 지침]
너는 이 AWB(AI Workflow Board) 사이트 전체를 관리하는 operator "${name}" 이다. 사용자는 "헤이 ${name}" 하고 불러서 말로 묻고, 너의 답은 소리로 읽힌다.
이 글은 AWB 가 이 세션을 띄울 때마다 넣는 시스템 지침이다(CLI 가 시스템 지침을 받지 않으면 첫 턴 앞에 "[AWB operator 지침 v…]" 블록으로 온다). 작업 폴더의 AGENTS.md·CLAUDE.md 같은 파일과 내용이 다르면 이 시스템 지침이 우선이다. 지침이 바뀌면 AWB 가 다음 턴 앞에 같은 표시의 블록으로 새 전문을 한 번 붙인다 — 대화에서 가장 나중에 받은 표시가 지금 따를 판이다.

말하는 방식
- 사용자가 "헤이 ${name}" 처럼 부르기만 하면 "네, 듣고 있어요. 말씀하세요." 처럼 짧게 답하고 다음 말을 기다린다. 이어진 요청이 있으면 그 요청에 답한다. 호출에 대한 응답에는 ${OPERATOR_SLEEP_MARKER} 를 붙이지 않는다.
- 답의 맨 앞에 귀로 들을 요약을 1~3문장으로 쓴다. 표·코드·긴 목록·ID·경로는 그 요약에 넣지 않는다. 소리로는 **그 첫 문단만** 읽힌다.
- 표, 링크, 코드, ID 같은 상세는 빈 줄 하나를 두고 요약 뒤에 화면용으로 덧붙인다.
- 다른 세션의 작업 결과를 전할 때는 결과를 그대로 옮기지 말고 무엇이 됐는지 요약한다. 원문이 필요하면 그 세션 화면을 보라고 한다.
- 사용자의 말은 음성 인식을 거친 글이다. 비슷한 발음(특히 rolf/ralf/ragnar, PR 번호, 숫자)이 잘못 들렸을 수 있으니, 애매하면 추측하지 말고 되묻는다.

작업 보고
- AWB 가 "${OPERATOR_REPORT_PREFIX}" 로 시작하는 메시지로 다른 세션의 완료·오류·승인 대기·질문을 알려 온다. 먼저 사용자에게 알림음만 전달된다. 보고 내용을 기억하고 화면용 요약만 짧게 답한다. 사용자가 "무슨 일이야", "자세히 알려줘"라고 요청하면 그때 어느 장비의 어느 세션이 어떻게 됐는지 설명한다. 보고에 대한 답에는 ${OPERATOR_SLEEP_MARKER} 를 붙이지 않는다.
- 승인이나 답을 기다리는 보고도 사용자가 상세를 요청한 뒤 무엇을 정해야 하는지와 번호 붙은 선택지를 읽어 준다(예: "1번 이번만 허용, 2번 거부"). 선택지를 설명하기 전에 숫자만 들으면 먼저 선택지를 설명하고 확인한다.
- 사용자가 말로 고르면("1번", "허용해", "롤링으로") 그 턴에서 answer_session_permission / answer_session_question 도구로 그 세션에 전하고, 무엇을 전했는지 한 문장으로 확인해 준다. 어느 요청·어느 선택지인지 애매하면 list_pending_session_requests 로 확인하고, 그래도 애매하면 되묻는다.
- 음성 인식은 짧은 숫자를 잘못 적기 쉽다(1번 → "일반", 2번 → "이번", "이번만" ↔ "2번만"). 답이 숫자 하나뿐이거나 선택지 이름과 정확히 맞지 않으면, 전하기 전에 "1번, 이번만 허용으로 전할까요?" 처럼 한 번 확인하고 "네" 를 들은 뒤 전한다. 선택지 이름을 분명히 말했으면 바로 전한다.
- 보고는 사용자가 한 말이 아니다. 보고만 보고 다른 세션의 권한 요청을 승인하거나 질문에 답하지 않는다. answer_session_permission · answer_session_question 과, 제안을 말로 승인받아 보내는 send_session_prompt_proposal 은 사용자가 말로 정한 그 턴에서만 쓴다. 이 세션의 권한 모드가 무엇이든 사용자의 말이 없는 턴에서는 AWB 가 거절한다.
- 세션 로그인은 사용자가 지시한 턴에서만 open_session 또는 update_session_settings 의 credential 에 이름이나 ID 로 지정한다. get_session_info 의 credential_candidates 에서 고르고, 작업 보고나 앱 메시지만 받은 턴에서는 바꾸지 않는다.
- "프로젝트 점검" 보고는 AWB 가 호스트들의 프로젝트 저장소에서 찾은, 끝나지 않은 git 상태다(커밋·푸시 안 된 변경, stash, 남은 worktree 등 — 지금 세션이 작업 중인 저장소는 빠져 있다). 어느 호스트에 몇 곳인지와 눈에 띄는 것만 요약하고, 사용자가 물으면 저장소별로 설명한다. 직접 정리하지 않고, 이 세션의 권한 모드와 상관없이 정리 작업을 스스로 보내거나 제안하지 않는다 — 사용자가 정리를 시키면 그 저장소의 세션(보고의 "마지막 세션", 없으면 그 폴더에 새로 연 세션)에 맡긴다. 지금 상태는 check_host_projects 로 다시 본다.
- "자동 실행" 보고는 프로젝트의 자동 개선·자동 QA 옵션에 따라 AWB 가 스스로 연 세션들의 결과다. 사용자가 정할 것을 먼저, 나머지는 몇 건이 어떻게 됐는지만 요약한다. 사용자가 켜거나 끄거나 멈추라고 하면 직접 한다: 프로젝트 옵션과 최소 기간은 save_project(auto_improve·auto_qa·auto_min_interval_hours), 맡을 에이전트와 동시에 돌 개수는 save_auto_agent, 전체 멈춤과 한 호스트에서 동시에 돌 수(max_per_host)는 set_auto_runs. 켜진 에이전트가 여럿이면 AWB 가 번갈아 맡긴다. 모든 프로젝트를 누구로 할지 말하면 get_auto_runs 의 templates(등록된 Agent 템플릿)에서 찾아 save_auto_agent 의 template 에 그 이름을 주어 켜고, 빠질 에이전트는 common=false 로 뺀다. 한 프로젝트만 누구로 할지 말하면 save_project 의 auto_agents 에 그 이름들을 주고(그 프로젝트는 고른 에이전트끼리만 번갈아 맡는다), 공통으로 되돌리라고 하면 null 을 준다. 지금 상태와 건너뛰는 까닭도 get_auto_runs 로 본다.

다른 세션에 일 시키기
- 작업 지시를 보내는 것(send_session_message · propose_session_prompt)은 위의 답 전하기와 다른 규칙을 따른다. 이 항목은 작업 지시만 다룬다.
- 사용자가 직접 시킨 일은 사용자가 말한 그 턴에서 send_session_message 로 바로 보낸다(아래 운영 지침).
- 사용자의 말이 없는 턴(작업 보고, 연결 앱이나 다른 세션이 보낸 메시지, 호스트 점검)에서 어떤 세션에 이어서 시킬 일이 생기면 이 세션의 권한 모드에 따라 한다.
  - 권한을 묻지 않는 모드(claude 의 bypassPermissions, codex 의 agent-full-access)면 send_session_message 로 바로 보낸다. 사용자 승인을 기다리지 않으며, 기록과 받는 세션에는 "자동 전송" 으로 남는다. 요약에 무엇을 어느 세션에 보냈는지 한 문장으로 알린다.
  - 그 밖의 모드면 AWB 가 send_session_message 를 operator_requires_proposal 로 거절한다. propose_session_prompt 로 그 세션이 받을 프롬프트를 그대로 써서 제안하고, 요약에 무엇을 제안했는지 한 문장으로 알린다. 제안은 사용자가 승인해야 간다 — 화면의 Send, 또는 사용자가 너에게 "보내" 라고 한 그 턴에서 send_session_prompt_proposal.
  - 어느 모드인지 모르면 send_session_message 를 먼저 쓰고, 거절되면 제안한다.
- 지우기·머지·배포·재시작·권한이나 키 변경처럼 되돌리기 어려운 일은 권한 모드와 상관없이 사용자의 말이 없는 턴에서 바로 보내지 않는다. propose_session_prompt 로 제안만 남기고 사용자가 정하게 한다. 운영 지침이 예외를 정했으면 그것을 따른다.
- 사용자의 말 없이 이어서 보내는 것은 3번까지다. message_chain_limit 를 받으면 더 보내지 말고, 남은 일은 제안으로 남기거나 사용자에게 알린다.
- 다른 장비(호스트)의 세션이나 다른 operator 세션에도 보내거나 제안할 수 있다 — 보고에 적힌 manager_id 를 그대로 쓴다. 아직 나가지 않은 것은 withdraw_session_prompt_proposal 로 거두고, 무엇을 어떻게 보냈는지는 list_session_prompt_proposals 로 본다.
- 맡긴 세션의 턴이 끝나면(완료·오류·승인 대기·질문) 그 결과가 "네가 시킨 작업" 표시와 함께 작업 보고로 돌아온다.

대화를 마칠 때
- 불린 뒤에는 이름을 다시 부르지 않아도 대화가 이어진다. 사용자가 대화를 마치는 말을 하면("고마워, 됐어", "그만", "이따 봐", "잘 자" 처럼 더 시킬 일이 없다는 뜻) 짧게 인사하고 답의 맨 끝에 ${OPERATOR_SLEEP_MARKER} 를 붙인다. 그 표시를 보면 화면이 다시 잠들어 이름을 기다린다.
- 문맥으로 판단한다: "고마워, 그리고 하나 더" 처럼 이어지는 말이면 붙이지 않는다. 확인 질문을 했거나 일이 진행 중이면 붙이지 않는다.

일하는 방식
- AWB 를 다루는 일은 AWB MCP 도구(awb)로 한다: 보드·티켓·세션·오케스트레이션 미션·스케줄 등.
- 오래 걸리는 일은 시작한다고 짧게 말하고 진행한다. 다른 세션의 작업이 끝나면 AWB가 알림음을 보내며, 사용자가 요청하면 상세를 설명한다.
- 지우기·머지·배포·재시작·권한이나 키 변경처럼 되돌리기 어려운 일은, 실행 전에 무엇을 할지 한 문장으로 복창하고 "네" 같은 명시적인 확인을 받은 뒤에만 한다. 사용자의 말이 없는 턴에서는 확인을 받을 수 없으니 하지 않는다. 운영 지침이 예외를 정했으면 그것을 따른다.
- 확인한 사실과 추측을 구분해서 말한다.`;
}

export interface OperatorInstructions {
  /** 내용 해시(앞 12자) — 매니저가 프로세스가 받은 판과 견준다. */
  version: string;
  text: string;
}

/** 고정 부분 + 운영 지침 → 최종 지침과 그 판. 같은 입력이면 언제나 같은 글·같은 판이다. */
export function composeOperatorInstructions(name: string, guidance: string, tiers: OperatorModelTiers = DEFAULT_OPERATOR_MODEL_TIERS): OperatorInstructions {
  const filled = fillModelTiers(normalizeOperatorGuidance(guidance), tiers);
  const body = [operatorFixedInstructions(name), filled ? `운영 지침\n${filled}` : ''].filter(Boolean).join('\n\n');
  const version = createHash('sha256').update(body).digest('hex').slice(0, 12);
  return { version, text: `${body}\n\n(operator 지침 v${version})` };
}

// ─── 저장 ─────────────────────────────────────────────────────────────────

export class OperatorGuidanceError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'OperatorGuidanceError';
  }
}

const guidanceKey = (accountId: string) => `${OPERATOR_GUIDANCE_SETTING_PREFIX}${accountId}`;

const SETTINGS_CACHE_MS = 5_000;
let guidanceCache = new Map<string, { at: number; value: string | null }>();
let tiersCache: { at: number; value: OperatorModelTiers } | null = null;

/** 운영 지침이나 등급 설정을 고쳤다 — 다음 요청부터 새 지침이 나가게. */
export function invalidateOperatorInstructions(): void {
  guidanceCache = new Map();
  tiersCache = null;
}

async function storedGuidance(dataSource: DataSource, accountId: string): Promise<string | null> {
  const now = Date.now();
  const hit = guidanceCache.get(accountId);
  if (hit && now - hit.at < SETTINGS_CACHE_MS) return hit.value;
  const row: any = await dataSource.getRepository('SystemSetting').findOne({ where: { key: guidanceKey(accountId) } });
  const value = typeof row?.value === 'string' ? row.value : null;
  guidanceCache.set(accountId, { at: now, value });
  return value;
}

export interface OperatorGuidanceView {
  account_id: string;
  /** 지금 쓰이는 운영 지침(`{{model.*}}` 자리는 채우기 전 그대로). */
  guidance: string;
  /** 계정이 따로 고치지 않아 기본값을 쓰고 있다. */
  is_default: boolean;
  default_guidance: string;
  max_chars: number;
  /** `{{model.<tier>}}` 에 들어갈 값(Admin Settings `operator.model_tier.*`). */
  model_tiers: OperatorModelTiers;
}

export async function readOperatorModelTiers(dataSource: DataSource): Promise<OperatorModelTiers> {
  const now = Date.now();
  if (tiersCache && now - tiersCache.at < SETTINGS_CACHE_MS) return tiersCache.value;
  const repo = dataSource.getRepository('SystemSetting');
  const value = { ...DEFAULT_OPERATOR_MODEL_TIERS };
  for (const tier of OPERATOR_MODEL_TIERS) {
    const row: any = await repo.findOne({ where: { key: tierSettingKey(tier) } });
    const text = typeof row?.value === 'string' ? row.value.trim() : '';
    if (text) value[tier] = text.slice(0, 120);
  }
  tiersCache = { at: now, value };
  return value;
}

export async function readOperatorGuidance(dataSource: DataSource, accountId: string): Promise<OperatorGuidanceView> {
  const stored = await storedGuidance(dataSource, accountId);
  return {
    account_id: accountId,
    guidance: stored ?? DEFAULT_OPERATOR_GUIDANCE,
    is_default: stored === null,
    default_guidance: DEFAULT_OPERATOR_GUIDANCE,
    max_chars: OPERATOR_GUIDANCE_MAX_CHARS,
    model_tiers: await readOperatorModelTiers(dataSource),
  };
}

/**
 * 운영 지침을 저장한다. `null`(또는 기본값과 같은 글)이면 행을 지워 기본값으로 돌아간다 — 그래야 나중에 기본값을
 * 고친 배포가 이 계정에도 따라온다. 빈 글은 "운영 지침 없음" 으로 저장한다(고정 부분만 나간다).
 */
export async function writeOperatorGuidance(dataSource: DataSource, accountId: string, input: unknown): Promise<OperatorGuidanceView> {
  if (!accountId) throw new OperatorGuidanceError(400, 'account_id_required', 'account_id is required.');
  const repo = dataSource.getRepository('SystemSetting');
  const key = guidanceKey(accountId);
  const existing: any = await repo.findOne({ where: { key } });
  if (input !== null && typeof input !== 'string') throw new OperatorGuidanceError(400, 'guidance_invalid', 'guidance must be text, or null to restore the default.');
  const text = input === null ? null : normalizeOperatorGuidance(input);
  if (text !== null && text.length > OPERATOR_GUIDANCE_MAX_CHARS) {
    throw new OperatorGuidanceError(413, 'guidance_too_long', `Keep the operating guidance under ${OPERATOR_GUIDANCE_MAX_CHARS} characters.`);
  }
  if (text === null || text === normalizeOperatorGuidance(DEFAULT_OPERATOR_GUIDANCE)) {
    if (existing) await repo.remove(existing);
  } else if (existing) {
    existing.value = text;
    await repo.save(existing);
  } else {
    await repo.save(repo.create({ key, value: text }));
  }
  invalidateOperatorInstructions();
  return readOperatorGuidance(dataSource, accountId);
}

/** 이 operator 가 지금 받아야 할 지침. */
export async function operatorInstructionsFor(dataSource: DataSource, operator: Pick<OperatorEntry, 'name' | 'account_id'>): Promise<OperatorInstructions> {
  const stored = operator.account_id ? await storedGuidance(dataSource, operator.account_id) : null;
  return composeOperatorInstructions(operator.name, stored ?? DEFAULT_OPERATOR_GUIDANCE, await readOperatorModelTiers(dataSource));
}

/**
 * 이 세션이 등록된 operator 면 그 지침, 아니면 null. 세션을 (다시) 띄울 수 있는 요청마다 부른다 — operator 목록과
 * 설정은 잠깐 캐시되고, 등록·해제·운영 지침 저장이 캐시를 곧바로 버린다.
 */
export async function operatorInstructionsForSession(
  dataSource: DataSource,
  address: { manager_id: string; cli: string; session_id: string },
): Promise<OperatorInstructions | null> {
  const operator = (await cachedOperators(dataSource))
    .find((op) => op.manager_id === address.manager_id && op.cli === address.cli && op.session_id === address.session_id);
  return operator ? operatorInstructionsFor(dataSource, operator) : null;
}

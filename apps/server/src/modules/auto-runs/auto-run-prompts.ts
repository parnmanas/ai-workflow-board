import type { AutoRunKind } from '../../common/auto-run-options';
import type { ProjectCompletion } from '../../common/project-completion';
import type { AnnouncementLanguage } from '../voice/announcement-text';

/**
 * 자동 실행의 세션에 보내는 글(docs/auto-runs.md "세션에 맡기는 일"). 사람이 없는 시간에 도는 일이라, 물어보고 멈추지 않게 하고
 * 하지 않을 것을 분명히 적는다. 순수 함수 — 보내는 일은 AutoRunRunnerService 다.
 */

/** 모든 글의 첫머리. */
export const AUTO_RUN_PROMPT_PREFIX = '[AWB 자동 실행]';

/** 세션이 `finish_auto_run` 으로 남기는 결과. `low_disk` 는 시작하지 않고 끝낸 것이다. */
export const AUTO_RUN_RESULTS = ['committed', 'no_change', 'blocked', 'low_disk'] as const;
export type AutoRunResult = (typeof AUTO_RUN_RESULTS)[number];

export interface PastRun {
  at: Date;
  kind: string;
  status: string;
  outcome: string | null;
  summary: string;
  proposals: readonly string[];
  decisions: readonly string[];
}

export interface AutoRunOrder {
  run_id: string;
  kind: AutoRunKind;
  project: string;
  cwd: string;
  branch: string;
  completion: ProjectCompletion;
  /** `pr` 이면 세션은 프로젝트 폴더가 아니라 매니저가 만든 worktree 에서 돈다. */
  workflow: 'main' | 'pr';
  instructions: string;
  min_free_gb: number;
  past: readonly PastRun[];
}

const PAST_RUNS = 5;
const PAST_SUMMARY_CHARS = 600;
const INSTRUCTIONS_CHARS = 6000;

const KIND_NAME: Record<AnnouncementLanguage, Record<string, string>> = {
  ko: { improve: '자동 개선', qa: '자동 QA', both: '자동 QA·개선' },
  en: { improve: 'Auto improvement', qa: 'Auto QA', both: 'Auto QA and improvement' },
};

export const autoRunKindName = (kind: string, lang: AnnouncementLanguage): string => KIND_NAME[lang][kind] ?? kind;

export const autoRunTitle = (kind: string, project: string, lang: AnnouncementLanguage): string => `${autoRunKindName(kind, lang)} · ${project}`.slice(0, 180);

const RESULT_NAME: Record<AnnouncementLanguage, Record<string, string>> = {
  ko: { committed: '커밋함', no_change: '고칠 것 없음', blocked: '막힘', failed: '실패', stopped: '멈춤' },
  en: { committed: 'committed', no_change: 'nothing to change', blocked: 'blocked', failed: 'failed', stopped: 'stopped' },
};

/** 끝난 실행의 결과 한마디. */
export function autoRunResultName(run: { status: string; outcome: string | null }, lang: AnnouncementLanguage): string {
  const code = run.status === 'done' ? run.outcome ?? 'no_change' : run.status;
  return RESULT_NAME[lang][code] ?? code;
}

export function clipText(text: string, max: number): string {
  const flat = text.trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1).trimEnd()}…`;
}

const WORK: Record<AnnouncementLanguage, Record<'improve' | 'qa', string>> = {
  ko: {
    qa: '프로젝트의 테스트와 QA 시나리오(list_qa_scenarios)를 돌리고, 실제로 실행해 사용자처럼 써 보며 결함을 찾습니다. 찾은 결함은 원인을 고치고 같은 방법으로 다시 확인합니다. 지금 고치기 어려운 것은 재현 방법과 함께 proposals 에 적습니다.',
    improve: '써 보면 차이가 느껴지는 개선을 하나 고릅니다. 사용자가 자주 겪는 불편, 자주 쓰는 흐름, 눈에 띄는 완성도에서 찾습니다. 이름 바꾸기나 주석 정리처럼 써서는 알 수 없는 변경은 고르지 않습니다. 구현한 뒤 실제로 실행해 달라진 것을 확인합니다.',
  },
  en: {
    qa: 'Run the project\'s tests and QA scenarios (list_qa_scenarios), then start the product and use it like a user to find defects. Fix the cause of each defect and check it again the same way. Put what is too hard to fix now in proposals, with the steps to reproduce it.',
    improve: 'Pick one improvement a user would notice when using the product: a common annoyance, a frequent flow, visible polish. Do not pick changes nobody can see by using it, such as renames or comment cleanup. Implement it, then run the product and check the difference.',
  },
};

function completionText(order: AutoRunOrder, lang: AnnouncementLanguage): string {
  const pr = order.workflow === 'pr';
  if (lang === 'ko') {
    if (order.completion === 'commit') return '확인한 뒤 커밋합니다. push 하지 않습니다.';
    const push = pr ? '확인한 뒤 커밋하고, 직접 합치지 말고 pull request 로 올립니다.' : '확인한 뒤 커밋하고 push 합니다.';
    return order.completion === 'deploy' ? `${push} 이어서 프로젝트 문서에 적힌 방법으로 배포하고, 배포된 것을 확인합니다.` : push;
  }
  if (order.completion === 'commit') return 'Check the work, then commit it. Do not push.';
  const push = pr ? 'Check the work, commit it and open a pull request; do not merge it yourself.' : 'Check the work, then commit and push it.';
  return order.completion === 'deploy' ? `${push} Then deploy it the way the project's documents say and confirm that it is live.` : push;
}

function pastText(order: AutoRunOrder, lang: AnnouncementLanguage): string[] {
  const runs = order.past.slice(0, PAST_RUNS);
  if (!runs.length) return [];
  const lines = [lang === 'ko' ? '## 지난 자동 실행' : '## Earlier auto runs'];
  for (const run of runs) {
    lines.push(`- ${run.at.toISOString().slice(0, 10)} ${autoRunKindName(run.kind, lang)}: ${autoRunResultName(run, lang)}${run.summary ? ` — ${clipText(run.summary.replace(/\s+/g, ' '), PAST_SUMMARY_CHARS)}` : ''}`);
    const open = [...run.decisions, ...run.proposals].slice(0, 5);
    if (open.length) lines.push(`  ${lang === 'ko' ? '남긴 제안' : 'Left for the user'}: ${open.map((item) => clipText(item.replace(/\s+/g, ' '), 200)).join(' / ')}`);
  }
  lines.push(lang === 'ko' ? '이미 한 일을 되풀이하지 않습니다. 사용자가 정해야 하는 제안은 정해질 때까지 진행하지 않습니다.'
    : 'Do not repeat work that is already done. Leave proposals that need the user\'s decision until the user decides.');
  return lines;
}

/** 어디서 일하는가. worktree 의 위치와 브랜치는 매니저가 세션에 알려 준다. */
function placeText(order: AutoRunOrder, lang: AnnouncementLanguage): string {
  if (lang === 'ko') {
    return order.workflow === 'pr' ? `기준 브랜치: ${order.branch} · 이 세션을 위해 만든 worktree 에서 일합니다.` : `폴더: ${order.cwd} · 브랜치: ${order.branch}`;
  }
  return order.workflow === 'pr' ? `Base branch: ${order.branch} · You work in the worktree made for this session.` : `Folder: ${order.cwd} · Branch: ${order.branch}`;
}

function syncText({ workflow, branch }: AutoRunOrder, lang: AnnouncementLanguage): string[] {
  if (lang === 'ko') {
    return workflow === 'pr' ? [`- git fetch 후 원격의 ${branch} 가 앞서 있으면 시작하기 전에 git merge --ff-only origin/${branch} 로 맞춥니다.`] : [
      `- 체크아웃된 브랜치가 ${branch} 인지 봅니다. 아니면 바꾸지 말고 blocked 로 끝냅니다.`,
      '- git fetch 후 원격이 앞서 있으면 git pull --ff-only 로 맞춥니다. 갈라져 있으면 합치지 말고 blocked 로 끝냅니다.',
    ];
  }
  return workflow === 'pr' ? [`- Run git fetch, and git merge --ff-only origin/${branch} before you start when the remote ${branch} is ahead.`] : [
    `- Check that ${branch} is checked out. If it is not, do not switch; finish with blocked.`,
    '- Run git fetch, and git pull --ff-only when the remote is ahead. If the branches have diverged, do not merge them; finish with blocked.',
  ];
}

/** 처음 보내는 작업 지시. */
export function composeAutoRunOrder(order: AutoRunOrder, lang: AnnouncementLanguage): string {
  const kinds: Array<'improve' | 'qa'> = order.kind === 'both' ? ['qa', 'improve'] : [order.kind];
  const work = kinds.map((kind) => (kinds.length > 1 ? `${autoRunKindName(kind, lang)}: ` : '') + WORK[lang][kind]);
  const instructions = clipText(order.instructions, INSTRUCTIONS_CHARS);
  const sections: string[][] = lang === 'ko' ? [
    [
      `${AUTO_RUN_PROMPT_PREFIX} ${autoRunKindName(order.kind, lang)} · ${order.project}`,
      '이 프로젝트의 자동 실행 옵션에 따라 AWB 가 연 세션입니다. 지금 지켜보는 사람이 없으니 질문이나 승인을 기다리며 멈추지 말고 끝까지 진행하세요.',
      `실행 id: ${order.run_id} · ${placeText(order, lang)}`,
    ],
    [
      '## 할 일',
      '1. AGENTS.md(CLAUDE.md), 메모리, 이 프로젝트에 맡겨진 스킬(get_knowledge), 최근 커밋과 아래의 지난 자동 실행을 읽습니다.',
      ...work.map((text, index) => `${index + 2}. ${text}`),
      `${work.length + 2}. ${completionText(order, lang)}`,
      ...(work.length > 1 ? ['QA 에서 고칠 것이 많으면 개선은 다음 실행으로 미뤄도 됩니다.'] : []),
      '고칠 것이 없으면 억지로 만들지 말고 no_change 로 끝냅니다.',
    ],
    [
      '## 폴더와 디스크',
      `- 먼저 이 장비의 남은 디스크를 봅니다. ${order.min_free_gb}GB 보다 적으면 아무것도 하지 말고 low_disk 로 끝냅니다.`,
      ...syncText(order, lang),
      '- 시작할 때 이 폴더에는 커밋하지 않은 변경이 없었습니다. 끝날 때도 남기지 않습니다. 네가 만들지 않은 변경이 보이면 건드리지 말고 결과에 적습니다.',
      '- 끝나기 전에 네가 만든 큰 사본(작업 사본, 빌드 결과, 캐시, 내려받은 파일)을 지우고 띄운 서버와 프로세스를 끕니다. 네가 만들지 않은 것은 지우지 않습니다.',
    ],
    [
      '## 하지 않을 것',
      '- 제품이나 게임의 방향, 아트 컨셉 바꾸기',
      '- 사용자가 전에 요청한 기능 줄이거나 없애기',
      '- 사용자의 데이터나 파일 지우기, 운영 데이터 고치기',
      '- 스토어 공개, 결제, 외부에 글이나 메일 보내기',
      '- 권한이나 키 바꾸기, AWB 의 자동 실행 설정 바꾸기',
      '이런 일이 필요하면 하지 말고 decisions 에 적습니다.',
    ],
    ...(instructions ? [['## 프로젝트 안내', instructions]] : []),
    ...(order.past.length ? [pastText(order, lang)] : []),
    [
      '## 끝내기',
      `모두 끝나면 마지막에 finish_auto_run(run_id="${order.run_id}") 을 부르고 턴을 끝냅니다. 그 뒤 이 세션은 닫히므로 백그라운드 작업을 남기지 않습니다.`,
      '- result: committed(커밋함) · no_change(고칠 것 없음) · blocked(할 수 없었음) · low_disk(디스크 부족으로 시작하지 않음)',
      '- summary: 사용자가 읽을 3~5문장. 무엇이 달라졌고 어떻게 확인했는지, 확인하지 못한 것은 무엇인지 적습니다.',
      '- decisions: 사용자가 정해야만 진행할 수 있는 것. 바로 알림이 가니 꼭 필요한 것만 적습니다.',
      '- proposals: 하면 좋을 일. 하루 한 번 묶어 보고합니다.',
    ],
  ] : [
    [
      `${AUTO_RUN_PROMPT_PREFIX} ${autoRunKindName(order.kind, lang)} · ${order.project}`,
      'AWB opened this session because this project has auto runs turned on. Nobody is watching, so do not stop to wait for an answer or an approval; carry the work through.',
      `Run id: ${order.run_id} · ${placeText(order, lang)}`,
    ],
    [
      '## What to do',
      '1. Read AGENTS.md (CLAUDE.md), the memory notes, the skills assigned to this project (get_knowledge), the recent commits and the earlier auto runs below.',
      ...work.map((text, index) => `${index + 2}. ${text}`),
      `${work.length + 2}. ${completionText(order, lang)}`,
      ...(work.length > 1 ? ['If QA finds a lot to fix, the improvement can wait for the next run.'] : []),
      'If there is nothing worth changing, do not invent something; finish with no_change.',
    ],
    [
      '## Folder and disk',
      `- First look at the free disk space of this machine. With less than ${order.min_free_gb} GB, do nothing and finish with low_disk.`,
      ...syncText(order, lang),
      '- This folder had no uncommitted changes when you started. Leave none behind. If you see changes you did not make, do not touch them and mention them in the result.',
      '- Before you finish, delete the large copies you made (working copies, build output, caches, downloads) and stop the servers and processes you started. Do not delete anything you did not make.',
    ],
    [
      '## What not to do',
      '- Change the direction of the product or game, or its art concept',
      '- Reduce or remove a feature the user asked for earlier',
      '- Delete the user\'s data or files, or change production data',
      '- Publish to a store, pay for anything, or send posts or mail to anyone outside',
      '- Change permissions or keys, or the auto-run settings of AWB',
      'If one of these is needed, leave it undone and write it in decisions.',
    ],
    ...(instructions ? [['## Project notes', instructions]] : []),
    ...(order.past.length ? [pastText(order, lang)] : []),
    [
      '## Finishing',
      `When everything is done, call finish_auto_run(run_id="${order.run_id}") as the last step and end your turn. The session is closed after that, so leave no background work running.`,
      '- result: committed · no_change (nothing worth changing) · blocked (could not do it) · low_disk (not started, not enough disk)',
      '- summary: 3 to 5 sentences for the user: what changed, how you checked it, and what you could not check.',
      '- decisions: only what cannot go on without the user. They are notified at once, so keep it to what is necessary.',
      '- proposals: things worth doing. They are reported once a day.',
    ],
  ];
  return sections.map((lines) => lines.join('\n')).join('\n\n');
}

/** 턴은 끝났는데 결과를 남기지 않았다. */
export function composeReportReminder(runId: string, lang: AnnouncementLanguage): string {
  return lang === 'ko'
    ? `${AUTO_RUN_PROMPT_PREFIX} 아직 결과가 남지 않았습니다. 할 일이 남았으면 기다리지 말고 이어서 끝까지 하고, 끝났으면 finish_auto_run(run_id="${runId}") 으로 결과를 남기세요. 사용자에게 물어볼 것은 decisions 에 적습니다.`
    : `${AUTO_RUN_PROMPT_PREFIX} There is no result yet. If work is left, carry it through without waiting; if you are done, record the result with finish_auto_run(run_id="${runId}"). Put questions for the user in decisions.`;
}

/** 결과는 남겼는데 폴더에 커밋하지 않은 변경이 남았다. */
export function composeLeftoverReminder(runId: string, left: { count: number; files: readonly string[] }, lang: AnnouncementLanguage): string {
  const files = left.files.length ? ` (${left.files.join(', ')}${left.count > left.files.length ? ', …' : ''})` : '';
  return lang === 'ko'
    ? `${AUTO_RUN_PROMPT_PREFIX} 폴더에 커밋하지 않은 변경이 ${left.count}개 남아 있습니다${files}. 이 실행에서 네가 만든 것이면 확인해서 커밋하거나 되돌리고, 네가 만든 것이 아니면 그대로 두세요. 그런 다음 finish_auto_run(run_id="${runId}") 을 다시 불러 결과를 고쳐 적으세요.`
    : `${AUTO_RUN_PROMPT_PREFIX} ${left.count} uncommitted change(s) are left in the folder${files}. If you made them in this run, commit or revert them; if you did not, leave them alone. Then call finish_auto_run(run_id="${runId}") again to correct the result.`;
}

/** 커밋했다고 남겼는데 폴더에 새 커밋이 없다. */
export function composeNoCommitReminder(runId: string, branch: string | null, lang: AnnouncementLanguage): string {
  const place = branch ?? 'HEAD';
  return lang === 'ko'
    ? `${AUTO_RUN_PROMPT_PREFIX} 커밋했다고 남겼지만 이 폴더의 ${place} 에는 새 커밋이 없습니다. 커밋이 실패했거나 다른 브랜치에 남았는지 보고, 확인한 변경이면 ${place} 에 커밋하세요. 그런 다음 finish_auto_run(run_id="${runId}") 을 다시 불러 결과를 고쳐 적으세요.`
    : `${AUTO_RUN_PROMPT_PREFIX} You reported a commit, but ${place} in this folder has no new one. See whether the commit failed or went to another branch, and commit the checked change on ${place}. Then call finish_auto_run(run_id="${runId}") again to correct the result.`;
}

export type ResumeReason = 'limit' | 'login' | 'error' | 'interrupted';

const RESUME_TEXT: Record<AnnouncementLanguage, Record<ResumeReason, string>> = {
  ko: {
    limit: '사용 한도 때문에 직전 턴이 멈췄고, 이제 한도가 풀렸습니다.',
    login: '로그인 문제로 직전 턴이 멈췄고, 이제 다시 시도합니다.',
    error: '직전 턴이 오류로 끝났습니다.',
    interrupted: 'AWB 가 직전 턴의 끝을 보지 못했습니다. 서버나 Agent Manager 가 다시 시작되면서 끊겼을 수 있습니다.',
  },
  en: {
    limit: 'The last turn stopped at a usage limit, which has now been reset.',
    login: 'The last turn stopped because of a login problem; this is another try.',
    error: 'The last turn ended with an error.',
    interrupted: 'AWB did not see the end of the last turn. A restart of the server or the Agent Manager may have cut it off.',
  },
};

/** 끊긴 실행을 잇는다 — 첫 지시가 닿지 않았을 수도 있어 지시를 다시 싣는다. */
export function composeResume(reason: ResumeReason, order: AutoRunOrder, lang: AnnouncementLanguage): string {
  const lead = lang === 'ko'
    ? `${AUTO_RUN_PROMPT_PREFIX} ${RESUME_TEXT.ko[reason]} 하던 작업을 이어서 하세요. 이미 끝낸 단계는 다시 하지 않습니다. 모두 끝나 있었다면 finish_auto_run 으로 결과만 남기세요. 아래는 이 실행의 지시입니다.`
    : `${AUTO_RUN_PROMPT_PREFIX} ${RESUME_TEXT.en[reason]} Go on with the work. Do not redo finished steps. If everything was already done, only record the result with finish_auto_run. The order for this run follows.`;
  return `${lead}\n\n${composeAutoRunOrder(order, lang)}`;
}

export function composeWrapUp(runId: string, hours: number, minutesLeft: number, lang: AnnouncementLanguage): string {
  return lang === 'ko'
    ? `${AUTO_RUN_PROMPT_PREFIX} 이 턴이 ${hours}시간 넘게 돌고 있습니다. 지금 하는 것을 마무리해 커밋하고 finish_auto_run(run_id="${runId}") 으로 끝내세요. 남은 일은 proposals 에 적습니다. ${minutesLeft}분 뒤에는 AWB 가 턴을 멈춥니다.`
    : `${AUTO_RUN_PROMPT_PREFIX} This turn has been running for more than ${hours} hours. Finish what you are doing, commit it and end with finish_auto_run(run_id="${runId}"). Put what is left in proposals. AWB stops the turn in ${minutesLeft} minutes.`;
}

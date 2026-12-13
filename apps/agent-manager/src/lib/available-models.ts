// 설치된 CLI 별 모델 목록 열거 (ticket 40110b64).
//
// 원래 main.ts 부팅 블록 안에 인라인으로 있던 코드다. 매니저를 재시작하지 않고
// 모델 목록만 갱신하려면(`refresh_available_models` 커맨드) 같은 열거를 부팅 이후에도
// 다시 돌릴 수 있어야 해서 밖으로 꺼냈다. main.ts 는 자기 자신을 즉시 실행하는
// 진입점이라 테스트에서 import 할 수 없으므로, 여기 lib 모듈에 둔다.

import { KNOWN_ADAPTER_CLI_TYPES, createAdapter } from './cli-adapters/index.js';
import { log } from './logging.js';

/** 열거에 필요한 최소 어댑터 계약 — 테스트가 실제 CLI 바이너리 없이 이 함수의
 *  best-effort 동작을 검증할 수 있도록 좁게 잡았다. */
/** 주기적 재열거 간격. CLI 의 `models` 호출은 가볍지만(수 초, best-effort) 매 하트비트마다
 *  돌 이유는 없다 — provider 로그인 같은 변화는 분 단위로 따라오면 충분하다. */
export const AVAILABLE_MODELS_REFRESH_MS = 15 * 60 * 1000;

export interface ModelListingAdapter {
  listModels(): Promise<string[]>;
  /**
   * 모델 id → 그 모델로 연 세션이 받는 effort 단계. 세션 없이 그것을 알려 주는 CLI 만 구현한다(opencode 의
   * variants). claude · codex 의 모델별 effort 는 새 세션 선택지 probe(`session_options`)가 어댑터에서 받는다.
   */
  listModelEfforts?(): Promise<Record<string, string[]>>;
}

/** 마지막 열거가 본 cli → (모델 id → effort 단계). 하트비트 `available_model_efforts` 로 실린다. */
let gatheredEfforts: Record<string, Record<string, string[]>> = {};

/** 마지막 {@link gatherAvailableModels} 가 모은 모델별 effort(없으면 빈 객체). */
export function gatheredModelEfforts(): Record<string, Record<string, string[]>> {
  return gatheredEfforts;
}

export interface GatherAvailableModelsDeps {
  /** 열거 대상 CLI 목록. 기본값은 이 빌드가 아는 전체 어댑터. */
  cliTypes?: readonly string[];
  /** cliType → 어댑터 해석기. 기본값은 실제 어댑터 팩토리. */
  adapterFor?: (cli: string) => ModelListingAdapter;
  /** 실패 로깅 훅 (테스트에서 로그를 가로채기 위한 seam). */
  logger?: (message: string) => void;
}

/**
 * 설치된 CLI 들이 받아들이는 모델 id 를 어댑터별 `listModels()` 로 열거한다
 * (cliType → 모델 id 목록).
 *
 * best-effort 계약이 이 함수의 핵심이다: 어댑터 하나의 열거가 실패해도(바이너리
 * 미설치, 스캔 타임아웃, 파싱 실패) 그 CLI 의 키가 결과에서 빠질 뿐, 나머지 결과는
 * 그대로 살아남고 이 함수는 절대 throw 하지 않는다. 호출자(부팅 경로 · refresh
 * 커맨드)는 둘 다 부분 결과를 정상으로 취급한다.
 *
 * 느린 바이너리 문자열 스캔이 나머지를 직렬화하지 않도록 병렬로 돈다.
 */
export async function gatherAvailableModels(
  deps: GatherAvailableModelsDeps = {},
): Promise<Record<string, string[]>> {
  const cliTypes = deps.cliTypes ?? KNOWN_ADAPTER_CLI_TYPES;
  const adapterFor = deps.adapterFor ?? ((cli: string) => createAdapter(cli));
  const logger = deps.logger ?? log;

  const availableModels: Record<string, string[]> = {};
  const efforts: Record<string, Record<string, string[]>> = {};
  await Promise.all(
    cliTypes.map(async (cli) => {
      // Resolving the adapter can throw too (hermes has none) — one CLI must never reject the whole enumeration:
      // the boot path awaits this before it starts the instance heartbeat.
      let adapter: ModelListingAdapter;
      try {
        adapter = adapterFor(cli);
      } catch (err: any) {
        logger(`listModels failed for cli=${cli}: ${err?.message ?? err}`);
        return;
      }
      await Promise.all([
        (async () => {
          try {
            const models = await adapter.listModels();
            if (Array.isArray(models) && models.length) availableModels[cli] = models;
          } catch (err: any) {
            logger(`listModels failed for cli=${cli}: ${err?.message ?? err}`);
          }
        })(),
        (async () => {
          if (typeof adapter.listModelEfforts !== 'function') return;
          try {
            const byModel = await adapter.listModelEfforts();
            if (byModel && typeof byModel === 'object' && Object.keys(byModel).length) efforts[cli] = byModel;
          } catch (err: any) {
            logger(`listModelEfforts failed for cli=${cli}: ${err?.message ?? err}`);
          }
        })(),
      ]);
      // 모델은 열거했는데 effort 를 못 읽었다 — 화면은 "모름" 으로 보이니 이유를 남긴다(미설치는 둘 다 비어 조용하다).
      if (typeof adapter.listModelEfforts === 'function' && availableModels[cli] && !efforts[cli]) {
        logger(`listModelEfforts listed no models for cli=${cli} although listModels found ${availableModels[cli].length}`);
      }
    }),
  );
  gatheredEfforts = efforts;
  return availableModels;
}

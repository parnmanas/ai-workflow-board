import type { WellnessKeyConnector } from './connector';
import { garminConnector } from './garmin';

/** 서버가 공급자 API 를 직접 부르는 연결. 새 어댑터는 여기와 wellness.catalog.ts 의 경로 표에 함께 더한다. */
const CONNECTORS: Record<string, WellnessKeyConnector> = {
  [garminConnector.id]: garminConnector,
};
export const wellnessKeyConnector = (id: string): WellnessKeyConnector | null => (Object.hasOwn(CONNECTORS, id) ? CONNECTORS[id] : null);

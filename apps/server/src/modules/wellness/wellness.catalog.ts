import { BadRequestException } from '@nestjs/common';

/**
 * Health(docs/wellness.md) 카탈로그 — AWB 는 건강 기능을 직접 만들지 않고 이미 쓰는 앱의 기록을 모은다.
 *
 * 경로(route)는 데이터가 AWB 로 들어오는 길이고, 앱(app)은 사람이 쓰는 서비스다. 경로 몇 개가 앱 수십 개를
 * 덮는다: 공개 API 가 없는 앱(삼성 헬스 · Nike Run Club)도 Health Connect 나 Apple Health 에 기록을 쓰면
 * 들어온다. 새 앱은 아래 표에 한 줄을 더하고, 새 직접 연결은 connectors/ 에 어댑터를 더한다.
 *
 * Strava API 는 넣지 않았다: Strava API 정책(2026-06-01) §5.3 이 API 로 받은 데이터를 AI 앱의 운영 · 문맥에
 * 쓰는 것을 막는다. Strava 기록은 Health Connect(시간 · 거리 · 칼로리)와 내보낸 파일로 들어온다.
 */
export type WellnessRouteKind = 'key' | 'device' | 'push' | 'file';
export type WellnessDataKind = 'workouts' | 'activity' | 'sleep' | 'heart' | 'body';

export interface WellnessRouteDef {
  id: string;
  kind: WellnessRouteKind;
  name: string;
  /** 지금 연결을 만들 수 있는지. false 는 안내만 하는 경로다. */
  available: boolean;
  data: WellnessDataKind[];
  /** 새 연결의 에이전트 읽기 기본값. AI 사용 조건을 확인하지 못한 공급자 API 는 꺼 둔다(소유자가 켠다). */
  agent_default: boolean;
  /** 연결에 필요한 휴대폰 앱. */
  needs?: 'android_app' | 'ios_app';
  /** 소유자가 개인 API 키를 만드는 공급자 화면. */
  key_url?: string;
  docs_url?: string;
}

const ALL: WellnessDataKind[] = ['workouts', 'activity', 'sleep', 'heart', 'body'];
export const WELLNESS_ROUTES: readonly WellnessRouteDef[] = [
  { id: 'garmin', kind: 'key', name: 'Garmin Connect', available: true, data: ALL, agent_default: false,
    key_url: 'https://connect.garmin.com/app/settings/personalApiToken', docs_url: 'https://developer.garmin.com/gc-developer-program/personal/personal-faq/' },
  { id: 'health_connect', kind: 'device', name: 'Health Connect', available: true, data: ALL, agent_default: true, needs: 'android_app',
    docs_url: 'https://developer.android.com/health-and-fitness/health-connect' },
  { id: 'apple_health', kind: 'push', name: 'Apple Health', available: true, data: ALL, agent_default: true, needs: 'ios_app',
    docs_url: 'https://help.healthyapps.dev/en/health-auto-export/automations/rest-api' },
  { id: 'file', kind: 'file', name: 'File import', available: true, data: ['workouts'], agent_default: true },
];
export function wellnessRoute(id: string): WellnessRouteDef {
  const route = WELLNESS_ROUTES.find(r => r.id === id);
  if (!route) throw new BadRequestException('지원하지 않는 연결 경로입니다.');
  return route;
}

export interface WellnessAppRoute {
  route: string;
  /** 이 앱이 먼저 다른 앱(카탈로그 id)으로 기록을 넘겨야 이 경로로 들어온다. */
  via?: string;
  /** 일부 값만 들어온다(예: Strava → Health Connect 는 시간 · 거리 · 칼로리). */
  partial?: boolean;
}
export interface WellnessAppDef {
  id: string;
  name: string;
  data: WellnessDataKind[];
  /** 이 앱의 기록을 받는 길, 권장 순서. 각 앱의 공식 안내에서 확인한 길만 적는다. */
  routes: WellnessAppRoute[];
  /** Health Connect 가 알려 주는 기록 출처(Android 패키지). */
  android: string[];
  /** Apple Health 출처 이름 · 파일의 creator 에서 찾는 낱말(소문자). */
  match: string[];
}

export const WELLNESS_APPS: readonly WellnessAppDef[] = [
  { id: 'garmin_connect', name: 'Garmin Connect', data: ALL, routes: [{ route: 'garmin' }, { route: 'health_connect' }, { route: 'apple_health' }, { route: 'file' }],
    android: ['com.garmin.android.apps.connectmobile'], match: ['garmin'] },
  { id: 'samsung_health', name: 'Samsung Health', data: ALL, routes: [{ route: 'health_connect' }],
    android: ['com.sec.android.app.shealth', 'com.samsung.android.wear.shealth'], match: ['samsung', 'shealth'] },
  // Apple 기기는 기기별로 둔다 — 시계와 휴대폰이 같은 걸음을 함께 세므로, 한 출처로 합치면 두 번 더해진다.
  { id: 'apple_watch', name: 'Apple Watch', data: ALL, routes: [{ route: 'apple_health' }], android: [], match: ['apple watch'] },
  { id: 'iphone', name: 'iPhone', data: ['activity', 'workouts'], routes: [{ route: 'apple_health' }], android: [], match: ['iphone'] },
  { id: 'apple_health', name: 'Apple Health', data: ALL, routes: [{ route: 'apple_health' }], android: [], match: ['apple health'] },
  { id: 'strava', name: 'Strava', data: ['workouts'], routes: [{ route: 'health_connect', partial: true }, { route: 'file' }], android: ['com.strava'], match: ['strava'] },
  { id: 'nike_run_club', name: 'Nike Run Club', data: ['workouts'], routes: [{ route: 'apple_health' }, { route: 'health_connect', via: 'strava', partial: true }],
    android: ['com.nike.plusgps'], match: ['nike'] },
  { id: 'fitbit', name: 'Fitbit · Google Health', data: ALL, routes: [{ route: 'health_connect' }], android: ['com.fitbit.FitbitMobile'], match: ['fitbit', 'pixel watch', 'google health'] },
  { id: 'oura', name: 'Oura', data: ['sleep', 'activity', 'heart', 'workouts', 'body'], routes: [{ route: 'health_connect' }, { route: 'apple_health' }], android: ['com.ouraring.oura'], match: ['oura'] },
  { id: 'withings', name: 'Withings', data: ['body', 'sleep', 'activity', 'heart'], routes: [{ route: 'health_connect' }, { route: 'apple_health' }], android: ['com.withings.wiscale2'], match: ['withings', 'health mate'] },
  { id: 'polar_flow', name: 'Polar Flow', data: ALL, routes: [{ route: 'health_connect' }, { route: 'apple_health' }, { route: 'file' }], android: ['fi.polar.polarflow'], match: ['polar'] },
  { id: 'whoop', name: 'WHOOP', data: ['sleep', 'heart', 'workouts', 'activity'], routes: [{ route: 'health_connect' }, { route: 'apple_health' }], android: ['com.whoop.android'], match: ['whoop'] },
  { id: 'coros', name: 'COROS', data: ['workouts', 'activity', 'sleep', 'heart'], routes: [{ route: 'health_connect' }, { route: 'file' }], android: ['com.yf.smart.coros.dist'], match: ['coros'] },
  { id: 'suunto', name: 'Suunto', data: ['workouts'], routes: [{ route: 'file' }, { route: 'health_connect', via: 'strava', partial: true }], android: ['com.stt.android.suunto'], match: ['suunto'] },
  { id: 'zepp', name: 'Zepp · Amazfit', data: ALL, routes: [{ route: 'health_connect' }, { route: 'apple_health' }], android: ['com.huami.watch.hmwatchmanager'], match: ['zepp', 'amazfit'] },
  { id: 'mi_fitness', name: 'Mi Fitness · Xiaomi', data: ALL, routes: [{ route: 'health_connect' }, { route: 'apple_health' }], android: ['com.xiaomi.wearable', 'com.xiaomi.hm.health'], match: ['mi fitness', 'xiaomi', 'mi fit'] },
  { id: 'huawei_health', name: 'Huawei Health', data: ALL, routes: [{ route: 'apple_health' }], android: ['com.huawei.health'], match: ['huawei'] },
  { id: 'peloton', name: 'Peloton', data: ['workouts'], routes: [{ route: 'health_connect' }, { route: 'apple_health' }], android: ['com.onepeloton.callisto'], match: ['peloton'] },
  { id: 'wahoo', name: 'Wahoo', data: ['workouts'], routes: [{ route: 'file' }, { route: 'health_connect' }, { route: 'apple_health' }], android: ['com.wahoofitness.fitness'], match: ['wahoo'] },
  { id: 'zwift', name: 'Zwift', data: ['workouts'], routes: [{ route: 'file' }, { route: 'health_connect', via: 'strava', partial: true }], android: ['com.zwift.zwiftgame'], match: ['zwift'] },
  { id: 'adidas_running', name: 'adidas Running', data: ['workouts'], routes: [{ route: 'apple_health' }], android: ['com.runtastic.android'], match: ['adidas', 'runtastic'] },
  { id: 'komoot', name: 'komoot', data: ['workouts'], routes: [{ route: 'file' }, { route: 'apple_health', partial: true }], android: ['de.komoot.android'], match: ['komoot'] },
  { id: 'myfitnesspal', name: 'MyFitnessPal', data: ['activity', 'body'], routes: [{ route: 'health_connect' }, { route: 'apple_health' }], android: ['com.myfitnesspal.android'], match: ['myfitnesspal'] },
];
const APP_IDS = new Set(WELLNESS_APPS.map(app => app.id));
const BY_PACKAGE = new Map(WELLNESS_APPS.flatMap(app => app.android.map(pkg => [pkg.toLowerCase(), app.id] as const)));
/** 출처를 알려 주지 않은 기록의 기본 앱(직접 API 는 곧 그 앱이고, Apple Health 로 온 기록은 Apple Health 다). */
const ROUTE_APP: Record<string, string> = { garmin: 'garmin_connect', apple_health: 'apple_health' };

/**
 * 기록을 실제로 만든 앱을 카탈로그 id 로 맞춘다. 모르는 출처는 받은 이름을 그대로 둔다(패키지 이름 등) —
 * 화면은 그 이름을 그대로 보여 주고, 표에 한 줄을 더하면 이름이 붙는다.
 */
export function sourceAppOf(provider: string, raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return ROUTE_APP[provider] || '';
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
  const lower = text.toLowerCase();
  if (APP_IDS.has(lower)) return lower;
  const byPackage = BY_PACKAGE.get(lower);
  if (byPackage) return byPackage;
  // 패키지 이름처럼 생긴 모르는 출처는 그대로 둔다 — 'com.example.watch' 를 다른 앱으로 읽지 않는다.
  if (/^[a-z][a-z0-9_]*(\.[a-z0-9_]+){1,}$/.test(lower)) return lower;
  for (const app of WELLNESS_APPS) if (app.match.some(word => lower.includes(word))) return app.id;
  return text;
}

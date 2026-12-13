import type { WellnessBatchWorkout } from '../wellness.types';

/**
 * FIT(Flexible and Interoperable Data Transfer) 활동 파일에서 운동 요약만 읽는 최소 해독기.
 * 가민 · 와후 · COROS · 순토 · Zwift 가 내보내는 형식이다. 형식 정의: Garmin FIT SDK
 * (https://developer.garmin.com/fit/protocol/). 여기서 쓰는 메시지는 session(18) · record(20) ·
 * activity(34) · file_id(0) · device_info(23) 뿐이고, 나머지는 길이만 맞춰 건너뛴다.
 */
const FIT_EPOCH = 631_065_600; // 1989-12-31T00:00:00Z
const SEMICIRCLE = 180 / 2 ** 31;

interface FieldDef { num: number; size: number; base: number }
interface MessageDef { global: number; little: boolean; fields: FieldDef[]; devBytes: number; size: number }

// FIT profile 의 sport enum(Profile.xlsx · Types). 없는 값은 종류 추정에 맡긴다.
const SPORTS: Record<number, string> = {
  1: 'running', 2: 'cycling', 5: 'swimming', 6: 'basketball', 7: 'soccer', 8: 'tennis', 9: 'american_football', 10: 'training', 11: 'walking',
  12: 'cross_country_skiing', 13: 'alpine_skiing', 14: 'snowboarding', 15: 'rowing', 16: 'mountaineering', 17: 'hiking', 19: 'paddling', 21: 'e_biking',
  25: 'golf', 30: 'inline_skating', 31: 'rock_climbing', 32: 'sailing', 33: 'ice_skating', 35: 'snowshoeing', 37: 'stand_up_paddleboarding', 38: 'surfing',
  41: 'kayaking', 43: 'windsurfing', 44: 'kitesurfing', 47: 'boxing', 53: 'diving', 62: 'hiit', 64: 'racket',
};
// 실내 장비 · 훈련은 sub_sport 가 실제 종류를 말한다.
const SUB_SPORTS: Record<number, string> = {
  1: 'treadmill_running', 6: 'indoor_cycling', 14: 'indoor_rowing', 15: 'elliptical', 16: 'stair_climbing', 17: 'lap_swimming', 18: 'open_water_swimming',
  19: 'flexibility_training', 20: 'strength_training', 26: 'cardio_training', 43: 'yoga', 44: 'pilates', 70: 'hiit',
};

function readValue(view: DataView, offset: number, field: FieldDef, little: boolean): number | string | null {
  const type = field.base & 0x1f;
  const sizes: Record<number, number> = { 0: 1, 1: 1, 2: 1, 3: 2, 4: 2, 5: 4, 6: 4, 8: 4, 9: 8, 10: 1, 11: 2, 12: 4, 13: 1 };
  if (type === 7) {
    let text = '';
    for (let i = 0; i < field.size; i++) { const c = view.getUint8(offset + i); if (!c) break; text += String.fromCharCode(c); }
    return Buffer.from(text, 'latin1').toString('utf8');
  }
  // 배열 필드는 첫 값만 읽는다. 선언 크기가 기본형보다 작으면 읽지 않는다.
  if (!sizes[type] || field.size < sizes[type]) return null;
  switch (type) {
    case 0: case 2: case 13: { const v = view.getUint8(offset); return v === 0xff ? null : v; }
    case 10: { const v = view.getUint8(offset); return v === 0 ? null : v; }
    case 1: { const v = view.getInt8(offset); return v === 0x7f ? null : v; }
    case 3: { const v = view.getInt16(offset, little); return v === 0x7fff ? null : v; }
    case 4: { const v = view.getUint16(offset, little); return v === 0xffff ? null : v; }
    case 11: { const v = view.getUint16(offset, little); return v === 0 ? null : v; }
    case 5: { const v = view.getInt32(offset, little); return v === 0x7fffffff ? null : v; }
    case 6: { const v = view.getUint32(offset, little); return v === 0xffffffff ? null : v; }
    case 12: { const v = view.getUint32(offset, little); return v === 0 ? null : v; }
    case 8: { const v = view.getFloat32(offset, little); return Number.isFinite(v) ? v : null; }
    case 9: { const v = view.getFloat64(offset, little); return Number.isFinite(v) ? v : null; }
    default: return null;
  }
}

export function decodeFit(bytes: Buffer): WellnessBatchWorkout[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sessions: Array<Record<number, number | string | null>> = [];
  const points: Array<{ at: number; point: [number, number] }> = [];
  let localOffset: number | null = null; let device = ''; let manufacturer: number | null = null; let lastTimestamp = 0;
  let position = 0;
  // 한 파일에 FIT 여러 개가 이어 붙을 수 있다(체인).
  while (position + 12 <= bytes.length) {
    const headerSize = view.getUint8(position);
    if (headerSize < 12 || position + headerSize > bytes.length || bytes.subarray(position + 8, position + 12).toString('latin1') !== '.FIT') break;
    const dataSize = view.getUint32(position + 4, true);
    const end = Math.min(bytes.length, position + headerSize + dataSize);
    const defs = new Map<number, MessageDef>();
    let offset = position + headerSize;
    while (offset < end) {
      const header = view.getUint8(offset++);
      const compressed = (header & 0x80) !== 0;
      if (!compressed && (header & 0x40)) {
        // 정의 메시지
        if (offset + 5 > end) return finish();
        const little = view.getUint8(offset + 1) === 0;
        const global = view.getUint16(offset + 2, little); const count = view.getUint8(offset + 4);
        offset += 5;
        if (offset + count * 3 > end) return finish();
        const fields: FieldDef[] = []; let size = 0;
        for (let i = 0; i < count; i++) { const f = { num: view.getUint8(offset), size: view.getUint8(offset + 1), base: view.getUint8(offset + 2) }; fields.push(f); size += f.size; offset += 3; }
        let devBytes = 0;
        if (header & 0x20) {
          if (offset + 1 > end) return finish();
          const devCount = view.getUint8(offset++);
          if (offset + devCount * 3 > end) return finish();
          for (let i = 0; i < devCount; i++) { devBytes += view.getUint8(offset + 1); offset += 3; }
        }
        defs.set(header & 0x0f, { global, little, fields, devBytes, size });
        continue;
      }
      const def = defs.get(compressed ? (header >> 5) & 0x03 : header & 0x0f);
      if (!def || offset + def.size + def.devBytes > end) return finish();
      if (def.global === 18 || def.global === 20 || def.global === 34 || def.global === 0 || def.global === 23) {
        const values: Record<number, number | string | null> = {};
        let cursor = offset;
        for (const field of def.fields) { values[field.num] = readValue(view, cursor, field, def.little); cursor += field.size; }
        const stamp = typeof values[253] === 'number' ? values[253] as number : null;
        if (stamp) lastTimestamp = stamp;
        if (def.global === 18) sessions.push(values);
        else if (def.global === 20) {
          const lat = values[0]; const lng = values[1];
          if (typeof lat === 'number' && typeof lng === 'number') points.push({ at: stamp || lastTimestamp, point: [lat * SEMICIRCLE, lng * SEMICIRCLE] });
        } else if (def.global === 34) {
          // activity.local_timestamp(5) − timestamp(253) = 기록 당시 현지 오프셋.
          if (typeof values[5] === 'number' && stamp) localOffset = Math.round(((values[5] as number) - stamp) / 60 / 15) * 15;
        } else if (def.global === 0) {
          if (typeof values[1] === 'number') manufacturer = values[1] as number;
          if (typeof values[8] === 'string' && values[8]) device = values[8] as string;
        } else if (def.global === 23 && !device && typeof values[27] === 'string' && values[27]) device = values[27] as string;
      }
      offset += def.size + def.devBytes;
    }
    position = end + 2; // 파일 CRC
  }
  return finish();

  function finish(): WellnessBatchWorkout[] {
    const makers: Record<number, string> = { 1: 'Garmin', 23: 'Suunto', 32: 'Wahoo', 123: 'Polar', 260: 'Zwift', 265: 'Strava', 294: 'COROS' };
    const out: WellnessBatchWorkout[] = [];
    for (const s of sessions) {
      const start = typeof s[2] === 'number' ? s[2] as number : null;
      const elapsed = typeof s[7] === 'number' ? (s[7] as number) / 1000 : null;
      if (!start || !elapsed || elapsed <= 0) continue;
      const number = (key: number, scale = 1) => (typeof s[key] === 'number' ? (s[key] as number) / scale : undefined);
      const sport = typeof s[5] === 'number' ? s[5] as number : -1; const sub = typeof s[6] === 'number' ? s[6] as number : -1;
      // 철인3종 파일의 바꿈 구간(sport 3 transition)은 운동이 아니다.
      if (sport === 3) continue;
      const type = SUB_SPORTS[sub] && (sport === 4 || sport === 10 || sport === 0 || sport === 5 || sport === 1 || sport === 2) ? SUB_SPORTS[sub] : SPORTS[sport] || SUB_SPORTS[sub] || '';
      const startUnix = start + FIT_EPOCH; const endFit = start + elapsed;
      const route = points.filter(p => p.at >= start - 5 && p.at <= endFit + 5).map(p => p.point);
      const speed = number(124, 1000) ?? number(14, 1000);
      out.push({
        id: `fit:${startUnix}:${Math.round(elapsed)}:${Math.round(number(9, 100) || 0)}`, app: manufacturer !== null ? makers[manufacturer] || '' : '', type,
        start: startUnix * 1000, utc_offset_minutes: localOffset, duration_s: elapsed, moving_s: number(8, 1000), distance_m: number(9, 100), calories_kcal: number(11),
        avg_hr: number(16), max_hr: number(17), elevation_gain_m: number(22), avg_speed_mps: speed,
        // FIT 의 달리기 케이던스도 한쪽 발 기준이다.
        avg_cadence: number(18) === undefined ? undefined : (sport === 1 || sport === 11 || sport === 17 ? number(18)! * 2 : number(18)), avg_power_w: number(20),
        device, route,
      });
    }
    return out;
  }
}

import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { XMLParser } from 'fast-xml-parser';
import type { WellnessBatch, WellnessBatchWorkout } from '../wellness.types';
import { decodeFit } from './fit';

/**
 * 운동 파일 가져오기(docs/wellness.md): GPX 1.1 · TCX · FIT. 공개 API 가 없는 앱도 대부분 이 셋 중 하나로
 * 내보낸다. 파일은 저장하지 않는다 — 읽은 요약과 줄인 경로 윤곽만 남긴다.
 * 같은 파일을 다시 올리면 같은 id 가 나와 한 건으로 남는다.
 */
export const MAX_IMPORT_BYTES = 30 * 1024 * 1024;
const BAD_FILE = '파일을 읽지 못했습니다. GPX · TCX · FIT 파일(.gz 포함)인지 확인하세요.';

const xml = () => new XMLParser({
  removeNSPrefix: true, ignoreAttributes: false, attributeNamePrefix: '@', parseTagValue: false, parseAttributeValue: false, processEntities: false,
  isArray: name => ['trk', 'trkseg', 'trkpt', 'Activity', 'Lap', 'Track', 'Trackpoint'].includes(name),
});
const entities = (value: unknown) => typeof value === 'string'
  ? value.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'' } as Record<string, string>)[name]) : '';
const text = (value: unknown): string => typeof value === 'string' ? value : value && typeof value === 'object' && typeof (value as any)['#text'] === 'string' ? (value as any)['#text'] : typeof value === 'number' ? String(value) : '';
const num = (value: unknown): number | undefined => { const n = Number(text(value)); return text(value) !== '' && Number.isFinite(n) ? n : undefined; };
const fileId = (kind: string, ...parts: Array<string | number>) => `${kind}:${createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32)}`;

function haversine(a: [number, number], b: [number, number]): number {
  const rad = Math.PI / 180; const dLat = (b[0] - a[0]) * rad; const dLng = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}
/** 고도 잡음(±수 m)을 그대로 더하지 않도록 3 m 넘게 오른 구간만 센다. */
function ascent(elevations: number[]): number | undefined {
  if (elevations.length < 2) return undefined;
  let gain = 0; let anchor = elevations[0];
  for (const e of elevations) {
    if (e - anchor >= 3) { gain += e - anchor; anchor = e; }
    else if (e < anchor) anchor = e;
  }
  return Math.round(gain);
}
// Strava 가 내보내는 GPX 는 종류를 숫자로 적는다.
// Strava 가 내보낸 GPX 의 <type> 은 숫자다(공개 표는 없다 — 내보낸 파일에서 확인한 값).
const STRAVA_GPX_TYPES: Record<string, string> = { 1: 'Ride', 4: 'Hike', 9: 'Run', 10: 'Walk', 16: 'Swim', 17: 'VirtualRide' };

function parseGpx(source: string): WellnessBatchWorkout[] {
  const root = xml().parse(source)?.gpx;
  if (!root) throw new BadRequestException(BAD_FILE);
  const creator = entities(root['@creator']);
  const out: WellnessBatchWorkout[] = [];
  for (const trk of Array.isArray(root.trk) ? root.trk : []) {
    const points: Array<[number, number]> = []; const elevations: number[] = [];
    let distance = 0; let start = Infinity; let end = -Infinity; let hrSum = 0; let hrCount = 0; let hrMax = 0; let cadSum = 0; let cadCount = 0;
    for (const seg of Array.isArray(trk?.trkseg) ? trk.trkseg : []) {
      let previous: [number, number] | null = null;
      for (const pt of Array.isArray(seg?.trkpt) ? seg.trkpt : []) {
        const lat = Number(pt?.['@lat']); const lng = Number(pt?.['@lon']);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
        const point: [number, number] = [lat, lng];
        if (previous) distance += haversine(previous, point);
        previous = point; points.push(point);
        const ms = Date.parse(text(pt.time));
        if (Number.isFinite(ms)) { if (ms < start) start = ms; if (ms > end) end = ms; }
        const ele = num(pt.ele); if (ele !== undefined) elevations.push(ele);
        const ext = pt.extensions?.TrackPointExtension || pt.extensions || {};
        const hr = num(ext.hr ?? ext.heartrate); if (hr !== undefined && hr > 0) { hrSum += hr; hrCount++; if (hr > hrMax) hrMax = hr; }
        const cad = num(ext.cad ?? ext.cadence); if (cad !== undefined && cad > 0) { cadSum += cad; cadCount++; }
      }
    }
    if (!Number.isFinite(start) || end <= start) continue;
    const rawType = text(trk.type);
    out.push({
      id: fileId('gpx', start, end, points.length), app: creator, type: STRAVA_GPX_TYPES[rawType] || rawType, title: entities(text(trk.name)),
      start: new Date(start).toISOString(), end: new Date(end).toISOString(), duration_s: Math.round((end - start) / 1000),
      distance_m: distance > 0 ? Math.round(distance) : undefined, elevation_gain_m: ascent(elevations),
      avg_hr: hrCount ? Math.round(hrSum / hrCount) : undefined, max_hr: hrMax || undefined,
      avg_cadence: cadCount ? Math.round(cadSum / cadCount) : undefined,
      avg_speed_mps: distance > 0 ? distance / ((end - start) / 1000) : undefined, route: points,
    });
  }
  return out;
}

function parseTcx(source: string): WellnessBatchWorkout[] {
  const root = xml().parse(source)?.TrainingCenterDatabase;
  if (!root) throw new BadRequestException(BAD_FILE);
  const author = entities(text(root.Author?.Name));
  const out: WellnessBatchWorkout[] = [];
  for (const activity of Array.isArray(root.Activities?.Activity) ? root.Activities.Activity : []) {
    const laps: any[] = Array.isArray(activity?.Lap) ? activity.Lap : [];
    const start = Date.parse(text(activity?.Id)) || Date.parse(text(laps[0]?.['@StartTime']));
    if (!Number.isFinite(start)) continue;
    let timer = 0; let distance = 0; let calories = 0; let hrWeighted = 0; let hrSeconds = 0; let maxHr = 0; let end = start;
    const points: Array<[number, number]> = []; const elevations: number[] = [];
    for (const lap of laps) {
      const seconds = num(lap.TotalTimeSeconds) || 0; timer += seconds;
      distance += num(lap.DistanceMeters) || 0; calories += num(lap.Calories) || 0;
      const avg = num(lap.AverageHeartRateBpm?.Value); if (avg && seconds) { hrWeighted += avg * seconds; hrSeconds += seconds; }
      maxHr = Math.max(maxHr, num(lap.MaximumHeartRateBpm?.Value) || 0);
      for (const track of Array.isArray(lap.Track) ? lap.Track : []) {
        for (const tp of Array.isArray(track?.Trackpoint) ? track.Trackpoint : []) {
          const ms = Date.parse(text(tp.Time)); if (Number.isFinite(ms) && ms > end) end = ms;
          const lat = num(tp.Position?.LatitudeDegrees); const lng = num(tp.Position?.LongitudeDegrees);
          if (lat !== undefined && lng !== undefined) points.push([lat, lng]);
          const ele = num(tp.AltitudeMeters); if (ele !== undefined) elevations.push(ele);
        }
      }
    }
    const elapsed = Math.max(Math.round((end - start) / 1000), Math.round(timer));
    if (elapsed <= 0) continue;
    out.push({
      id: fileId('tcx', start, elapsed, Math.round(distance)), app: author, type: text(activity['@Sport']), start: new Date(start).toISOString(),
      duration_s: elapsed, moving_s: timer > 0 ? Math.round(timer) : undefined, distance_m: distance > 0 ? distance : undefined, calories_kcal: calories > 0 ? calories : undefined,
      avg_hr: hrSeconds ? Math.round(hrWeighted / hrSeconds) : undefined, max_hr: maxHr || undefined, elevation_gain_m: ascent(elevations),
      avg_speed_mps: distance > 0 && timer > 0 ? distance / timer : undefined, device: entities(text(activity.Creator?.Name)), route: points,
    });
  }
  return out;
}

export function parseWellnessFile(filename: string, input: Buffer): WellnessBatch {
  if (input.length > MAX_IMPORT_BYTES) throw new BadRequestException('파일이 너무 큽니다(최대 30MB).');
  let bytes = input;
  // Strava · Garmin 계정 내보내기 안의 운동 파일은 .fit.gz · .gpx.gz 다. 풀린 크기도 같은 상한으로 묶는다.
  if (bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try { bytes = gunzipSync(bytes, { maxOutputLength: MAX_IMPORT_BYTES * 4 }); }
    catch { throw new BadRequestException(BAD_FILE); }
  }
  const isFit = bytes.length > 12 && bytes.subarray(8, 12).toString('latin1') === '.FIT';
  try {
    if (isFit) return { workouts: decodeFit(bytes) };
    // UTF-8 BOM 과 선언부 뒤의 첫 요소로 형식을 가른다 — 확장자는 믿지 않는다.
    const head = bytes.subarray(0, 4096).toString('utf8');
    if (/<gpx[\s>]/i.test(head)) return { workouts: parseGpx(bytes.toString('utf8')) };
    if (/<TrainingCenterDatabase[\s>]/i.test(head)) return { workouts: parseTcx(bytes.toString('utf8')) };
  } catch (error) {
    if (error instanceof BadRequestException) throw error;
    throw new BadRequestException(BAD_FILE);
  }
  throw new BadRequestException(/\.zip$/i.test(filename) || (bytes[0] === 0x50 && bytes[1] === 0x4b)
    ? 'zip 묶음은 아직 받지 않습니다. 안의 GPX · TCX · FIT(.gz 포함) 파일을 올리세요.'
    : BAD_FILE);
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { activityTypeOf, decodePolyline, encodePolyline, parseInstant, routeOutline } from '../dist/modules/wellness/wellness.types.js';
import { sourceAppOf } from '../dist/modules/wellness/wellness.catalog.js';
import { localToday, mapGarminActivity, mapGarminDay, mapGarminSleep, mapGarminVo2, mapGarminWeight, zoneOffset } from '../dist/modules/wellness/connectors/garmin.js';
import { healthAutoExportBatches } from '../dist/modules/wellness/import/health-auto-export.js';
import { parseWellnessFile } from '../dist/modules/wellness/import/files.js';
import { SAMPLE_FIT_BASE64 } from './helpers/wellness-files.mjs';

// docs/wellness.md — 공급자마다 다른 이름 · 단위 · 시각을 한 형식으로 바꾸는 순수 함수. 모두 합성 데이터다.

test('times: offsets, local wall clocks and epoch values', () => {
  assert.deepEqual(parseInstant('2026-12-13 06:10:00 +0900'), { iso: '2026-12-12T21:10:00.000Z', ms: Date.UTC(2026, 11, 12, 21, 10), offset: 540 });
  assert.equal(parseInstant('2026-12-13T06:10:00', null, 540).iso, '2026-12-12T21:10:00.000Z', 'a wall clock uses the known offset');
  assert.equal(parseInstant(Date.UTC(2026, 0, 2) / 1000).iso, '2026-01-02T00:00:00.000Z', 'epoch seconds');
  assert.equal(parseInstant('yesterday'), null);
  assert.equal(parseInstant(Date.now() + 3 * 86_400_000), null, 'no records from the future');
});

test('activity names from every route map to one vocabulary', () => {
  const cases = {
    running: 'run', trail_running: 'run', treadmill_running: 'run', EXERCISE_SESSION_TYPE_RUNNING: 'run', EXERCISE_TYPE_BIKING: 'ride', HKWorkoutActivityTypeYoga: 'yoga',
    'Outdoor Cycle': 'ride', road_biking: 'ride', e_bike_mountain: 'ride', lap_swimming: 'swim', 'Pool Swim': 'swim', strength_training: 'strength',
    'High Intensity Interval Training': 'hiit', floor_climbing: 'stairs', resort_skiing_snowboarding_ws: 'snow', skate_skiing_ws: 'snow', indoor_rowing: 'rowing',
    VirtualRide: 'ride', bouldering: 'climb', 'made up': 'other',
  };
  for (const [raw, type] of Object.entries(cases)) assert.equal(activityTypeOf(raw), type, raw);
});

test('source apps: catalog ids, Android packages, Apple device names', () => {
  assert.equal(sourceAppOf('health_connect', 'com.sec.android.app.shealth'), 'samsung_health');
  assert.equal(sourceAppOf('health_connect', 'com.example.watch'), 'com.example.watch', 'unknown packages stay as they are');
  assert.equal(sourceAppOf('apple_health', 'Pat’s Apple Watch'), 'apple_watch');
  assert.equal(sourceAppOf('apple_health', 'Pat’s iPhone'), 'iphone');
  assert.equal(sourceAppOf('apple_health', ''), 'apple_health', 'no name means Apple Health itself');
  assert.equal(sourceAppOf('garmin', undefined), 'garmin_connect');
  assert.equal(sourceAppOf('file', 'Polar Flow'), 'polar_flow');
});

test('route outline: polyline round trip and thinning', () => {
  const points = Array.from({ length: 1000 }, (_, i) => [37.5 + i * 0.0001, 127 + i * 0.0001]);
  const outline = routeOutline(points, 400);
  assert.equal(decodePolyline(outline).length, 400);
  assert.deepEqual(decodePolyline(encodePolyline([[37.5, 127], [37.50123, 127.00456]])), [[37.5, 127], [37.50123, 127.00456]]);
  assert.equal(routeOutline([[0, 0], [0, 0]]), '', 'null island is not a route');
});

test('Garmin: activity, daily summary, sleep with naps, weight in grams, VO2 max', () => {
  const run = mapGarminActivity({ activityId: 21000000001, activityName: 'Run', startTimeLocal: '2026-11-21 06:10:00', startTimeGMT: '2026-11-20 21:10:00', activityType: { typeKey: 'running' }, elapsedDuration: 1800, movingDuration: 1700, distance: 5000, averageRunningCadenceInStepsPerMinute: 170 });
  assert.deepEqual([run.id, run.start, run.utc_offset_minutes, run.duration_s, run.moving_s, run.avg_cadence, run.app], ['21000000001', Date.UTC(2026, 10, 20, 21, 10), 540, 1800, 1700, 170, 'garmin_connect']);
  assert.equal(mapGarminActivity({ activityId: 'x' }), null);

  const day = mapGarminDay({ calendarDate: '2026-11-21', includesWellnessData: true, movement: { steps: { value: 9100 } }, stress: { avgLevel: -1 }, intensityMinutes: { moderate: 10 }, heartRate: { restingValue: 49 }, calories: { consumedValue: 0 } });
  assert.deepEqual(day.map(m => [m.metric, m.value]), [['steps', 9100], ['active_minutes', 10], ['resting_hr', 49]], 'negative "no data" values and zero intake are dropped');
  assert.deepEqual(mapGarminDay({ calendarDate: '2026-11-21', includesWellnessData: false, includesActivityData: false, movement: { steps: { value: 0 } } }), []);

  const nights = mapGarminSleep({ id: 9, calendarDate: '2026-11-21', sleepTimeSeconds: 25000, sleepStartTimestampGMT: Date.UTC(2026, 10, 20, 14), sleepEndTimestampGMT: Date.UTC(2026, 10, 20, 21), sleepStartTimestampLocal: Date.UTC(2026, 10, 20, 23), sleepScores: { overall: { value: 80 } },
    dailyNapDTOS: [{ napStartTimestampGMT: '2026-11-21T05:00:00.0', napEndTimestampGMT: '2026-11-21T05:30:00.0', napStartTimeOffset: 540, napTimeSec: 1800 }] });
  assert.deepEqual(nights.map(n => [n.id, n.nap, n.utc_offset_minutes]), [['sleep:9', false, 540], [`nap:${Date.UTC(2026, 10, 21, 5)}`, true, 540]]);
  assert.equal(nights[0].score, 80);

  const weight = mapGarminWeight([{ timestampGMT: Date.UTC(2026, 10, 20, 23), weight: 71500, muscleMass: 33000, boneMass: 3.1, bodyFat: 17 }], 'Asia/Seoul');
  assert.deepEqual(weight.map(m => [m.metric, m.value, m.utc_offset_minutes]), [['weight', 71.5, 540], ['body_fat', 17, 540], ['muscle_mass', 33, 540], ['bone_mass', 3.1, 540]]);
  assert.equal(mapGarminWeight([{ timestampGMT: Date.UTC(2026, 6, 1, 12), date: Date.UTC(2026, 6, 1, 14), weight: 70 }], 'Asia/Seoul')[0].utc_offset_minutes, 120, 'the local timestamp wins over the account zone');
  assert.equal(zoneOffset(Date.UTC(2026, 6, 1), 'Europe/Berlin'), 120);
  assert.equal(zoneOffset(Date.UTC(2026, 0, 1), 'Europe/Berlin'), 60);
  assert.deepEqual(mapGarminVo2([{ generic: { calendarDate: '2026-11-21', vo2MaxPreciseValue: 52.4 } }, { cycling: { calendarDate: '2026-11-20', vo2MaxValue: 55 } }]).map(m => [m.date, m.value]), [['2026-11-21', 52.4], ['2026-11-20', 55]]);
  assert.match(localToday(Date.UTC(2026, 11, 12, 20), 'Asia/Seoul'), /^2026-12-13$/);
  assert.match(localToday(Date.UTC(2026, 11, 12, 20), 'Not/AZone'), /^\d{4}-\d{2}-\d{2}$/, 'an unknown zone falls back to the server zone');
});

test('Health Auto Export: unknown units are dropped, merged sources become Apple Health, big requests are split', () => {
  const batches = healthAutoExportBatches({ data: { metrics: [
    { name: 'walking_running_distance', units: 'furlong', data: [{ qty: 3, date: '2026-11-22 08:00:00 +0900' }] },
    { name: 'walking_running_distance', units: 'km', data: [{ qty: 3, date: '2026-11-22 08:00:00 +0900', source: 'Apple Watch|iPhone' }] },
    { name: 'dietary_energy', units: 'kJ', data: [{ qty: 4184, date: '2026-11-22 12:00:00 +0900', source: 'MyFitnessPal' }] },
    { name: 'blood_glucose', units: 'mg/dL', data: [{ qty: 90.08, date: '2026-11-22 12:00:00 +0900' }] },
    { name: 'blood_pressure', units: 'mmHg', data: [{ systolic: 118, diastolic: 76, date: '2026-11-22 07:00:00 +0900' }] },
    { name: 'sleep_analysis', units: 'hr', data: [{ date: '2026-11-22 00:00:00 +0900', totalSleep: 7, core: 4, deep: 1.5, rem: 1.5, awake: 0.25, sleepStart: '2026-11-21 23:30:00 +0900', sleepEnd: '2026-11-22 06:45:00 +0900', source: 'Apple Watch' }] },
    { name: 'step_count', units: 'count', data: Array.from({ length: 20_500 }, (_, i) => ({ qty: 1, date: new Date(Date.UTC(2026, 10, 1) + i * 60_000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' +0000') })) },
  ] } });
  const metrics = batches.flatMap(b => b.metrics || []);
  assert.equal(batches.filter(b => b.metrics).length, 2, 'over 20,000 rows is split');
  const distance = metrics.filter(m => m.metric === 'distance');
  assert.deepEqual(distance.map(m => [m.value, m.app]), [[3000, '']], 'unknown units are dropped; merged sources become Apple Health');
  assert.equal(Math.round(metrics.find(m => m.metric === 'energy_intake').value), 1000);
  assert.ok(Math.abs(metrics.find(m => m.metric === 'blood_glucose').value - 5) < 0.01);
  assert.deepEqual(metrics.filter(m => m.metric.startsWith('bp_')).map(m => m.value), [118, 76]);
  const [night] = batches.flatMap(b => b.sleep || []);
  assert.deepEqual([night.asleep_s, night.light_s, night.deep_s, night.rem_s, night.awake_s], [25200, 14400, 5400, 5400, 900]);
  assert.throws(() => healthAutoExportBatches({ metrics: [] }), /Health Auto Export/);
});

test('files: a FIT run and a zip that is refused with a reason', () => {
  const fit = Buffer.from(SAMPLE_FIT_BASE64, 'base64');
  const [run] = parseWellnessFile('run.fit', fit).workouts;
  assert.deepEqual([run.type, run.duration_s, Math.round(run.distance_m), run.calories_kcal, run.avg_cadence, run.device], ['running', 1800, 5012, 356, 172, 'Forerunner 265']);
  assert.throws(() => parseWellnessFile('a.zip', Buffer.from('PK\u0003\u0004rest')), /zip/);
});

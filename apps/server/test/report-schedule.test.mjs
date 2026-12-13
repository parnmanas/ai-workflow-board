// Reports cadence — docs/reports.md "주기".
//
// 고정하는 것:
//   1. daily / weekly / monthly 가 cron 으로 바뀌고, 시간대 기본값은 Asia/Seoul 이다.
//   2. cron 필드는 주제의 시간대 벽시계로 읽힌다(UTC 가 아니다). UTC 에서는 qa-cron 과 같은 답을 낸다.
//   3. 잘못된 입력 · 한 시간보다 잦은 주기 · 영원히 오지 않는 주기는 400 사유로 거절된다.
//   4. DST: 없는 시각은 점프 뒤의 같은 시각, 두 번 오는 시각은 앞의 한 번만.
//
// 실행: node --test test/report-schedule.test.mjs (dist 필요)

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileReportSchedule, describeReportSchedule, formatLocal, isValidTimeZone, nextReportRun, reportScheduleFields,
  REPORT_DEFAULT_TIMEZONE, ReportScheduleError,
} from '../dist/modules/reports/report-schedule.js';
import { nextCronAfter } from '../dist/modules/qa/qa-cron.js';

const at = (iso) => new Date(iso);
// 2026-12-13 (일) 12:00 KST
const SUNDAY_NOON_KST = at('2026-12-13T03:00:00Z');

function rejects(input, pattern) {
  assert.throws(() => compileReportSchedule(input, SUNDAY_NOON_KST), (e) => {
    assert.ok(e instanceof ReportScheduleError, `expected ReportScheduleError, got ${e}`);
    assert.equal(e.status, 400);
    assert.match(e.message, pattern);
    return true;
  });
}

test('daily, weekly and monthly compile to a cron read in Asia/Seoul by default', () => {
  assert.equal(REPORT_DEFAULT_TIMEZONE, 'Asia/Seoul');

  const daily = compileReportSchedule({ kind: 'daily', time: '09:00' }, SUNDAY_NOON_KST);
  assert.deepEqual(daily, { kind: 'daily', cron: '0 9 * * *', timezone: 'Asia/Seoul' });
  assert.equal(nextReportRun(daily, SUNDAY_NOON_KST).toISOString(), '2026-12-14T00:00:00.000Z', '09:00 KST is 00:00 UTC');
  assert.equal(nextReportRun(daily, at('2026-12-13T23:59:00Z')).toISOString(), '2026-12-14T00:00:00.000Z');
  assert.equal(nextReportRun(daily, at('2026-12-14T00:00:00Z')).toISOString(), '2026-12-15T00:00:00.000Z', 'strictly after');

  const weekly = compileReportSchedule({ kind: 'weekly', time: '9:05', weekdays: [4, 1] }, SUNDAY_NOON_KST);
  assert.equal(weekly.cron, '5 9 * * 1,4');
  const mon = nextReportRun(weekly, SUNDAY_NOON_KST);
  assert.equal(mon.toISOString(), '2026-12-14T00:05:00.000Z', 'Monday');
  assert.equal(nextReportRun(weekly, mon).toISOString(), '2026-12-17T00:05:00.000Z', 'then Thursday');

  const monthly = compileReportSchedule({ kind: 'monthly', time: '08:30', month_day: 1, timezone: 'Asia/Seoul' }, SUNDAY_NOON_KST);
  assert.equal(monthly.cron, '30 8 1 * *');
  assert.equal(nextReportRun(monthly, SUNDAY_NOON_KST).toISOString(), '2026-12-31T23:30:00.000Z', '1 Jan 08:30 KST');

  const cron = compileReportSchedule({ kind: 'cron', cron: '  0  18 * * 1-5 ' }, SUNDAY_NOON_KST);
  assert.equal(cron.cron, '0 18 * * 1-5', 'whitespace is normalised');
  assert.equal(nextReportRun(cron, SUNDAY_NOON_KST).toISOString(), '2026-12-14T09:00:00.000Z', 'Mon 18:00 KST');

  const la = compileReportSchedule({ kind: 'daily', time: '09:00', timezone: 'America/Los_Angeles' }, SUNDAY_NOON_KST);
  assert.equal(nextReportRun(la, SUNDAY_NOON_KST).toISOString(), '2026-12-13T17:00:00.000Z', 'the same cron in another zone');
});

test('form fields and descriptions read back from the stored schedule', () => {
  assert.deepEqual(reportScheduleFields({ kind: 'weekly', cron: '5 9 * * 1,4', timezone: 'Asia/Seoul' }),
    { kind: 'weekly', cron: '5 9 * * 1,4', timezone: 'Asia/Seoul', time: '09:05', weekdays: [1, 4], month_day: null });
  assert.deepEqual(reportScheduleFields({ kind: 'monthly', cron: '30 8 1 * *', timezone: 'UTC' }),
    { kind: 'monthly', cron: '30 8 1 * *', timezone: 'UTC', time: '08:30', weekdays: null, month_day: 1 });
  assert.equal(reportScheduleFields({ kind: 'cron', cron: '0 18 * * 1-5', timezone: 'Asia/Seoul' }).time, null);

  assert.equal(describeReportSchedule({ kind: 'daily', cron: '0 9 * * *', timezone: 'Asia/Seoul' }), 'daily at 09:00 (Asia/Seoul)');
  assert.equal(describeReportSchedule({ kind: 'weekly', cron: '5 9 * * 1,4', timezone: 'Asia/Seoul' }), 'every Mon, Thu at 09:05 (Asia/Seoul)');
  assert.equal(describeReportSchedule({ kind: 'monthly', cron: '30 8 1 * *', timezone: 'Asia/Seoul' }), 'monthly on day 1 at 08:30 (Asia/Seoul)');
  assert.equal(describeReportSchedule({ kind: 'cron', cron: '0 18 * * 1-5', timezone: 'UTC' }), 'cron "0 18 * * 1-5" (UTC)');
  assert.equal(formatLocal(at('2026-12-14T00:00:00Z'), 'Asia/Seoul'), '2026-12-14 09:00');
});

test('invalid, too frequent and never-running schedules are refused with a reason', () => {
  rejects({ kind: 'hourly', time: '09:00' }, /kind must be daily, weekly, monthly or cron/);
  rejects({ kind: 'daily' }, /time must be HH:MM/);
  rejects({ kind: 'daily', time: '24:00' }, /time must be HH:MM/);
  rejects({ kind: 'daily', time: '9' }, /time must be HH:MM/);
  rejects({ kind: 'weekly', time: '09:00', weekdays: [] }, /weekdays/);
  rejects({ kind: 'weekly', time: '09:00', weekdays: [1, 7] }, /weekdays/);
  rejects({ kind: 'monthly', time: '09:00', month_day: 29 }, /month_day must be 1–28/);
  rejects({ kind: 'daily', time: '09:00', timezone: 'Mars/Olympus' }, /unknown time zone/);
  rejects({ kind: 'cron', cron: 'every day' }, /invalid cron/);
  rejects({ kind: 'cron', cron: '*/30 * * * *' }, /at most once an hour .*every 30 minutes/);
  rejects({ kind: 'cron', cron: '0,30 9 * * *' }, /at most once an hour/);
  rejects({ kind: 'cron', cron: '0 0 30 2 *' }, /never runs/);
  assert.equal(compileReportSchedule({ kind: 'cron', cron: '0 */2 * * *' }, SUNDAY_NOON_KST).cron, '0 */2 * * *', 'every two hours is fine');
  assert.equal(isValidTimeZone('Asia/Seoul'), true);
  assert.equal(isValidTimeZone(''), false);
  assert.equal(isValidTimeZone(42), false);
});

test('in UTC the evaluator agrees with the scheduler cron (qa-cron)', () => {
  const from = at('2026-12-13T03:17:42Z');
  for (const expr of ['0 9 * * *', '15 */3 * * *', '0 8 1 * *', '30 6 * * 1,3,5', '0 0 13 * 5', '0 12 * 2 *']) {
    assert.equal(nextReportRun({ cron: expr, timezone: 'UTC' }, from).toISOString(), nextCronAfter(expr, from).toISOString(), expr);
  }
});

test('DST: a missing wall-clock time runs after the jump, a repeated one runs once', () => {
  const ny = compileReportSchedule({ kind: 'daily', time: '02:30', timezone: 'America/New_York' }, at('2026-03-01T00:00:00Z'));
  // 2026-03-08 02:00 EST → 03:00 EDT: 02:30 does not exist that day.
  const spring = nextReportRun(ny, at('2026-03-07T12:00:00Z'));
  assert.equal(spring.toISOString(), '2026-03-08T07:30:00.000Z', '03:30 EDT');
  assert.equal(nextReportRun(ny, spring).toISOString(), '2026-03-09T06:30:00.000Z', 'back to 02:30 the next day');

  const fall = compileReportSchedule({ kind: 'daily', time: '01:30', timezone: 'America/New_York' }, at('2026-10-01T00:00:00Z'));
  // 2026-11-01 02:00 EDT → 01:00 EST: 01:30 happens twice.
  const first = nextReportRun(fall, at('2026-10-31T12:00:00Z'));
  assert.equal(first.toISOString(), '2026-11-01T05:30:00.000Z', 'the earlier 01:30 (EDT)');
  assert.equal(nextReportRun(fall, first).toISOString(), '2026-11-02T06:30:00.000Z', 'not again at 01:30 EST');
});

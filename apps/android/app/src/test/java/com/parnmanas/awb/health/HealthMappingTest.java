package com.parnmanas.awb.health;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.health.connect.datatypes.ExerciseSessionType;
import android.health.connect.datatypes.SleepSessionRecord;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

/**
 * Health Connect 기록 → 서버 수신 형식(wellness.types.ts 의 WellnessBatch). 서버가 그대로 읽는 모양이라 글자까지 고정한다:
 * 오프셋이 붙은 ISO 시각, 프레임워크 상수 이름, 단위(kcal · kg · m · %), 현지 날짜 · 앱별 합계, 상한에 맞춘 나눠 보내기.
 */
public class HealthMappingTest {
  private static final ZoneOffset SEOUL = ZoneOffset.ofHours(9);
  private static final ZoneOffset NEW_YORK = ZoneOffset.ofHours(-5);

  @Test
  public void timesCarryTheRecordsOwnOffset() {
    Instant at = Instant.parse("2026-12-12T21:10:00Z");
    assertEquals("2026-12-13T06:10:00+09:00", HealthMapping.iso(at, SEOUL));
    assertEquals("2026-12-12T16:10:00-05:00", HealthMapping.iso(at, NEW_YORK));
    assertEquals("2026-12-12T21:10:00Z", HealthMapping.iso(at, ZoneOffset.UTC));
    assertEquals("2026-12-12T21:10:00Z", HealthMapping.iso(at, null));
    // 밀리초까지만 — 서버의 Date.parse 가 그 이상을 받는다고 기대하지 않는다.
    assertEquals("2026-12-13T06:10:00.123+09:00", HealthMapping.iso(at.plusNanos(123_456_789), SEOUL));
    assertEquals(540, HealthMapping.offsetMinutes(SEOUL));
    assertEquals(330, HealthMapping.offsetMinutes(ZoneOffset.ofHoursMinutes(5, 30)));
    assertEquals(-300, HealthMapping.offsetMinutes(NEW_YORK));
    assertEquals(0, HealthMapping.offsetMinutes(null));
    assertEquals("2026-12-13", HealthMapping.localDate(Instant.parse("2026-12-12T15:30:00Z"), SEOUL));
    assertEquals("2026-12-12", HealthMapping.localDate(Instant.parse("2026-12-12T15:30:00Z"), NEW_YORK));
  }

  @Test
  public void firstSyncReadsThirtyDaysThenTheLastFewDays() {
    LocalDate today = LocalDate.parse("2026-12-13");
    assertEquals(LocalDate.parse("2026-11-14"), HealthMapping.syncStartDay(today, null));
    // 오늘 성공했다 — 최근 3일(오늘 포함)
    assertEquals(LocalDate.parse("2026-12-11"), HealthMapping.syncStartDay(today, today));
    // 며칠 앱을 열지 않았다 — 마지막 성공 이틀 전부터, 빈 날 없이
    assertEquals(LocalDate.parse("2026-12-03"), HealthMapping.syncStartDay(today, LocalDate.parse("2026-12-05")));
    // 30일보다 앞서지 않는다
    assertEquals(LocalDate.parse("2026-11-14"), HealthMapping.syncStartDay(today, LocalDate.parse("2026-09-01")));
  }

  @Test
  public void constantNamesComeFromTheFrameworkClasses() {
    Map<Integer, String> exercise = HealthMapping.constantNames(ExerciseSessionType.class, "EXERCISE_SESSION_TYPE_");
    assertEquals("EXERCISE_SESSION_TYPE_RUNNING", exercise.get(ExerciseSessionType.EXERCISE_SESSION_TYPE_RUNNING));
    assertEquals("EXERCISE_SESSION_TYPE_BIKING", exercise.get(ExerciseSessionType.EXERCISE_SESSION_TYPE_BIKING));
    assertEquals("EXERCISE_SESSION_TYPE_UNKNOWN", exercise.get(0));
    Map<Integer, String> stages = HealthMapping.constantNames(SleepSessionRecord.StageType.class, "STAGE_TYPE_");
    assertEquals("STAGE_TYPE_SLEEPING_DEEP", stages.get(SleepSessionRecord.StageType.STAGE_TYPE_SLEEPING_DEEP));
    assertEquals("STAGE_TYPE_SLEEPING_LIGHT", stages.get(SleepSessionRecord.StageType.STAGE_TYPE_SLEEPING_LIGHT));
    assertEquals("STAGE_TYPE_SLEEPING_REM", stages.get(SleepSessionRecord.StageType.STAGE_TYPE_SLEEPING_REM));
    assertEquals("STAGE_TYPE_AWAKE", stages.get(SleepSessionRecord.StageType.STAGE_TYPE_AWAKE));
    assertEquals("STAGE_TYPE_AWAKE_IN_BED", stages.get(SleepSessionRecord.StageType.STAGE_TYPE_AWAKE_IN_BED));
    assertEquals(8, stages.size());
    assertEquals("STAGE_TYPE_UNKNOWN", HealthMapping.nameOf(stages, 99, "STAGE_TYPE_UNKNOWN"));
  }

  /** 접두어가 맞는 public static final int 만 — 다른 상수 · 다른 형은 이름표에 들지 않는다. */
  public static final class Holder {
    public static final int KIND_A = 1;
    public static final int KIND_B = 2;
    public static final long KIND_LONG = 3;
    public static final int OTHER = 4;
    public static int KIND_MUTABLE = 5;
  }

  @Test
  public void constantNamesKeepOnlyMatchingIntConstants() {
    Map<Integer, String> names = HealthMapping.constantNames(Holder.class, "KIND_");
    assertEquals(2, names.size());
    assertEquals("KIND_A", names.get(1));
    assertEquals("KIND_B", names.get(2));
  }

  @Test
  public void frameworkUnitsBecomeServerUnits() {
    // Energy 는 작은 칼로리, Mass 는 그램이다.
    assertEquals(250.0, HealthMapping.kcalFromCalories(250_000), 1e-9);
    assertEquals(72.4, HealthMapping.kgFromGrams(72_400), 1e-9);
  }

  @Test
  public void dailySumsSplitAtLocalMidnightAndStayPerApp() {
    HealthMapping.DailySums sums = new HealthMapping.DailySums();
    String watch = "com.garmin.android.apps.connectmobile";
    String phone = "com.google.android.apps.fitness";
    // 서울 12월 12일 낮: 두 앱이 같은 날을 따로 보고한다.
    sums.add("steps", watch, at("2026-12-12T03:00:00Z"), at("2026-12-12T04:00:00Z"), SEOUL, 4000);
    sums.add("steps", watch, at("2026-12-12T05:00:00Z"), at("2026-12-12T05:30:00Z"), SEOUL, 1000);
    sums.add("steps", phone, at("2026-12-12T03:00:00Z"), at("2026-12-12T04:00:00Z"), SEOUL, 3500);
    // 23:30–00:30(서울) — 600 걸음이 두 날에 300 씩
    sums.add("steps", watch, at("2026-12-12T14:30:00Z"), at("2026-12-12T15:30:00Z"), SEOUL, 600);
    // 뉴욕에서 남긴 기록은 그 기록의 오프셋으로 날짜를 정한다(같은 순간이 서울로는 13일).
    sums.add("distance", phone, at("2026-12-13T02:00:00Z"), at("2026-12-13T02:30:00Z"), NEW_YORK, 1234.56);
    sums.add("active_kcal", watch, at("2026-12-12T03:00:00Z"), at("2026-12-12T04:00:00Z"), SEOUL, 120.04);
    // 0 · 음수 · NaN 은 버린다.
    sums.add("steps", phone, at("2026-12-12T06:00:00Z"), at("2026-12-12T07:00:00Z"), SEOUL, 0);
    sums.add("steps", phone, at("2026-12-12T06:00:00Z"), at("2026-12-12T07:00:00Z"), SEOUL, -5);
    sums.add("floors", phone, at("2026-12-12T06:00:00Z"), at("2026-12-12T07:00:00Z"), SEOUL, Double.NaN);
    // 읽은 범위의 가장자리(덜 찬 날)는 보내지 않는다.
    sums.add("steps", watch, at("2026-12-10T03:00:00Z"), at("2026-12-10T04:00:00Z"), SEOUL, 777);

    List<String> rows = new ArrayList<>();
    for (JSONObject o : sums.toJson("2026-12-11")) {
      rows.add(o.optString("metric") + " " + o.optString("date") + " " + o.optString("app") + " " + o.opt("value"));
    }
    assertEquals(List.of(
        "active_kcal 2026-12-12 " + watch + " 120.0",
        "distance 2026-12-12 " + phone + " 1234.6",
        "steps 2026-12-12 " + watch + " 5300.0",
        "steps 2026-12-12 " + phone + " 3500.0",
        "steps 2026-12-13 " + watch + " 300.0"), rows);
  }

  @Test
  public void instantaneousValuesLandOnTheirDay() {
    HealthMapping.DailySums sums = new HealthMapping.DailySums();
    sums.add("floors", "a", at("2026-12-12T15:10:00Z"), null, SEOUL, 3);
    sums.add("floors", "a", at("2026-12-12T15:20:00Z"), at("2026-12-12T15:20:00Z"), SEOUL, 2);
    List<JSONObject> rows = sums.toJson(null);
    assertEquals(1, rows.size());
    assertEquals("2026-12-13", rows.get(0).optString("date"));
    assertEquals(5.0, rows.get(0).optDouble("value"), 1e-9);
  }

  @Test
  public void longRecordsSpreadOverEveryDayTheyCover() {
    HealthMapping.DailySums sums = new HealthMapping.DailySums();
    // 정확히 사흘(UTC) — 하루 100 씩
    sums.add("total_kcal", "a", at("2026-12-01T00:00:00Z"), at("2026-12-04T00:00:00Z"), ZoneOffset.UTC, 300);
    List<JSONObject> rows = sums.toJson(null);
    assertEquals(3, rows.size());
    for (JSONObject row : rows) assertEquals(100.0, row.optDouble("value"), 1e-9);
  }

  @Test
  public void pointsWorkoutsAndSleepHaveTheServerShape() throws Exception {
    JSONObject weight = HealthMapping.point("weight", "rec-1", at("2026-12-12T22:10:00Z"), SEOUL, 72.4321, "com.withings.wiscale2");
    assertEquals("{\"metric\":\"weight\",\"at\":\"2026-12-13T07:10:00+09:00\",\"id\":\"rec-1\",\"value\":72.43,\"app\":\"com.withings.wiscale2\"}",
        sorted(weight));
    assertEquals(55.0, HealthMapping.point("resting_hr", "r", at("2026-12-12T22:10:00Z"), SEOUL, 54.6, "a").getDouble("value"), 0);
    assertNull(HealthMapping.point("weight", "rec-2", at("2026-12-12T22:10:00Z"), SEOUL, Double.NaN, "a"));
    assertNull(HealthMapping.point("weight", "", at("2026-12-12T22:10:00Z"), SEOUL, 70, "a"));

    JSONObject run = HealthMapping.workout("w-1", "com.strava", "EXERCISE_SESSION_TYPE_RUNNING", "  Morning run ",
        at("2026-12-12T21:00:00Z"), at("2026-12-12T21:35:00Z"), SEOUL, 5000.04, 350.06, 151L, 178L, 4200L, "Garmin Forerunner");
    assertEquals("w-1", run.getString("id"));
    assertEquals("com.strava", run.getString("app"));
    assertEquals("EXERCISE_SESSION_TYPE_RUNNING", run.getString("type"));
    assertEquals("Morning run", run.getString("title"));
    assertEquals("2026-12-13T06:00:00+09:00", run.getString("start"));
    assertEquals("2026-12-13T06:35:00+09:00", run.getString("end"));
    assertEquals(540, run.getInt("utc_offset_minutes"));
    assertEquals(2100, run.getLong("duration_s"));
    assertEquals(5000.0, run.getDouble("distance_m"), 0);
    assertEquals(350.1, run.getDouble("calories_kcal"), 0);
    assertEquals(151, run.getLong("avg_hr"));
    assertEquals(178, run.getLong("max_hr"));
    assertEquals(4200, run.getLong("steps"));
    assertEquals("Garmin Forerunner", run.getString("device"));
    // 없는 값은 싣지 않는다(서버는 없는 필드를 null 로 둔다).
    JSONObject bare = HealthMapping.workout("w-2", "a", "EXERCISE_SESSION_TYPE_YOGA", null,
        at("2026-12-12T21:00:00Z"), at("2026-12-12T21:30:00Z"), SEOUL, null, 0.0, null, null, 0L, " ");
    for (String key : new String[] { "title", "distance_m", "calories_kcal", "avg_hr", "max_hr", "steps", "device" }) {
      assertFalse(key, bare.has(key));
    }

    JSONArray stages = new JSONArray()
        .put(HealthMapping.stage("STAGE_TYPE_SLEEPING_DEEP", at("2026-12-12T15:00:00Z"), at("2026-12-12T16:00:00Z"), SEOUL));
    JSONObject night = HealthMapping.sleep("s-1", "com.ouraring.oura", at("2026-12-12T14:10:00Z"), at("2026-12-12T21:40:00Z"), SEOUL, stages);
    assertEquals("2026-12-12T23:10:00+09:00", night.getString("start"));
    assertEquals("2026-12-13T06:40:00+09:00", night.getString("end"));
    assertEquals(540, night.getInt("utc_offset_minutes"));
    JSONObject stage = night.getJSONArray("stages").getJSONObject(0);
    assertEquals("STAGE_TYPE_SLEEPING_DEEP", stage.getString("stage"));
    assertEquals("2026-12-13T00:00:00+09:00", stage.getString("start"));
    assertFalse(HealthMapping.sleep("s-2", "a", at("2026-12-12T14:10:00Z"), at("2026-12-12T21:40:00Z"), SEOUL, new JSONArray()).has("stages"));
  }

  @Test
  public void overlapShareCountsOnlyTheWorkoutWindow() {
    Instant s = at("2026-12-12T00:00:00Z");
    Instant e = at("2026-12-12T02:00:00Z");
    assertEquals(200, HealthMapping.overlapShare(s, e, 200, s, e), 1e-9);
    assertEquals(50, HealthMapping.overlapShare(s, e, 200, at("2026-12-12T01:30:00Z"), at("2026-12-12T03:00:00Z")), 1e-9);
    assertEquals(0, HealthMapping.overlapShare(s, e, 200, at("2026-12-12T02:00:00Z"), at("2026-12-12T03:00:00Z")), 1e-9);
    assertEquals(7, HealthMapping.overlapShare(s, s, 7, s, e), 1e-9);
    assertEquals(0, HealthMapping.overlapShare(e, e, 7, s, e), 1e-9);
  }

  @Test
  public void workoutCaloriesNeverTakeAShareOfAWholeDayRecord() {
    Instant s = at("2026-12-12T10:00:00Z");
    Instant e = at("2026-12-12T10:40:00Z");
    // 운동과 같은 구간 · 그 안의 짧은 기록 · 경계를 걸친 1분 기록은 겹친 만큼
    assertEquals(300, HealthMapping.workoutShare(s, e, 300, s, e), 1e-9);
    assertEquals(12, HealthMapping.workoutShare(at("2026-12-12T10:10:00Z"), at("2026-12-12T10:11:00Z"), 12, s, e), 1e-9);
    assertEquals(5, HealthMapping.workoutShare(at("2026-12-12T10:39:30Z"), at("2026-12-12T10:40:30Z"), 10, s, e), 1e-9);
    // 하루 전체(기초대사량 포함) 기록은 나눠 넣지 않는다
    assertEquals(0, HealthMapping.workoutShare(at("2026-12-11T15:00:00Z"), at("2026-12-12T15:00:00Z"), 2200, s, e), 1e-9);
  }

  @Test
  public void nothingToSendStillMakesOneRequest() throws Exception {
    JSONObject header = new JSONObject().put("utc_offset_minutes", 540).put("device", new JSONObject().put("name", "Pixel 9"));
    List<JSONObject> out = HealthMapping.batches(header, List.of(), null, new ArrayList<>());
    assertEquals(1, out.size());
    assertEquals(540, out.get(0).getInt("utc_offset_minutes"));
    assertEquals("Pixel 9", out.get(0).getJSONObject("device").getString("name"));
    assertEquals(0, out.get(0).getJSONArray("workouts").length());
    assertEquals(0, out.get(0).getJSONArray("sleep").length());
    assertEquals(0, out.get(0).getJSONArray("metrics").length());
  }

  @Test
  public void batchesRespectCountLimitsKeepOrderAndRepeatTheHeader() throws Exception {
    JSONObject header = new JSONObject().put("utc_offset_minutes", -300);
    List<JSONObject> workouts = items("w", 3);
    List<JSONObject> sleep = items("s", 1);
    List<JSONObject> metrics = items("m", 7);
    List<JSONObject> out = HealthMapping.batches(header, workouts, sleep, metrics, 2, 2, 3, 1_000_000);
    // 운동 2 | 운동 1 + 수면 1 + 지표 3 | 지표 3 | 지표 1
    assertEquals(4, out.size());
    assertEquals("[2, 0, 0]", counts(out.get(0)));
    assertEquals("[1, 1, 3]", counts(out.get(1)));
    assertEquals("[0, 0, 3]", counts(out.get(2)));
    assertEquals("[0, 0, 1]", counts(out.get(3)));
    List<String> ids = new ArrayList<>();
    for (JSONObject batch : out) {
      assertEquals(-300, batch.getInt("utc_offset_minutes"));
      for (String key : new String[] { "workouts", "sleep", "metrics" }) {
        JSONArray list = batch.getJSONArray(key);
        for (int i = 0; i < list.length(); i++) ids.add(list.getJSONObject(i).getString("id"));
      }
    }
    assertEquals(List.of("w0", "w1", "w2", "s0", "m0", "m1", "m2", "m3", "m4", "m5", "m6"), ids);
  }

  @Test
  public void batchesAlsoSplitBySize() throws Exception {
    List<JSONObject> metrics = items("m", 10);
    int one = metrics.get(0).toString().length();
    List<JSONObject> out = HealthMapping.batches(new JSONObject(), null, null, metrics, 100, 100, 100, 40 + 2 + (one + 1) * 4);
    int total = 0;
    for (JSONObject batch : out) {
      assertTrue(batch.toString().length() < 40 + 2 + (one + 1) * 4 + 60);
      total += batch.getJSONArray("metrics").length();
    }
    assertTrue(out.size() >= 3);
    assertEquals(10, total);
    // 상한보다 큰 기록 하나도 빈 묶음 없이 혼자 간다.
    List<JSONObject> huge = HealthMapping.batches(new JSONObject(), null, null, items("big", 2), 100, 100, 100, 10);
    assertEquals(2, huge.size());
  }

  @Test
  public void defaultLimitsMatchTheServer() {
    // apps/server/src/modules/wellness/wellness.types.ts BATCH_LIMITS
    assertEquals(2_000, HealthMapping.MAX_WORKOUTS);
    assertEquals(2_000, HealthMapping.MAX_SLEEP);
    assertEquals(20_000, HealthMapping.MAX_METRICS);
  }

  private static Instant at(String iso) {
    return Instant.parse(iso);
  }

  private static List<JSONObject> items(String prefix, int n) {
    List<JSONObject> out = new ArrayList<>();
    for (int i = 0; i < n; i++) out.add(HealthMapping.obj("id", prefix + i, "value", i));
    return out;
  }

  private static String counts(JSONObject batch) throws Exception {
    return "[" + batch.getJSONArray("workouts").length() + ", " + batch.getJSONArray("sleep").length() + ", "
        + batch.getJSONArray("metrics").length() + "]";
  }

  /** 키 순서를 고정한 JSON — 비교용. */
  private static String sorted(JSONObject o) throws Exception {
    StringBuilder out = new StringBuilder("{");
    for (String key : new String[] { "metric", "at", "id", "value", "app" }) {
      if (out.length() > 1) out.append(',');
      out.append(JSONObject.quote(key)).append(':');
      Object v = o.get(key);
      out.append(v instanceof String ? JSONObject.quote((String) v) : String.valueOf(v));
    }
    assertEquals(5, o.length());
    return out.append('}').toString();
  }
}

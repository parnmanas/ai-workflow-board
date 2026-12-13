package com.parnmanas.awb.health;

import android.app.Activity;
import android.content.pm.PackageManager;
import android.health.connect.HealthConnectException;
import android.health.connect.HealthConnectManager;
import android.health.connect.InsertRecordsResponse;
import android.health.connect.TimeInstantRangeFilter;
import android.health.connect.datatypes.ActiveCaloriesBurnedRecord;
import android.health.connect.datatypes.BodyFatRecord;
import android.health.connect.datatypes.Device;
import android.health.connect.datatypes.DistanceRecord;
import android.health.connect.datatypes.ExerciseSessionRecord;
import android.health.connect.datatypes.ExerciseSessionType;
import android.health.connect.datatypes.FloorsClimbedRecord;
import android.health.connect.datatypes.HeartRateRecord;
import android.health.connect.datatypes.HeartRateVariabilityRmssdRecord;
import android.health.connect.datatypes.Metadata;
import android.health.connect.datatypes.OxygenSaturationRecord;
import android.health.connect.datatypes.Record;
import android.health.connect.datatypes.RespiratoryRateRecord;
import android.health.connect.datatypes.RestingHeartRateRecord;
import android.health.connect.datatypes.SleepSessionRecord;
import android.health.connect.datatypes.StepsRecord;
import android.health.connect.datatypes.TotalCaloriesBurnedRecord;
import android.health.connect.datatypes.Vo2MaxRecord;
import android.health.connect.datatypes.WeightRecord;
import android.health.connect.datatypes.units.Energy;
import android.health.connect.datatypes.units.Length;
import android.health.connect.datatypes.units.Mass;
import android.health.connect.datatypes.units.Percentage;
import android.os.Build;
import android.os.Bundle;
import android.os.OutcomeReceiver;
import android.util.Log;
import android.widget.TextView;
import androidx.annotation.RequiresApi;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * 디버그 빌드 전용 — 에뮬레이터의 Health Connect 에 합성 기록(최근 5일의 걸음 · 거리 · 열량 · 층 · 운동 두 번 · 수면 두 밤 ·
 * 체중 · 체지방 · 안정 시 심박 · HRV · 산소포화도 · 호흡수 · VO2 max)을 넣거나 지운다. 실제 사람의 기록은 쓰지 않는다.
 *
 * `adb shell am start -n com.parnmanas.awb/.health.DebugHealthActivity --es op seed`  (쓰기 권한을 처음 한 번 묻는다)
 * `adb shell am start -n com.parnmanas.awb/.health.DebugHealthActivity --es op clear` (이 앱이 쓴 기록만 지운다)
 * `--ef scale 2` 는 걸음 · 거리 · 열량 · 층을 그 배수로 넣는다 — applicationId 만 바꾼 두 번째 디버그 앱으로 같은 시간대에
 * 다른 값을 넣으면, 앱별 하루 합계와 운동 합계가 자기 앱의 기록만 더하는지 볼 수 있다.
 *
 * 결과는 화면과 `adb logcat -s AWB-HealthDebug` 에 건수만 남긴다. clientRecordId 를 붙여 다시 넣어도 늘지 않는다.
 */
@RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
public final class DebugHealthActivity extends Activity {
  private static final String TAG = "AWB-HealthDebug";
  private static final String W = "android.permission.health.WRITE_";
  private static final String[] WRITE = {
      W + "EXERCISE", W + "STEPS", W + "DISTANCE", W + "ACTIVE_CALORIES_BURNED", W + "TOTAL_CALORIES_BURNED",
      W + "FLOORS_CLIMBED", W + "SLEEP", W + "HEART_RATE", W + "RESTING_HEART_RATE", W + "HEART_RATE_VARIABILITY",
      W + "WEIGHT", W + "BODY_FAT", W + "OXYGEN_SATURATION", W + "RESPIRATORY_RATE", W + "VO2_MAX" };
  private static final List<Class<? extends Record>> TYPES = Arrays.asList(
      StepsRecord.class, DistanceRecord.class, ActiveCaloriesBurnedRecord.class, TotalCaloriesBurnedRecord.class,
      FloorsClimbedRecord.class, ExerciseSessionRecord.class, HeartRateRecord.class, SleepSessionRecord.class,
      RestingHeartRateRecord.class, HeartRateVariabilityRmssdRecord.class, WeightRecord.class, BodyFatRecord.class,
      OxygenSaturationRecord.class, RespiratoryRateRecord.class, Vo2MaxRecord.class);

  private final ZoneId zone = ZoneId.systemDefault();
  private TextView out;
  private String op = "seed";
  private double scale = 1;

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    out = new TextView(this);
    int pad = Math.round(24 * getResources().getDisplayMetrics().density);
    out.setPadding(pad, pad * 3, pad, pad);
    out.setTextSize(16);
    setContentView(out);
    String requested = getIntent().getStringExtra("op");
    if (requested != null) op = requested;
    scale = getIntent().getFloatExtra("scale", 1f);
    List<String> missing = new ArrayList<>();
    for (String p : WRITE) if (checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) missing.add(p);
    if ("seed".equals(op) && !missing.isEmpty()) {
      show("쓰기 권한을 묻는 중…");
      requestPermissions(missing.toArray(new String[0]), 1);
    } else {
      start();
    }
  }

  @Override
  public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults);
    start();
  }

  private void start() {
    HealthConnectManager hc = getSystemService(HealthConnectManager.class);
    Executors.newSingleThreadExecutor().execute(() -> {
      String result;
      try {
        result = "clear".equals(op) ? clear(hc) : seed(hc);
      } catch (Exception e) {
        Throwable cause = e instanceof ExecutionException && e.getCause() != null ? e.getCause() : e;
        result = "failed: " + cause.getClass().getSimpleName()
            + (cause instanceof HealthConnectException ? " code=" + ((HealthConnectException) cause).getErrorCode() : "");
      }
      Log.i(TAG, op + " → " + result);
      final String text = op + " → " + result;
      runOnUiThread(() -> show(text));
    });
  }

  private void show(String text) {
    out.setText(text);
  }

  private String clear(HealthConnectManager hc) throws Exception {
    Instant now = Instant.now();
    TimeInstantRangeFilter all = new TimeInstantRangeFilter.Builder()
        .setStartTime(now.minus(Duration.ofDays(120))).setEndTime(now.plus(Duration.ofDays(1))).build();
    for (Class<? extends Record> type : TYPES) {
      CompletableFuture<Void> done = new CompletableFuture<>();
      hc.deleteRecords(type, all, Runnable::run, receiver(done));
      done.get(60, TimeUnit.SECONDS);
    }
    return "cleared " + TYPES.size() + " types";
  }

  private String seed(HealthConnectManager hc) throws Exception {
    Instant now = Instant.now();
    List<Record> records = new ArrayList<>();
    Device watch = new Device.Builder().setManufacturer("Synthetic").setModel("Test Watch").setType(Device.DEVICE_TYPE_WATCH).build();
    for (int d = 0; d <= 4; d++) {
      interval(records, now, "steps-am-" + d, at(d, 7, 0), at(d, 7, 30), "steps", 1200 + d * 10);
      interval(records, now, "steps-noon-" + d, at(d, 12, 0), at(d, 13, 0), "steps", 3400);
      interval(records, now, "steps-pm-" + d, at(d, 18, 0), at(d, 18, 45), "steps", 2100);
      interval(records, now, "dist-am-" + d, at(d, 7, 0), at(d, 7, 30), "distance", 900);
      interval(records, now, "dist-noon-" + d, at(d, 12, 0), at(d, 13, 0), "distance", 2550);
      interval(records, now, "active-am-" + d, at(d, 7, 0), at(d, 7, 30), "active", 120);
      interval(records, now, "active-pm-" + d, at(d, 18, 0), at(d, 18, 45), "active", 210);
      interval(records, now, "floors-" + d, at(d, 10, 0), at(d, 10, 5), "floors", 8);
      if (d > 0) interval(records, now, "total-" + d, at(d, 0, 0), at(d - 1, 0, 0), "total", 2200);
      instant(records, now, "rhr-" + d, at(d, 6, 0), "resting_hr", 55 + d);
      instant(records, now, "hrv-" + d, at(d, 6, 0), "hrv", 46.5 - d);
    }
    // 자정을 넘는 걸음 — 두 날에 나뉘어야 한다.
    interval(records, now, "steps-midnight", at(1, 23, 30), at(0, 0, 30), "steps", 600);
    // 달리기(2일 전) — 같은 앱이 남긴 걸음 · 거리 · 활동 열량 · 심박이 운동 합계가 된다.
    Instant runStart = at(2, 6, 0);
    Instant runEnd = at(2, 6, 35);
    records.add(new ExerciseSessionRecord.Builder(meta("run", watch), runStart, runEnd, ExerciseSessionType.EXERCISE_SESSION_TYPE_RUNNING)
        .setTitle("Synthetic run").setStartZoneOffset(offset(runStart)).setEndZoneOffset(offset(runEnd)).build());
    interval(records, now, "run-steps", runStart, runEnd, "steps", 4200);
    interval(records, now, "run-dist", runStart, runEnd, "distance", 5000);
    interval(records, now, "run-active", runStart, runEnd, "active", 350);
    records.add(heartRate("run-hr", runStart, runEnd, 120, 160));
    // 근력 운동(어제) — 심박만.
    Instant liftStart = at(1, 19, 0);
    Instant liftEnd = at(1, 19, 40);
    records.add(new ExerciseSessionRecord.Builder(meta("lift", watch), liftStart, liftEnd,
        ExerciseSessionType.EXERCISE_SESSION_TYPE_STRENGTH_TRAINING)
        .setStartZoneOffset(offset(liftStart)).setEndZoneOffset(offset(liftEnd)).build());
    records.add(heartRate("lift-hr", liftStart, liftEnd, 95, 135));
    // 수면 두 밤(단계 포함) — 어제 아침과 사흘 전 아침에 끝난다(달리기와 겹치지 않게).
    records.add(sleep("night-1", 1));
    records.add(sleep("night-3", 3));
    instant(records, now, "weight-0", at(0, 7, 10), "weight", 72.4);
    instant(records, now, "weight-3", at(3, 7, 10), "weight", 72.9);
    instant(records, now, "fat-0", at(0, 7, 10), "body_fat", 18.5);
    instant(records, now, "spo2-1", at(1, 3, 0), "spo2", 96.5);
    instant(records, now, "resp-1", at(1, 3, 0), "respiratory", 14.2);
    instant(records, now, "vo2-2", at(2, 6, 40), "vo2max", 46.3);

    CompletableFuture<InsertRecordsResponse> done = new CompletableFuture<>();
    hc.insertRecords(records, Runnable::run, receiver(done));
    int inserted = done.get(60, TimeUnit.SECONDS).getRecords().size();
    return "seeded " + inserted + " records";
  }

  // ─── 만들기 ─────────────────────────────────────────────────────────────

  private Instant at(int daysAgo, int hour, int minute) {
    return LocalDate.now(zone).minusDays(daysAgo).atTime(hour, minute).atZone(zone).toInstant();
  }

  private ZoneOffset offset(Instant t) {
    return zone.getRules().getOffset(t);
  }

  private static Metadata meta(String key, Device device) {
    Metadata.Builder b = new Metadata.Builder().setClientRecordId("awb-debug-" + key).setClientRecordVersion(1);
    if (device != null) b.setDevice(device);
    return b.build();
  }

  /** 끝이 아직 오지 않은 기록은 넣지 않는다(Health Connect 가 미래 시각을 거절한다). */
  private void interval(List<Record> out, Instant now, String key, Instant s, Instant e, String kind, double v) {
    if (e.isAfter(now)) return;
    v *= scale;
    Metadata m = meta(key, null);
    ZoneOffset so = offset(s);
    ZoneOffset eo = offset(e);
    switch (kind) {
      case "steps":
        out.add(new StepsRecord.Builder(m, s, e, (long) v).setStartZoneOffset(so).setEndZoneOffset(eo).build());
        break;
      case "distance":
        out.add(new DistanceRecord.Builder(m, s, e, Length.fromMeters(v)).setStartZoneOffset(so).setEndZoneOffset(eo).build());
        break;
      case "active":
        // 프레임워크 Energy 는 작은 칼로리(cal) — v kcal = v * 1000 cal.
        out.add(new ActiveCaloriesBurnedRecord.Builder(m, s, e, Energy.fromCalories(v * 1000))
            .setStartZoneOffset(so).setEndZoneOffset(eo).build());
        break;
      case "total":
        out.add(new TotalCaloriesBurnedRecord.Builder(m, s, e, Energy.fromCalories(v * 1000))
            .setStartZoneOffset(so).setEndZoneOffset(eo).build());
        break;
      case "floors":
        out.add(new FloorsClimbedRecord.Builder(m, s, e, v).setStartZoneOffset(so).setEndZoneOffset(eo).build());
        break;
      default:
        throw new IllegalArgumentException(kind);
    }
  }

  private void instant(List<Record> out, Instant now, String key, Instant t, String kind, double v) {
    if (t.isAfter(now)) return;
    Metadata m = meta(key, null);
    ZoneOffset o = offset(t);
    switch (kind) {
      case "resting_hr":
        out.add(new RestingHeartRateRecord.Builder(m, t, (long) v).setZoneOffset(o).build());
        break;
      case "hrv":
        out.add(new HeartRateVariabilityRmssdRecord.Builder(m, t, v).setZoneOffset(o).build());
        break;
      case "weight":
        out.add(new WeightRecord.Builder(m, t, Mass.fromGrams(v * 1000)).setZoneOffset(o).build());
        break;
      case "body_fat":
        out.add(new BodyFatRecord.Builder(m, t, Percentage.fromValue(v)).setZoneOffset(o).build());
        break;
      case "spo2":
        out.add(new OxygenSaturationRecord.Builder(m, t, Percentage.fromValue(v)).setZoneOffset(o).build());
        break;
      case "respiratory":
        out.add(new RespiratoryRateRecord.Builder(m, t, v).setZoneOffset(o).build());
        break;
      case "vo2max":
        out.add(new Vo2MaxRecord.Builder(m, t, Vo2MaxRecord.Vo2MaxMeasurementMethod.MEASUREMENT_METHOD_OTHER, v)
            .setZoneOffset(o).build());
        break;
      default:
        throw new IllegalArgumentException(kind);
    }
  }

  /** 1분마다 low → high 로 오르는 심박. */
  private Record heartRate(String key, Instant s, Instant e, int low, int high) {
    List<HeartRateRecord.HeartRateSample> samples = new ArrayList<>();
    long minutes = Math.max(1, Duration.between(s, e).toMinutes());
    for (long i = 0; i < minutes; i++) {
      samples.add(new HeartRateRecord.HeartRateSample(low + (high - low) * i / minutes, s.plus(Duration.ofMinutes(i))));
    }
    return new HeartRateRecord.Builder(meta(key, null), s, e, samples).setStartZoneOffset(offset(s)).setEndZoneOffset(offset(e)).build();
  }

  /** daysAgo 날 아침에 끝나는 밤 — 전날 23:10 부터 06:40 까지(daysAgo ≥ 1 — 끝이 지났다). */
  private Record sleep(String key, int daysAgo) {
    Instant start = at(daysAgo + 1, 23, 10);
    int[][] plan = {
        { SleepSessionRecord.StageType.STAGE_TYPE_SLEEPING_LIGHT, 80 },
        { SleepSessionRecord.StageType.STAGE_TYPE_SLEEPING_DEEP, 70 },
        { SleepSessionRecord.StageType.STAGE_TYPE_SLEEPING_REM, 50 },
        { SleepSessionRecord.StageType.STAGE_TYPE_SLEEPING_LIGHT, 90 },
        { SleepSessionRecord.StageType.STAGE_TYPE_AWAKE, 10 },
        { SleepSessionRecord.StageType.STAGE_TYPE_SLEEPING_DEEP, 50 },
        { SleepSessionRecord.StageType.STAGE_TYPE_SLEEPING_REM, 60 },
        { SleepSessionRecord.StageType.STAGE_TYPE_SLEEPING_LIGHT, 40 } };
    List<SleepSessionRecord.Stage> stages = new ArrayList<>();
    Instant cursor = start;
    for (int[] step : plan) {
      Instant next = cursor.plus(Duration.ofMinutes(step[1]));
      stages.add(new SleepSessionRecord.Stage(cursor, next, step[0]));
      cursor = next;
    }
    return new SleepSessionRecord.Builder(meta(key, null), start, cursor).setStages(stages)
        .setStartZoneOffset(offset(start)).setEndZoneOffset(offset(cursor)).build();
  }

  private static <R> OutcomeReceiver<R, HealthConnectException> receiver(CompletableFuture<R> done) {
    return new OutcomeReceiver<R, HealthConnectException>() {
      @Override
      public void onResult(R result) {
        done.complete(result);
      }

      @Override
      public void onError(HealthConnectException error) {
        done.completeExceptionally(error);
      }
    };
  }
}

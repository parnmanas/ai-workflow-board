package com.parnmanas.awb.health;

import android.health.connect.AggregateRecordsRequest;
import android.health.connect.AggregateRecordsResponse;
import android.health.connect.HealthConnectException;
import android.health.connect.HealthConnectManager;
import android.health.connect.ReadRecordsRequestUsingFilters;
import android.health.connect.ReadRecordsResponse;
import android.health.connect.TimeInstantRangeFilter;
import android.health.connect.datatypes.ActiveCaloriesBurnedRecord;
import android.health.connect.datatypes.AggregationType;
import android.health.connect.datatypes.BodyFatRecord;
import android.health.connect.datatypes.DataOrigin;
import android.health.connect.datatypes.Device;
import android.health.connect.datatypes.DistanceRecord;
import android.health.connect.datatypes.ExerciseSessionRecord;
import android.health.connect.datatypes.ExerciseSessionType;
import android.health.connect.datatypes.FloorsClimbedRecord;
import android.health.connect.datatypes.HeartRateRecord;
import android.health.connect.datatypes.HeartRateVariabilityRmssdRecord;
import android.health.connect.datatypes.InstantRecord;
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
import android.os.Build;
import android.os.OutcomeReceiver;
import androidx.annotation.RequiresApi;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.Executor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Health Connect(프레임워크 API, Android 14+)에서 기간 안의 기록을 읽어 수신 형식으로 바꾼다.
 *
 * 받은 권한의 종류만 읽는다. 쌓이는 값(걸음 · 거리 · 열량 · 층)은 원본 기록을 읽어 현지 날짜 · 앱별로 더하고
 * (HealthMapping.DailySums), 측정값은 한 건씩, 운동 합계는 그 운동을 기록한 앱의 기록만 집계 API 로 더한다.
 * 총 소모 열량은 집계 API 를 쓰지 않는다 — 기록이 없는 시간을 기초대사량으로 채워 없던 값을 만든다.
 *
 * 동기 호출이다 — UI 스레드에서 부르지 말 것. 값은 로그에 남기지 않는다.
 */
@RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
final class HealthReader {
  /** 프레임워크 페이지 상한. */
  private static final int PAGE_SIZE = 5000;
  /** 한 종류에서 읽을 최대 기록 — 끝없는 페이지에 묶이지 않게. 30일 분 단위 걸음(43,200)도 넉넉히 들어간다. */
  private static final int MAX_RECORDS_PER_TYPE = 200_000;
  private static final long CALL_TIMEOUT_S = 60;

  /** 읽기를 멈춰야 하는 실패 — code 는 화면에 보일 고정 코드. */
  static final class Failure extends Exception {
    final String code;

    Failure(String code, Throwable cause) {
      super(code, cause);
      this.code = code;
    }
  }

  /** 수신 형식으로 바꾼 기록. */
  static final class Data {
    final List<JSONObject> workouts = new ArrayList<>();
    final List<JSONObject> sleep = new ArrayList<>();
    final List<JSONObject> metrics = new ArrayList<>();
  }

  /** 운동의 총 소모 열량을 원본 기록에서 더하려고 들고 있는 구간 — 값은 kcal. */
  private static final class Span {
    final String app;
    final Instant start;
    final Instant end;
    final double kcal;

    Span(String app, Instant start, Instant end, double kcal) {
      this.app = app;
      this.start = start;
      this.end = end;
      this.kcal = kcal;
    }
  }

  private interface Each<T> {
    void accept(T record);
  }

  private interface Call<R> {
    void start(OutcomeReceiver<R, HealthConnectException> receiver);
  }

  private final HealthConnectManager hc;
  private final Set<String> granted;
  private final Executor direct = Runnable::run;
  private final Map<Integer, String> exerciseNames =
      HealthMapping.constantNames(ExerciseSessionType.class, "EXERCISE_SESSION_TYPE_");
  private final Map<Integer, String> stageNames =
      HealthMapping.constantNames(SleepSessionRecord.StageType.class, "STAGE_TYPE_");

  HealthReader(HealthConnectManager hc, Set<String> granted) {
    this.hc = hc;
    this.granted = granted;
  }

  private boolean has(String permission) {
    return granted.contains(permission);
  }

  /** fromDay(그 날 0시, zone 기준)부터 now 까지. */
  Data read(LocalDate fromDay, ZoneId zone, Instant now) throws Failure, InterruptedException {
    Instant from = fromDay.atStartOfDay(zone).toInstant();
    // 가장자리 날을 채우려고 앞을 더 읽는다 — 다른 시간대에서 남긴 기록도 그 날짜 전체가 들어온다(최대 26시간 차).
    Instant sumsFrom = from.minus(Duration.ofDays(2));
    // 전날 저녁에 시작한 수면 · 운동
    Instant sessionsFrom = from.minus(Duration.ofDays(1));
    Data data = new Data();

    HealthMapping.DailySums sums = new HealthMapping.DailySums();
    List<Span> totalCalories = new ArrayList<>();
    if (has(HealthAccess.STEPS)) {
      forEach(StepsRecord.class, sumsFrom, now, r ->
          sums.add("steps", app(r), r.getStartTime(), r.getEndTime(), r.getStartZoneOffset(), r.getCount()));
    }
    if (has(HealthAccess.DISTANCE)) {
      forEach(DistanceRecord.class, sumsFrom, now, r ->
          sums.add("distance", app(r), r.getStartTime(), r.getEndTime(), r.getStartZoneOffset(), r.getDistance().getInMeters()));
    }
    if (has(HealthAccess.ACTIVE_CALORIES)) {
      forEach(ActiveCaloriesBurnedRecord.class, sumsFrom, now, r -> sums.add("active_kcal", app(r), r.getStartTime(),
          r.getEndTime(), r.getStartZoneOffset(), HealthMapping.kcalFromCalories(r.getEnergy().getInCalories())));
    }
    if (has(HealthAccess.TOTAL_CALORIES)) {
      forEach(TotalCaloriesBurnedRecord.class, sumsFrom, now, r -> {
        double kcal = HealthMapping.kcalFromCalories(r.getEnergy().getInCalories());
        sums.add("total_kcal", app(r), r.getStartTime(), r.getEndTime(), r.getStartZoneOffset(), kcal);
        totalCalories.add(new Span(app(r), r.getStartTime(), r.getEndTime(), kcal));
      });
    }
    if (has(HealthAccess.FLOORS)) {
      forEach(FloorsClimbedRecord.class, sumsFrom, now, r ->
          sums.add("floors", app(r), r.getStartTime(), r.getEndTime(), r.getStartZoneOffset(), r.getFloors()));
    }
    data.metrics.addAll(sums.toJson(fromDay.toString()));

    if (has(HealthAccess.RESTING_HEART_RATE)) {
      points(data, RestingHeartRateRecord.class, "resting_hr", from, now, r -> (double) r.getBeatsPerMinute());
    }
    if (has(HealthAccess.HRV)) {
      points(data, HeartRateVariabilityRmssdRecord.class, "hrv", from, now, HeartRateVariabilityRmssdRecord::getHeartRateVariabilityMillis);
    }
    if (has(HealthAccess.WEIGHT)) {
      points(data, WeightRecord.class, "weight", from, now, r -> HealthMapping.kgFromGrams(r.getWeight().getInGrams()));
    }
    if (has(HealthAccess.BODY_FAT)) {
      points(data, BodyFatRecord.class, "body_fat", from, now, r -> r.getPercentage().getValue());
    }
    if (has(HealthAccess.SPO2)) {
      points(data, OxygenSaturationRecord.class, "spo2", from, now, r -> r.getPercentage().getValue());
    }
    if (has(HealthAccess.RESPIRATORY_RATE)) {
      points(data, RespiratoryRateRecord.class, "respiratory_rate", from, now, RespiratoryRateRecord::getRate);
    }
    if (has(HealthAccess.VO2_MAX)) {
      points(data, Vo2MaxRecord.class, "vo2max", from, now, Vo2MaxRecord::getVo2MillilitersPerMinuteKilogram);
    }

    if (has(HealthAccess.SLEEP)) {
      forEach(SleepSessionRecord.class, sessionsFrom, now, r -> data.sleep.add(sleep(r)));
    }
    if (has(HealthAccess.EXERCISE)) {
      List<ExerciseSessionRecord> sessions = new ArrayList<>();
      forEach(ExerciseSessionRecord.class, sessionsFrom, now, sessions::add);
      for (ExerciseSessionRecord s : sessions) data.workouts.add(workout(s, totalCalories));
    }
    return data;
  }

  // ─── 기록 → 수신 형식 ───────────────────────────────────────────────────

  private interface Value<T> {
    double of(T record);
  }

  private <T extends InstantRecord> void points(Data data, Class<T> type, String metric, Instant from, Instant to,
      Value<T> value) throws Failure, InterruptedException {
    forEach(type, from, to, r -> {
      JSONObject point = HealthMapping.point(metric, r.getMetadata().getId(), r.getTime(), r.getZoneOffset(),
          value.of(r), app(r));
      if (point != null) data.metrics.add(point);
    });
  }

  private JSONObject sleep(SleepSessionRecord r) {
    ZoneOffset offset = r.getStartZoneOffset();
    List<SleepSessionRecord.Stage> stages = new ArrayList<>(r.getStages());
    stages.sort(Comparator.comparing(SleepSessionRecord.Stage::getStartTime));
    JSONArray out = new JSONArray();
    for (SleepSessionRecord.Stage s : stages) {
      out.put(HealthMapping.stage(HealthMapping.nameOf(stageNames, s.getType(), "STAGE_TYPE_UNKNOWN"),
          s.getStartTime(), s.getEndTime(), offset));
    }
    return HealthMapping.sleep(r.getMetadata().getId(), app(r), r.getStartTime(), r.getEndTime(), offset, out);
  }

  /** 운동 한 건 — 합계는 그 운동을 기록한 앱의 기록만 운동 시간 안에서 더한다. */
  private JSONObject workout(ExerciseSessionRecord s, List<Span> totalCalories) throws Failure, InterruptedException {
    String app = app(s);
    DataOrigin origin = s.getMetadata().getDataOrigin();
    TimeInstantRangeFilter range = range(s.getStartTime(), s.getEndTime());
    Long steps = null;
    Long avgHr = null;
    Long maxHr = null;
    if (has(HealthAccess.STEPS) || has(HealthAccess.HEART_RATE)) {
      AggregateRecordsRequest.Builder<Long> b = new AggregateRecordsRequest.Builder<Long>(range).addDataOriginsFilter(origin);
      if (has(HealthAccess.STEPS)) b.addAggregationType(StepsRecord.STEPS_COUNT_TOTAL);
      if (has(HealthAccess.HEART_RATE)) {
        b.addAggregationType(HeartRateRecord.BPM_AVG);
        b.addAggregationType(HeartRateRecord.BPM_MAX);
      }
      AggregateRecordsRequest<Long> request = b.build();
      AggregateRecordsResponse<Long> totals = await(receiver -> hc.aggregate(request, direct, receiver));
      if (has(HealthAccess.STEPS)) steps = totals.get(StepsRecord.STEPS_COUNT_TOTAL);
      if (has(HealthAccess.HEART_RATE)) {
        avgHr = totals.get(HeartRateRecord.BPM_AVG);
        maxHr = totals.get(HeartRateRecord.BPM_MAX);
      }
    }
    Double distance = null;
    if (has(HealthAccess.DISTANCE)) {
      Length length = aggregate(range, origin, DistanceRecord.DISTANCE_TOTAL);
      if (length != null) distance = length.getInMeters();
    }
    Double kcal = null;
    if (has(HealthAccess.ACTIVE_CALORIES)) {
      Energy energy = aggregate(range, origin, ActiveCaloriesBurnedRecord.ACTIVE_CALORIES_TOTAL);
      if (energy != null) kcal = HealthMapping.kcalFromCalories(energy.getInCalories());
    }
    if ((kcal == null || kcal <= 0) && has(HealthAccess.TOTAL_CALORIES)) {
      double sum = 0;
      for (Span span : totalCalories) {
        if (span.app.equals(app)) sum += HealthMapping.workoutShare(span.start, span.end, span.kcal, s.getStartTime(), s.getEndTime());
      }
      if (sum > 0) kcal = sum;
    }
    CharSequence title = s.getTitle();
    return HealthMapping.workout(s.getMetadata().getId(), app,
        HealthMapping.nameOf(exerciseNames, s.getExerciseType(), "EXERCISE_SESSION_TYPE_UNKNOWN"),
        title == null ? null : title.toString(), s.getStartTime(), s.getEndTime(), s.getStartZoneOffset(),
        distance, kcal, avgHr, maxHr, steps, device(s));
  }

  private static String app(Record r) {
    DataOrigin origin = r.getMetadata().getDataOrigin();
    String name = origin == null ? null : origin.getPackageName();
    return name == null ? "" : name;
  }

  /** "제조사 모델" — 기록에 기기 정보가 없으면 null. */
  private static String device(Record r) {
    Device d = r.getMetadata().getDevice();
    if (d == null) return null;
    String maker = d.getManufacturer() == null ? "" : d.getManufacturer().trim();
    String model = d.getModel() == null ? "" : d.getModel().trim();
    if (model.toLowerCase(Locale.ROOT).startsWith(maker.toLowerCase(Locale.ROOT))) maker = "";
    String name = (maker + " " + model).trim();
    return name.isEmpty() ? null : name;
  }

  // ─── Health Connect 호출 ────────────────────────────────────────────────

  private static TimeInstantRangeFilter range(Instant from, Instant to) {
    return new TimeInstantRangeFilter.Builder().setStartTime(from).setEndTime(to).build();
  }

  private <T> T aggregate(TimeInstantRangeFilter range, DataOrigin origin, AggregationType<T> type)
      throws Failure, InterruptedException {
    AggregateRecordsRequest<T> request = new AggregateRecordsRequest.Builder<T>(range)
        .addDataOriginsFilter(origin).addAggregationType(type).build();
    AggregateRecordsResponse<T> response = await(receiver -> hc.aggregate(request, direct, receiver));
    return response.get(type);
  }

  /** 기간 안의 기록을 페이지마다 넘긴다(시작 시각 순). */
  private <T extends Record> void forEach(Class<T> type, Instant from, Instant to, Each<T> each)
      throws Failure, InterruptedException {
    long pageToken = -1;
    int seen = 0;
    do {
      ReadRecordsRequestUsingFilters.Builder<T> b = new ReadRecordsRequestUsingFilters.Builder<>(type)
          .setTimeRangeFilter(range(from, to))
          .setPageSize(PAGE_SIZE);
      // 다음 페이지는 토큰만 — 토큰과 정렬을 함께 주면 프레임워크가 거절한다.
      if (pageToken != -1) b.setPageToken(pageToken);
      ReadRecordsRequestUsingFilters<T> request = b.build();
      ReadRecordsResponse<T> page = await(receiver -> hc.readRecords(request, direct, receiver));
      for (T record : page.getRecords()) each.accept(record);
      seen += page.getRecords().size();
      pageToken = page.getNextPageToken();
    } while (pageToken != -1 && seen < MAX_RECORDS_PER_TYPE);
  }

  /** 비동기 API → 동기. 횟수 제한은 rate_limited, 나머지 실패는 health_connect 로 멈춘다. */
  private <R> R await(Call<R> call) throws Failure, InterruptedException {
    CompletableFuture<R> result = new CompletableFuture<>();
    try {
      call.start(new OutcomeReceiver<R, HealthConnectException>() {
        @Override
        public void onResult(R value) {
          result.complete(value);
        }

        @Override
        public void onError(HealthConnectException error) {
          result.completeExceptionally(error);
        }
      });
      return result.get(CALL_TIMEOUT_S, TimeUnit.SECONDS);
    } catch (ExecutionException e) {
      throw failure(e.getCause());
    } catch (TimeoutException e) {
      throw new Failure("health_connect", e);
    } catch (RuntimeException e) {
      // 권한을 그새 거뒀거나(SecurityException) 앱이 화면에서 내려가 백그라운드 읽기가 막혔다.
      throw failure(e);
    }
  }

  private static Failure failure(Throwable cause) {
    if (cause instanceof HealthConnectException
        && ((HealthConnectException) cause).getErrorCode() == HealthConnectException.ERROR_RATE_LIMIT_EXCEEDED) {
      return new Failure("rate_limited", cause);
    }
    return new Failure("health_connect", cause);
  }
}

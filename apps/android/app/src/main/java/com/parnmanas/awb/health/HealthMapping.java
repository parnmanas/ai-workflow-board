package com.parnmanas.awb.health;

import java.lang.reflect.Field;
import java.lang.reflect.Modifier;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Health Connect 기록 → AWB 수신 형식(`WellnessBatch`, 서버 modules/wellness/wellness.types.ts).
 *
 * android.* 를 쓰지 않아 JVM 단위 테스트로 고정한다(HealthMappingTest). Health Connect 를 읽는 쪽(HealthReader)은
 * 기록에서 시각 · 오프셋 · 값 · 출처 앱만 꺼내 여기로 넘긴다.
 */
public final class HealthMapping {
  /** 서버 BATCH_LIMITS 와 같다 — 넘으면 서버가 묶음 전체를 거절한다. */
  public static final int MAX_WORKOUTS = 2_000;
  public static final int MAX_SLEEP = 2_000;
  public static final int MAX_METRICS = 20_000;
  /** 요청 한 번의 본문 상한(글자) — 서버 JSON 상한(10MB)보다 넉넉히 작게 나눈다. */
  public static final int MAX_BODY_CHARS = 2_000_000;
  /** 첫 동기화가 읽는 날 수(오늘 포함) — Health Connect 가 기록 권한 없이 내주는 기본 기간(30일)과 같다. */
  public static final int FIRST_SYNC_DAYS = 30;
  /** 다음 동기화부터 다시 읽는 날 수(오늘 포함) — 늦게 동기화된 기록을 잡는다. */
  public static final int RESYNC_DAYS = 3;

  private HealthMapping() {}

  // ─── 시각 ──────────────────────────────────────────────────────────────

  /** 오프셋이 붙은 ISO 8601(밀리초까지) — 예: 2026-12-13T06:10:00+09:00, UTC 는 Z. */
  public static String iso(Instant at, ZoneOffset offset) {
    return DateTimeFormatter.ISO_OFFSET_DATE_TIME.format(
        OffsetDateTime.ofInstant(at.truncatedTo(ChronoUnit.MILLIS), offset == null ? ZoneOffset.UTC : offset));
  }

  public static int offsetMinutes(ZoneOffset offset) {
    return offset == null ? 0 : offset.getTotalSeconds() / 60;
  }

  /** 그 시각의 현지 날짜(YYYY-MM-DD). */
  public static String localDate(Instant at, ZoneOffset offset) {
    return LocalDateTime.ofInstant(at, offset == null ? ZoneOffset.UTC : offset).toLocalDate().toString();
  }

  /**
   * 이번 동기화가 다시 읽기 시작할 현지 날짜. 처음이면 30일(오늘 포함), 그다음은 마지막 성공 이틀 전과 최근 3일 중
   * 이른 날부터 — 며칠 앱을 열지 않았어도 빈 날이 생기지 않는다. 30일보다 앞서지는 않는다.
   */
  public static LocalDate syncStartDay(LocalDate today, LocalDate lastSuccessDay) {
    LocalDate earliest = today.minusDays(FIRST_SYNC_DAYS - 1);
    if (lastSuccessDay == null) return earliest;
    LocalDate recent = today.minusDays(RESYNC_DAYS - 1);
    LocalDate fromLast = lastSuccessDay.minusDays(RESYNC_DAYS - 1);
    LocalDate start = fromLast.isBefore(recent) ? fromLast : recent;
    return start.isBefore(earliest) ? earliest : start;
  }

  // ─── 이름 · 단위 ────────────────────────────────────────────────────────

  /**
   * 상수 이름 표 — 프레임워크 상수 클래스(ExerciseSessionType · SleepSessionRecord.StageType)의
   * `public static final int` 중 prefix 로 시작하는 것. 숫자를 베껴 두지 않아 플랫폼이 새 종류를 더해도 이름이 맞는다.
   */
  public static Map<Integer, String> constantNames(Class<?> holder, String prefix) {
    Map<Integer, String> out = new HashMap<>();
    for (Field f : holder.getFields()) {
      int m = f.getModifiers();
      if (!Modifier.isStatic(m) || !Modifier.isFinal(m) || f.getType() != int.class || !f.getName().startsWith(prefix)) {
        continue;
      }
      try {
        out.putIfAbsent(f.getInt(null), f.getName());
      } catch (IllegalAccessException ignored) {
        // public 필드만 본다
      }
    }
    return Collections.unmodifiableMap(out);
  }

  public static String nameOf(Map<Integer, String> names, int value, String fallback) {
    String name = names.get(value);
    return name == null ? fallback : name;
  }

  /** 프레임워크 Energy 는 작은 칼로리(cal) 단위다 — kcal = cal / 1000. */
  public static double kcalFromCalories(double calories) {
    return calories / 1000.0;
  }

  /** 프레임워크 Mass 는 그램 단위다. */
  public static double kgFromGrams(double grams) {
    return grams / 1000.0;
  }

  public static double round(double value, int digits) {
    double f = Math.pow(10, digits);
    return Math.round(value * f) / f;
  }

  /** 지표마다 보낼 자릿수 — 걸음 · 심박은 정수, 나머지는 소수 한두 자리. */
  static double roundFor(String metric, double value) {
    switch (metric) {
      case "steps":
      case "resting_hr":
        return Math.round(value);
      case "weight":
      case "body_fat":
      case "spo2":
      case "hrv":
      case "respiratory_rate":
      case "vo2max":
        return round(value, 2);
      default:
        return round(value, 1);
    }
  }

  // ─── 기록 한 건 ─────────────────────────────────────────────────────────

  /** 측정값 한 건 — `{metric, at, id, value, app}`. 값이 수가 아니면 null. */
  public static JSONObject point(String metric, String id, Instant at, ZoneOffset offset, double value, String app) {
    if (!Double.isFinite(value) || id == null || id.isEmpty()) return null;
    return obj("metric", metric, "at", iso(at, offset), "id", id, "value", roundFor(metric, value), "app", app);
  }

  /** 운동 한 건. 없는 값(null · 0 이하)은 싣지 않는다. */
  public static JSONObject workout(String id, String app, String type, String title, Instant start, Instant end,
      ZoneOffset offset, Double distanceM, Double caloriesKcal, Long avgHr, Long maxHr, Long steps, String device) {
    JSONObject o = obj("id", id, "app", app, "type", type,
        "start", iso(start, offset), "end", iso(end, offset), "utc_offset_minutes", offsetMinutes(offset),
        "duration_s", Math.max(0, Duration.between(start, end).getSeconds()));
    if (title != null && !title.trim().isEmpty()) put(o, "title", title.trim());
    if (distanceM != null && distanceM > 0) put(o, "distance_m", round(distanceM, 1));
    if (caloriesKcal != null && caloriesKcal > 0) put(o, "calories_kcal", round(caloriesKcal, 1));
    if (avgHr != null && avgHr > 0) put(o, "avg_hr", avgHr);
    if (maxHr != null && maxHr > 0) put(o, "max_hr", maxHr);
    if (steps != null && steps > 0) put(o, "steps", steps);
    if (device != null && !device.trim().isEmpty()) put(o, "device", device.trim());
    return o;
  }

  /** 수면 한 건 — 단계는 `[{stage, start, end}]`, stage 는 프레임워크 상수 이름(STAGE_TYPE_SLEEPING_DEEP …). */
  public static JSONObject sleep(String id, String app, Instant start, Instant end, ZoneOffset offset, JSONArray stages) {
    JSONObject o = obj("id", id, "app", app, "start", iso(start, offset), "end", iso(end, offset),
        "utc_offset_minutes", offsetMinutes(offset));
    if (stages != null && stages.length() > 0) put(o, "stages", stages);
    return o;
  }

  public static JSONObject stage(String stage, Instant start, Instant end, ZoneOffset offset) {
    return obj("stage", stage, "start", iso(start, offset), "end", iso(end, offset));
  }

  /**
   * 구간 [from, to) 과 겹치는 만큼의 값 — 운동 시간 안의 총 소모 열량처럼 집계 API 를 쓰지 않는 합계에 쓴다.
   * 구간 기록의 값은 시간에 고르게 퍼져 있다고 본다(Health Connect 의 집계와 같다).
   */
  public static double overlapShare(Instant start, Instant end, double value, Instant from, Instant to) {
    if (!Double.isFinite(value) || end == null || !end.isAfter(start)) {
      return !start.isBefore(from) && start.isBefore(to) ? value : 0;
    }
    Instant a = start.isAfter(from) ? start : from;
    Instant b = end.isBefore(to) ? end : to;
    if (!b.isAfter(a)) return 0;
    return value * Duration.between(a, b).toMillis() / (double) Duration.between(start, end).toMillis();
  }

  /**
   * 운동의 총 소모 열량(활동 열량이 없는 앱) — 운동 시간보다 길지 않은 기록만 겹친 만큼 더한다. 하루 전체를 한 건으로 남기는
   * 앱의 기록(기초대사량 포함)을 시간 비율로 운동에 나눠 넣으면 운동하지 않은 시간의 열량이 운동 열량이 된다.
   */
  public static double workoutShare(Instant start, Instant end, double value, Instant from, Instant to) {
    if (end != null && Duration.between(start, end).compareTo(Duration.between(from, to).plusMinutes(1)) > 0) return 0;
    return overlapShare(start, end, value, from, to);
  }

  // ─── 하루 합계 ──────────────────────────────────────────────────────────

  /**
   * 쌓이는 값(걸음 · 거리 · 열량 · 층)의 현지 날짜 · 출처 앱별 합계. 날짜는 기록 자신의 오프셋으로 정하고, 자정을 넘는
   * 기록은 시간 비율로 두 날에 나눈다. 앱마다 따로 더해 서버가 출처를 보이고 그중에서 고른다.
   */
  public static final class DailySums {
    /** metric → date → app → 합계. TreeMap 이라 내보내는 순서가 늘 같다. */
    private final Map<String, Map<String, Map<String, Double>>> sums = new TreeMap<>();

    public void add(String metric, String app, Instant start, Instant end, ZoneOffset offset, double value) {
      if (!Double.isFinite(value) || value <= 0 || start == null) return;
      ZoneOffset zone = offset == null ? ZoneOffset.UTC : offset;
      if (end == null || !end.isAfter(start)) {
        put(metric, localDate(start, zone), app, value);
        return;
      }
      double total = Duration.between(start, end).toMillis();
      Instant cursor = start;
      // 기록 하나가 몇 달에 걸쳐도 끝난다 — 하루씩 나아간다.
      while (cursor.isBefore(end)) {
        LocalDate day = LocalDateTime.ofInstant(cursor, zone).toLocalDate();
        Instant midnight = day.plusDays(1).atStartOfDay().toInstant(zone);
        Instant segmentEnd = midnight.isBefore(end) ? midnight : end;
        put(metric, day.toString(), app, value * Duration.between(cursor, segmentEnd).toMillis() / total);
        cursor = segmentEnd;
      }
    }

    private void put(String metric, String date, String app, double value) {
      sums.computeIfAbsent(metric, k -> new TreeMap<>())
          .computeIfAbsent(date, k -> new TreeMap<>())
          .merge(app == null ? "" : app, value, Double::sum);
    }

    /** `{metric, date, value, app}` 목록 — fromDate 이전 날(읽은 범위의 가장자리라 덜 찼다)과 0 은 뺀다. */
    public List<JSONObject> toJson(String fromDate) {
      List<JSONObject> out = new ArrayList<>();
      for (Map.Entry<String, Map<String, Map<String, Double>>> m : sums.entrySet()) {
        for (Map.Entry<String, Map<String, Double>> d : m.getValue().entrySet()) {
          if (fromDate != null && d.getKey().compareTo(fromDate) < 0) continue;
          for (Map.Entry<String, Double> a : d.getValue().entrySet()) {
            double value = roundFor(m.getKey(), a.getValue());
            if (value <= 0) continue;
            out.add(obj("metric", m.getKey(), "date", d.getKey(), "value", value, "app", a.getKey()));
          }
        }
      }
      return out;
    }
  }

  // ─── 나눠 보내기 ────────────────────────────────────────────────────────

  /**
   * 서버 상한(운동 2000 · 수면 2000 · 지표 20000건)과 본문 크기에 맞춰 여러 묶음으로 나눈다. 묶음마다 머리(header —
   * utc_offset_minutes · device)를 싣는다. 보낼 것이 없어도 빈 묶음 하나를 돌려준다 — 서버가 토큰을 확인하고
   * 마지막 동기화 시각을 남긴다.
   */
  public static List<JSONObject> batches(JSONObject header, List<JSONObject> workouts, List<JSONObject> sleep,
      List<JSONObject> metrics) {
    return batches(header, workouts, sleep, metrics, MAX_WORKOUTS, MAX_SLEEP, MAX_METRICS, MAX_BODY_CHARS);
  }

  static List<JSONObject> batches(JSONObject header, List<JSONObject> workouts, List<JSONObject> sleep,
      List<JSONObject> metrics, int maxWorkouts, int maxSleep, int maxMetrics, int maxChars) {
    List<JSONObject> out = new ArrayList<>();
    int headerChars = header == null ? 2 : header.toString().length();
    Builder current = new Builder(headerChars);
    String[] keys = { "workouts", "sleep", "metrics" };
    int[] limits = { maxWorkouts, maxSleep, maxMetrics };
    List<List<JSONObject>> lists = new ArrayList<>();
    lists.add(workouts == null ? Collections.emptyList() : workouts);
    lists.add(sleep == null ? Collections.emptyList() : sleep);
    lists.add(metrics == null ? Collections.emptyList() : metrics);
    for (int kind = 0; kind < keys.length; kind++) {
      for (JSONObject item : lists.get(kind)) {
        if (item == null) continue;
        int chars = item.toString().length() + 1;
        if (current.count[kind] >= limits[kind] || (current.items > 0 && current.chars + chars > maxChars)) {
          out.add(current.build(header, keys));
          current = new Builder(headerChars);
        }
        current.add(kind, item, chars);
      }
    }
    if (current.items > 0 || out.isEmpty()) out.add(current.build(header, keys));
    return out;
  }

  private static final class Builder {
    final JSONArray[] arrays = { new JSONArray(), new JSONArray(), new JSONArray() };
    final int[] count = new int[3];
    int items;
    int chars;

    Builder(int headerChars) {
      chars = headerChars + 40;
    }

    void add(int kind, JSONObject item, int itemChars) {
      arrays[kind].put(item);
      count[kind]++;
      items++;
      chars += itemChars;
    }

    JSONObject build(JSONObject header, String[] keys) {
      JSONObject o = new JSONObject();
      try {
        if (header != null) {
          for (java.util.Iterator<String> it = header.keys(); it.hasNext();) {
            String k = it.next();
            o.put(k, header.get(k));
          }
        }
        for (int i = 0; i < keys.length; i++) o.put(keys[i], arrays[i]);
      } catch (JSONException e) {
        throw new IllegalArgumentException(e);
      }
      return o;
    }
  }

  // ─── JSON ───────────────────────────────────────────────────────────────

  static JSONObject obj(Object... kv) {
    JSONObject o = new JSONObject();
    for (int i = 0; i + 1 < kv.length; i += 2) put(o, (String) kv[i], kv[i + 1]);
    return o;
  }

  private static void put(JSONObject o, String key, Object value) {
    try {
      o.put(key, value);
    } catch (JSONException e) {
      throw new IllegalArgumentException(e);
    }
  }
}

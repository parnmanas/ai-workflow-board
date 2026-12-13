package com.parnmanas.awb.health;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

/**
 * 앱이 묻는 Health Connect 권한 — 매니페스트의 `uses-permission` 과 같은 목록이다(HealthAccessTest 가 맞춘다).
 *
 * 읽기만 한다. 운동 경로(READ_EXERCISE_ROUTES)는 일반 권한 요청으로 받을 수 없고(기록마다 따로 묻는다) 위치라서 묻지 않는다.
 * 심박(READ_HEART_RATE)은 운동의 평균 · 최고 심박을 내는 데만 쓴다 — 심박 표본 자체는 보내지 않는다.
 */
public final class HealthAccess {
  public static final String PREFIX = "android.permission.health.";

  public static final String EXERCISE = PREFIX + "READ_EXERCISE";
  public static final String STEPS = PREFIX + "READ_STEPS";
  public static final String DISTANCE = PREFIX + "READ_DISTANCE";
  public static final String ACTIVE_CALORIES = PREFIX + "READ_ACTIVE_CALORIES_BURNED";
  public static final String TOTAL_CALORIES = PREFIX + "READ_TOTAL_CALORIES_BURNED";
  public static final String FLOORS = PREFIX + "READ_FLOORS_CLIMBED";
  public static final String SLEEP = PREFIX + "READ_SLEEP";
  public static final String HEART_RATE = PREFIX + "READ_HEART_RATE";
  public static final String RESTING_HEART_RATE = PREFIX + "READ_RESTING_HEART_RATE";
  public static final String HRV = PREFIX + "READ_HEART_RATE_VARIABILITY";
  public static final String WEIGHT = PREFIX + "READ_WEIGHT";
  public static final String BODY_FAT = PREFIX + "READ_BODY_FAT";
  public static final String SPO2 = PREFIX + "READ_OXYGEN_SATURATION";
  public static final String RESPIRATORY_RATE = PREFIX + "READ_RESPIRATORY_RATE";
  public static final String VO2_MAX = PREFIX + "READ_VO2_MAX";

  /** 선택 — 30일보다 오래된 기록(Android 15+ · 확장 13) */
  public static final String HISTORY = PREFIX + "READ_HEALTH_DATA_HISTORY";
  /** 선택 — 앱이 보이지 않을 때 읽기(주기 동기화). 없으면 앱을 열 때만 읽는다. */
  public static final String BACKGROUND = PREFIX + "READ_HEALTH_DATA_IN_BACKGROUND";

  /** 데이터 종류별 읽기 권한 — 연결할 때 한 번에 묻는다. */
  public static final List<String> DATA = Collections.unmodifiableList(Arrays.asList(
      EXERCISE, STEPS, DISTANCE, ACTIVE_CALORIES, TOTAL_CALORIES, FLOORS, SLEEP,
      HEART_RATE, RESTING_HEART_RATE, HRV, WEIGHT, BODY_FAT, SPO2, RESPIRATORY_RATE, VO2_MAX));
  /** 데이터 권한을 하나라도 받은 뒤에 따로 묻는다(데이터 권한과 한 요청에 섞지 않는다). */
  public static final List<String> EXTRA = Collections.unmodifiableList(Arrays.asList(HISTORY, BACKGROUND));

  private HealthAccess() {}

  /** 화면에 보일 짧은 이름 — `android.permission.health.READ_STEPS` → `READ_STEPS`. */
  public static String shortName(String permission) {
    return permission.startsWith(PREFIX) ? permission.substring(PREFIX.length()) : permission;
  }

  public static List<String> shortNames(List<String> permissions) {
    List<String> out = new ArrayList<>(permissions.size());
    for (String p : permissions) out.add(shortName(p));
    return out;
  }

  public static List<String> all() {
    List<String> out = new ArrayList<>(DATA);
    out.addAll(EXTRA);
    return out;
  }
}

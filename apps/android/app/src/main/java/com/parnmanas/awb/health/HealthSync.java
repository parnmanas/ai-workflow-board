package com.parnmanas.awb.health;

import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.pm.PackageManager;
import android.health.connect.HealthConnectManager;
import android.os.Build;
import androidx.annotation.RequiresApi;
import com.parnmanas.awb.Auth;
import com.parnmanas.awb.Http;
import com.parnmanas.awb.Server;
import com.parnmanas.awb.ServerUrls;
import com.parnmanas.awb.Servers;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Health Connect → 사용자 본인의 AWB 서버(`POST <ingest_url>`, `Authorization: Bearer awbh_…`).
 *
 * 연결은 화면이 만든다: 웹이 소유자 세션으로 `POST /api/wellness/connections` 를 불러 수신 토큰을 받고, 브릿지
 * `health.connect` 로 앱에 넘긴다 — 앱은 사용자의 로그인을 쓰지 않는다. 처음에는 30일을, 그다음부터는 최근 3일(마지막
 * 성공 이틀 전부터)을 다시 읽어 보낸다. 서버가 (연결, 원본 id)로 중복을 지우므로 같은 기록을 다시 보내도 된다.
 *
 * 언제: 앱이 보일 때(15분에 한 번) · 화면이 `health.sync` 를 부를 때 · 백그라운드 읽기 권한이 있으면 몇 시간마다(최선 시도).
 * 동기화는 한 번에 하나 — 도는 중에 온 요청은 그 결과를 같이 받는다. 값 · 토큰은 로그에 남기지 않는다.
 */
public final class HealthSync {
  public enum Trigger { CONNECT, FOREGROUND, MANUAL, BACKGROUND }

  /** 앱이 보일 때 · 주기 작업이 다시 읽는 간격의 하한. */
  public static final long THROTTLE_MS = 15 * 60_000L;
  private static final long BACKOFF_MIN_MS = 15 * 60_000L;
  private static final long BACKOFF_MAX_MS = 6 * 3_600_000L;
  private static final long JOB_PERIOD_MS = 6 * 3_600_000L;
  private static final long JOB_FLEX_MS = 2 * 3_600_000L;
  static final int JOB_ID = 0x41574248; // "AWBH"
  private static final int UPLOAD_TIMEOUT_MS = 60_000;

  public interface Listener {
    void onHealthChanged();
  }

  public interface Done {
    void done(Result result);
  }

  /** 동기화 한 번의 결과. error 가 "" 이면 성공이다. */
  public static final class Result {
    public final String error;
    /** 간격이 덜 차서 하지 않았다(앱이 보일 때 · 주기 작업). */
    public final boolean throttled;
    public final JSONObject counts;

    private Result(String error, boolean throttled, JSONObject counts) {
      this.error = error;
      this.throttled = throttled;
      this.counts = counts;
    }

    static Result failed(String error) {
      return new Result(error, false, null);
    }

    public boolean ok() {
      return error.isEmpty() && !throttled;
    }

    /** 브릿지 답 — `{workouts, sleep, metrics, skipped, requests, from, last_sync_at}`. */
    public JSONObject json(Context c) {
      JSONObject out = counts == null ? new JSONObject() : copy(counts);
      put(out, "last_sync_at", iso(HealthStore.lastSuccessAt(c)));
      return out;
    }
  }

  private static final Result THROTTLED = new Result("", true, null);
  private static final Object LOCK = new Object();
  private static final ExecutorService WORKER = Executors.newSingleThreadExecutor(r -> new Thread(r, "awb-health"));
  private static final List<Done> WAITING = new ArrayList<>();
  private static final CopyOnWriteArrayList<Listener> LISTENERS = new CopyOnWriteArrayList<>();
  private static boolean running = false;

  private HealthSync() {}

  // ─── 상태 ──────────────────────────────────────────────────────────────

  /** Android 14+ 의 프레임워크 Health Connect 가 있는가. */
  public static boolean available(Context c) {
    return Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && manager(c) != null;
  }

  @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
  private static HealthConnectManager manager(Context c) {
    try {
      return c.getSystemService(HealthConnectManager.class);
    } catch (Exception e) {
      return null;
    }
  }

  private static boolean granted(Context c, String permission) {
    return c.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
  }

  /** 받은 데이터 권한(전체 이름). */
  static Set<String> grantedData(Context c) {
    Set<String> out = new HashSet<>();
    for (String p : HealthAccess.DATA) if (granted(c, p)) out.add(p);
    return out;
  }

  /** 아직 받지 않은 권한 — 데이터 권한 먼저, 그다음 선택 권한(데이터 권한과 한 요청에 섞지 않는다). */
  public static String[] missingData(Context c) {
    List<String> out = new ArrayList<>();
    for (String p : HealthAccess.DATA) if (!granted(c, p)) out.add(p);
    return out.toArray(new String[0]);
  }

  public static String[] missingExtra(Context c) {
    List<String> out = new ArrayList<>();
    for (String p : HealthAccess.EXTRA) if (!granted(c, p)) out.add(p);
    return out.toArray(new String[0]);
  }

  public static boolean hasAnyData(Context c) {
    return !grantedData(c).isEmpty();
  }

  /** 이 단말의 연결이 그 서버로 보내는가. */
  public static boolean connectedTo(Context c, String serverId) {
    String linked = HealthStore.linkedServerId(c);
    return !linked.isEmpty() && linked.equals(serverId);
  }

  /**
   * 브릿지 `health.status` — 그 화면의 서버(serverId) 기준. 동기화 기록은 그 서버에 연결돼 있을 때만 싣는다.
   */
  public static JSONObject status(Context c, String serverId) {
    boolean available = available(c);
    String linked = HealthStore.linkedServerId(c);
    boolean connected = available && !linked.isEmpty() && linked.equals(serverId);
    JSONObject s = new JSONObject();
    put(s, "available", available);
    put(s, "unavailable_reason", available ? ""
        : Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE ? "android_version" : "health_connect_missing");
    put(s, "connected", connected);
    put(s, "connected_elsewhere", available && !linked.isEmpty() && !linked.equals(serverId));
    put(s, "device_id", HealthStore.deviceId(c));
    JSONArray grantedNames = new JSONArray();
    JSONArray missingNames = new JSONArray();
    if (available) {
      for (String p : HealthAccess.DATA) (granted(c, p) ? grantedNames : missingNames).put(HealthAccess.shortName(p));
    }
    put(s, "granted", grantedNames);
    put(s, "missing", missingNames);
    put(s, "background", available && granted(c, HealthAccess.BACKGROUND));
    put(s, "history", available && granted(c, HealthAccess.HISTORY));
    synchronized (LOCK) {
      put(s, "syncing", connected && running);
    }
    put(s, "last_sync_at", connected ? iso(HealthStore.lastSuccessAt(c)) : JSONObject.NULL);
    put(s, "last_error", serverId.equals(HealthStore.lastServerId(c)) ? HealthStore.lastError(c) : "");
    JSONObject result = connected ? HealthStore.lastResult(c) : null;
    put(s, "last_result", result == null ? JSONObject.NULL : result);
    long backoff = connected ? HealthStore.backoffUntil(c) : 0;
    put(s, "retry_at", backoff > System.currentTimeMillis() ? iso(backoff) : JSONObject.NULL);
    return s;
  }

  // ─── 연결 ──────────────────────────────────────────────────────────────

  /** 새 연결을 저장한다(Keystore 를 쓰므로 UI 스레드가 아닌 곳에서). 권한 요청과 첫 동기화는 부른 쪽이 잇는다. */
  public static void connect(Context c, String serverId, String ingestUrl, String token) throws Exception {
    HealthStore.save(c, serverId, ingestUrl, token);
    notifyChanged();
  }

  /**
   * 그 서버와의 연결을 끊는다 — 토큰을 지우고 더 보내지 않는다(화면 · 로그아웃 · 서버 삭제). 다른 서버의 연결은 그대로 둔다.
   * 서버 쪽 연결 · 기록은 웹 화면이 지운다.
   */
  public static void disconnect(Context c, String serverId) {
    if (serverId == null || !serverId.equals(HealthStore.lastServerId(c))) return;
    HealthStore.clear(c, -1, "");
    updateJob(c);
    notifyChanged();
  }

  // ─── 동기화 ────────────────────────────────────────────────────────────

  /** 앱이 보였다 — 연결돼 있고 간격이 찼으면 읽어 보낸다. 주기 작업도 맞춘다(설정에서 권한을 바꿨을 수 있다). */
  public static void onForeground(Context c) {
    updateJob(c);
    request(c, Trigger.FOREGROUND, null);
  }

  /** 동기화를 부탁한다. 이미 돌고 있으면 그 결과를 같이 받는다. done 은 작업 스레드에서 불린다. */
  public static void request(Context c, Trigger trigger, Done done) {
    Context app = c.getApplicationContext();
    if ((trigger == Trigger.FOREGROUND || trigger == Trigger.BACKGROUND) && !due(app)) {
      if (done != null) done.done(THROTTLED);
      return;
    }
    synchronized (LOCK) {
      if (done != null) WAITING.add(done);
      if (running) return;
      running = true;
    }
    notifyChanged();
    WORKER.execute(() -> {
      Result result;
      try {
        result = run(app);
      } catch (Exception e) {
        result = Result.failed("internal");
      }
      List<Done> waiting;
      synchronized (LOCK) {
        running = false;
        waiting = new ArrayList<>(WAITING);
        WAITING.clear();
      }
      for (Done d : waiting) {
        try {
          d.done(result);
        } catch (Exception ignored) {
          // 답할 화면이 사라졌다
        }
      }
      notifyChanged();
    });
  }

  /** 앱이 보일 때 · 주기 작업이 지금 읽어도 되는가 — 연결돼 있고, 15분이 지났고, 쉬는 중이 아니다. */
  private static boolean due(Context c) {
    if (!available(c) || HealthStore.linkedServerId(c).isEmpty()) return false;
    long now = System.currentTimeMillis();
    return now - HealthStore.lastAttemptAt(c) >= THROTTLE_MS && now >= HealthStore.backoffUntil(c);
  }

  private static Result run(Context c) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) return Result.failed("unavailable");
    HealthConnectManager hc = manager(c);
    if (hc == null) return Result.failed("unavailable");
    HealthStore.Link link = HealthStore.link(c);
    if (link == null) return Result.failed("not_connected");
    // 그 서버를 목록에서 지웠거나 주소가 바뀌었다 — 연결을 만든 서버가 아니면 보내지 않는다.
    Server server = Servers.get(c, link.serverId);
    if (server == null || !server.origin().equals(ServerUrls.originOf(link.url))) {
      HealthStore.clear(c, link.generation, "not_connected");
      updateJob(c);
      return Result.failed("not_connected");
    }
    long now = System.currentTimeMillis();
    if (now < HealthStore.backoffUntil(c)) return Result.failed("rate_limited");
    Set<String> granted = grantedData(c);
    if (granted.isEmpty()) {
      HealthStore.failed(c, link.generation, "permission_denied");
      return Result.failed("permission_denied");
    }
    HealthStore.attempted(c, link.generation, now);

    ZoneId zone = ZoneId.systemDefault();
    Instant readUntil = Instant.ofEpochMilli(now);
    long last = HealthStore.lastSuccessAt(c);
    LocalDate fromDay = HealthMapping.syncStartDay(LocalDate.now(zone),
        last > 0 ? Instant.ofEpochMilli(last).atZone(zone).toLocalDate() : null);
    HealthReader.Data data;
    try {
      data = new HealthReader(hc, granted).read(fromDay, zone, readUntil);
    } catch (HealthReader.Failure f) {
      if ("rate_limited".equals(f.code)) HealthStore.backOff(c, link.generation, now, BACKOFF_MIN_MS, BACKOFF_MAX_MS);
      else HealthStore.failed(c, link.generation, f.code);
      return Result.failed(f.code);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return Result.failed("internal");
    }

    JSONObject header = Http.obj(
        "utc_offset_minutes", HealthMapping.offsetMinutes(zone.getRules().getOffset(readUntil)),
        "device", Http.obj("name", Auth.deviceName()));
    List<JSONObject> batches = HealthMapping.batches(header, data.workouts, data.sleep, data.metrics);
    int workouts = 0;
    int sleep = 0;
    int metrics = 0;
    int skipped = 0;
    for (JSONObject batch : batches) {
      Http.Response r;
      try {
        r = Http.request("POST", link.url, Auth.headers(link.token), batch.toString().getBytes(StandardCharsets.UTF_8),
            "application/json; charset=utf-8", UPLOAD_TIMEOUT_MS);
      } catch (IOException e) {
        HealthStore.failed(c, link.generation, "network");
        return Result.failed("network");
      }
      if (r.code == 401) {
        // 화면에서 연결을 끊었거나 토큰을 새로 받았다 — 이 토큰으로는 다시 보내지 않는다.
        HealthStore.clear(c, link.generation, "revoked");
        updateJob(c);
        return Result.failed("revoked");
      }
      if (!r.ok()) {
        // 4xx — 서버가 묶음을 받지 않았다(형식 · 크기 · 서버의 횟수 제한). 나머지(5xx · 리다이렉트)는 서버 문제.
        String code = r.code >= 400 && r.code < 500 ? "rejected" : "server_error";
        HealthStore.failed(c, link.generation, code);
        return Result.failed(code);
      }
      JSONObject accepted;
      try {
        accepted = r.json();
      } catch (IOException e) {
        HealthStore.failed(c, link.generation, "server_error");
        return Result.failed("server_error");
      }
      workouts += accepted.optInt("workouts", 0);
      sleep += accepted.optInt("sleep", 0);
      metrics += accepted.optInt("metrics", 0);
      skipped += accepted.optInt("skipped", 0);
    }
    JSONObject counts = Http.obj("workouts", workouts, "sleep", sleep, "metrics", metrics, "skipped", skipped,
        "requests", batches.size(), "from", fromDay.toString());
    HealthStore.succeeded(c, link.generation, now, counts);
    return new Result("", false, counts);
  }

  // ─── 주기 작업 ─────────────────────────────────────────────────────────

  /** 백그라운드 읽기 권한이 있고 연결돼 있으면 주기 작업을 걸고, 아니면 거둔다. */
  public static void updateJob(Context c) {
    JobScheduler js = c.getSystemService(JobScheduler.class);
    if (js == null) return;
    boolean want = available(c) && !HealthStore.linkedServerId(c).isEmpty() && granted(c, HealthAccess.BACKGROUND);
    try {
      JobInfo existing = js.getPendingJob(JOB_ID);
      if (want && existing == null) {
        js.schedule(new JobInfo.Builder(JOB_ID, new ComponentName(c, HealthJobService.class))
            .setPeriodic(JOB_PERIOD_MS, JOB_FLEX_MS)
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setPersisted(true)
            .build());
      } else if (!want && existing != null) {
        js.cancel(JOB_ID);
      }
    } catch (Exception ignored) {
      // 최선 시도 — 앱이 보일 때의 동기화는 그대로 돈다.
    }
  }

  static boolean backgroundAllowed(Context c) {
    return available(c) && granted(c, HealthAccess.BACKGROUND);
  }

  // ─── 알림 ──────────────────────────────────────────────────────────────

  public static void addListener(Listener l) {
    LISTENERS.addIfAbsent(l);
  }

  public static void removeListener(Listener l) {
    LISTENERS.remove(l);
  }

  private static void notifyChanged() {
    for (Listener l : LISTENERS) {
      try {
        l.onHealthChanged();
      } catch (Exception ignored) {
      }
    }
  }

  // ─── 작은 도움 ─────────────────────────────────────────────────────────

  private static Object iso(long ms) {
    return ms > 0 ? Instant.ofEpochMilli(ms).toString() : JSONObject.NULL;
  }

  private static void put(JSONObject o, String key, Object value) {
    try {
      o.put(key, value);
    } catch (JSONException e) {
      throw new IllegalArgumentException(e);
    }
  }

  private static JSONObject copy(JSONObject in) {
    try {
      return new JSONObject(in.toString());
    } catch (JSONException e) {
      return new JSONObject();
    }
  }
}

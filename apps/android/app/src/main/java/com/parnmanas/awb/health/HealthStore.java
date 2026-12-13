package com.parnmanas.awb.health;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.Key;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.UUID;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;

/**
 * Health Connect 연결의 단말 저장소 — 앱 private SharedPreferences(`awb_health`).
 *
 * 수신 주소 · 토큰은 Android Keystore 의 AES-256-GCM 키(내보낼 수 없다)로 암호화해 둔다. 연결은 단말에 하나다:
 * 그 연결을 만든 서버(server_id)로만 보낸다. 끊으면(화면 · 401 · 로그아웃 · 서버 삭제) 암호문과 키를 함께 지운다.
 * 토큰은 로그에도 화면에도 내보내지 않는다.
 */
final class HealthStore {
  private static final String FILE = "awb_health";
  private static final String KEYSTORE = "AndroidKeyStore";
  private static final String KEY_ALIAS = "awb_health_link";

  private static final String DEVICE_ID = "device_id";
  private static final String SERVER_ID = "server_id";
  /** base64(iv 길이 1바이트 · iv · 암호문) — 평문은 `{"url","token"}`. */
  private static final String LINK = "link";
  /** 연결마다 바뀐다 — 앞 연결로 돌던 동기화가 끝나며 새 연결을 지우지 않게. */
  private static final String GENERATION = "generation";
  private static final String LAST_SUCCESS_AT = "last_success_at";
  private static final String LAST_ATTEMPT_AT = "last_attempt_at";
  private static final String LAST_ERROR = "last_error";
  private static final String LAST_RESULT = "last_result";
  private static final String BACKOFF_UNTIL = "backoff_until";
  private static final String BACKOFF_MS = "backoff_ms";

  /** 지금 연결 — 읽은 순간의 스냅샷. */
  static final class Link {
    final String serverId;
    final String url;
    final String token;
    final long generation;

    Link(String serverId, String url, String token, long generation) {
      this.serverId = serverId;
      this.url = url;
      this.token = token;
      this.generation = generation;
    }
  }

  private HealthStore() {}

  private static SharedPreferences p(Context c) {
    return c.getApplicationContext().getSharedPreferences(FILE, Context.MODE_PRIVATE);
  }

  /** 이 단말의 Health Connect 연결 id — 처음 물을 때 한 번 만든다. 서버는 같은 단말의 재연결을 같은 연결로 받는다. */
  static synchronized String deviceId(Context c) {
    SharedPreferences p = p(c);
    String id = p.getString(DEVICE_ID, "");
    if (id.isEmpty()) {
      id = UUID.randomUUID().toString();
      p.edit().putString(DEVICE_ID, id).commit();
    }
    return id;
  }

  /** 지금 연결된 서버 id. 없으면 "" — 복호화하지 않는다(상태 조회용). */
  static synchronized String linkedServerId(Context c) {
    SharedPreferences p = p(c);
    return p.contains(LINK) ? p.getString(SERVER_ID, "") : "";
  }

  /** 마지막으로 연결했던 서버 — 끊긴 뒤에도 남아 그 서버의 화면에 끊긴 사유(revoked 등)를 보인다. */
  static synchronized String lastServerId(Context c) {
    return p(c).getString(SERVER_ID, "");
  }

  /** 새 연결을 저장한다. 앞 연결의 동기화 기록은 지운다(새 연결은 30일을 다시 읽는다). */
  static synchronized void save(Context c, String serverId, String url, String token) throws Exception {
    byte[] plain = new JSONObject().put("url", url).put("token", token).toString().getBytes(StandardCharsets.UTF_8);
    String sealed;
    try {
      sealed = seal(plain);
    } finally {
      Arrays.fill(plain, (byte) 0);
    }
    SharedPreferences p = p(c);
    p.edit()
        .putString(SERVER_ID, serverId)
        .putString(LINK, sealed)
        .putLong(GENERATION, p.getLong(GENERATION, 0) + 1)
        .remove(LAST_SUCCESS_AT)
        .remove(LAST_ATTEMPT_AT)
        .remove(LAST_ERROR)
        .remove(LAST_RESULT)
        .remove(BACKOFF_UNTIL)
        .remove(BACKOFF_MS)
        .commit();
  }

  /** 지금 연결. 없거나 풀 수 없으면(키를 잃었다) null — 풀 수 없는 것은 지운다. */
  static synchronized Link link(Context c) {
    SharedPreferences p = p(c);
    String sealed = p.getString(LINK, "");
    if (sealed.isEmpty()) return null;
    try {
      JSONObject o = new JSONObject(new String(open(sealed), StandardCharsets.UTF_8));
      return new Link(p.getString(SERVER_ID, ""), o.getString("url"), o.getString("token"), p.getLong(GENERATION, 0));
    } catch (Exception e) {
      clear(c, -1, "not_connected");
      return null;
    }
  }

  /**
   * 연결을 지운다 — 암호문 · 키 · 동기화 기록. 그 서버의 화면이 사유를 볼 수 있게 server_id 와 error 는 남긴다
   * (화면에서 끊었으면 ""). generation 이 지금 연결과 다르면(그새 다시 연결했다) 그대로 둔다. -1 이면 무엇이든 지운다.
   * @return 지웠는가
   */
  static synchronized boolean clear(Context c, long generation, String error) {
    SharedPreferences p = p(c);
    if (generation >= 0 && p.getLong(GENERATION, 0) != generation) return false;
    p.edit()
        .remove(LINK)
        .remove(LAST_SUCCESS_AT)
        .remove(LAST_ATTEMPT_AT)
        .remove(LAST_RESULT)
        .remove(BACKOFF_UNTIL)
        .remove(BACKOFF_MS)
        .putString(LAST_ERROR, error == null ? "" : error)
        .putLong(GENERATION, p.getLong(GENERATION, 0) + 1)
        .commit();
    try {
      KeyStore ks = KeyStore.getInstance(KEYSTORE);
      ks.load(null);
      ks.deleteEntry(KEY_ALIAS);
    } catch (Exception ignored) {
      // 키가 없거나 지울 수 없다 — 암호문은 이미 지웠다.
    }
    return true;
  }

  // ─── 동기화 기록 ────────────────────────────────────────────────────────

  static synchronized long lastSuccessAt(Context c) {
    return p(c).getLong(LAST_SUCCESS_AT, 0);
  }

  static synchronized long lastAttemptAt(Context c) {
    return p(c).getLong(LAST_ATTEMPT_AT, 0);
  }

  static synchronized String lastError(Context c) {
    return p(c).getString(LAST_ERROR, "");
  }

  static synchronized JSONObject lastResult(Context c) {
    String raw = p(c).getString(LAST_RESULT, "");
    if (raw.isEmpty()) return null;
    try {
      return new JSONObject(raw);
    } catch (Exception e) {
      return null;
    }
  }

  static synchronized long backoffUntil(Context c) {
    return p(c).getLong(BACKOFF_UNTIL, 0);
  }

  /** 이번 시도 시작 — 앞 실패 사유는 결과가 나올 때까지 둔다. */
  static synchronized void attempted(Context c, long generation, long at) {
    SharedPreferences p = p(c);
    if (p.getLong(GENERATION, 0) == generation) p.edit().putLong(LAST_ATTEMPT_AT, at).apply();
  }

  static synchronized void succeeded(Context c, long generation, long readUntil, JSONObject result) {
    SharedPreferences p = p(c);
    if (p.getLong(GENERATION, 0) != generation || !p.contains(LINK)) return;
    p.edit()
        .putLong(LAST_SUCCESS_AT, readUntil)
        .putString(LAST_ERROR, "")
        .putString(LAST_RESULT, result.toString())
        .remove(BACKOFF_UNTIL)
        .remove(BACKOFF_MS)
        .apply();
  }

  static synchronized void failed(Context c, long generation, String error) {
    SharedPreferences p = p(c);
    if (generation >= 0 && p.getLong(GENERATION, 0) != generation) return;
    p.edit().putString(LAST_ERROR, error).apply();
  }

  /** Health Connect 가 읽기 횟수 제한에 걸렸다 — 15분부터 두 배씩, 6시간까지 쉰다. */
  static synchronized long backOff(Context c, long generation, long now, long minMs, long maxMs) {
    SharedPreferences p = p(c);
    if (p.getLong(GENERATION, 0) != generation) return 0;
    long previous = p.getLong(BACKOFF_MS, 0);
    long next = Math.min(maxMs, Math.max(minMs, previous * 2));
    p.edit().putLong(BACKOFF_MS, next).putLong(BACKOFF_UNTIL, now + next).putString(LAST_ERROR, "rate_limited").apply();
    return now + next;
  }

  // ─── Keystore ──────────────────────────────────────────────────────────

  /** 이 연결의 키. create 가 false 면 없을 때 만들지 않는다(풀 때 — 새 키로는 어차피 풀 수 없다). */
  private static SecretKey key(boolean create) throws Exception {
    KeyStore ks = KeyStore.getInstance(KEYSTORE);
    ks.load(null);
    Key existing = ks.getKey(KEY_ALIAS, null);
    if (existing instanceof SecretKey) return (SecretKey) existing;
    if (!create) throw new IllegalStateException("no key");
    KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE);
    generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build());
    return generator.generateKey();
  }

  private static String seal(byte[] plain) throws Exception {
    Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
    cipher.init(Cipher.ENCRYPT_MODE, key(true));
    byte[] iv = cipher.getIV();
    byte[] sealed = cipher.doFinal(plain);
    byte[] out = new byte[1 + iv.length + sealed.length];
    out[0] = (byte) iv.length;
    System.arraycopy(iv, 0, out, 1, iv.length);
    System.arraycopy(sealed, 0, out, 1 + iv.length, sealed.length);
    return Base64.encodeToString(out, Base64.NO_WRAP);
  }

  private static byte[] open(String encoded) throws Exception {
    byte[] in = Base64.decode(encoded, Base64.NO_WRAP);
    int ivLength = in[0] & 0xff;
    if (ivLength < 12 || 1 + ivLength >= in.length) throw new IllegalArgumentException("bad link");
    Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
    cipher.init(Cipher.DECRYPT_MODE, key(false), new GCMParameterSpec(128, in, 1, ivLength));
    return cipher.doFinal(in, 1 + ivLength, in.length - 1 - ivLength);
  }
}

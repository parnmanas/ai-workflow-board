package com.parnmanas.awb.health;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

/**
 * `health.connect` 의 수신 주소는 그 화면을 띄운 서버의 `/api/wellness/ingest` 뿐이다 — 건강 기록이 다른 곳으로 가지 않는다.
 */
public class HealthLinkTest {
  private static final String SERVER = "https://awb.example.com";
  private static final String TOKEN = "awbh_" + "Abc_-0123456789abcdefghijklmnopqrstuvwxyzAB"; // base64url 43자 — 서버가 만드는 길이

  @Test
  public void acceptsTheSameServersIngestPath() {
    assertEquals("https://awb.example.com/api/wellness/ingest",
        HealthLink.ingestUrl(SERVER, "https://awb.example.com/api/wellness/ingest"));
    // 오리진은 WebView 와 같은 모양으로 맞춘다(대소문자 · 기본 포트).
    assertEquals("https://awb.example.com/api/wellness/ingest",
        HealthLink.ingestUrl(SERVER, " https://AWB.example.com:443/api/wellness/ingest "));
    // 경로 아래에 둔 서버
    assertEquals("https://host.example/awb/api/wellness/ingest",
        HealthLink.ingestUrl("https://host.example/awb", "https://host.example/awb/api/wellness/ingest"));
    assertEquals("https://host.example/awb/api/wellness/ingest",
        HealthLink.ingestUrl("https://host.example/awb/", "https://host.example/awb/api/wellness/ingest"));
    // 단말 자신을 가리키는 http(에뮬레이터 · adb reverse)는 보안 컨텍스트다.
    assertEquals("http://localhost:7799/api/wellness/ingest",
        HealthLink.ingestUrl("http://localhost:7799", "http://localhost:7799/api/wellness/ingest"));
    assertEquals("http://127.0.0.1:7799/api/wellness/ingest",
        HealthLink.ingestUrl("http://127.0.0.1:7799", "http://127.0.0.1:7799/api/wellness/ingest"));
    assertEquals("http://[::1]:7799/api/wellness/ingest",
        HealthLink.ingestUrl("http://[::1]:7799", "http://[::1]:7799/api/wellness/ingest"));
  }

  @Test
  public void rejectsAnythingElse() {
    // 다른 서버 · 다른 포트 · 다른 scheme
    assertNull(HealthLink.ingestUrl(SERVER, "https://evil.example/api/wellness/ingest"));
    assertNull(HealthLink.ingestUrl(SERVER, "https://awb.example.com.evil.example/api/wellness/ingest"));
    assertNull(HealthLink.ingestUrl(SERVER, "https://awb.example.com:8443/api/wellness/ingest"));
    assertNull(HealthLink.ingestUrl(SERVER, "http://awb.example.com/api/wellness/ingest"));
    // 서버 자체가 http 여도 단말 밖이면 보내지 않는다 — 건강 기록이 평문으로 네트워크를 지나간다.
    assertNull(HealthLink.ingestUrl("http://192.168.0.10:7701", "http://192.168.0.10:7701/api/wellness/ingest"));
    assertNull(HealthLink.ingestUrl("http://localhost:7799", "http://localhost:7800/api/wellness/ingest"));
    // 다른 경로
    assertNull(HealthLink.ingestUrl(SERVER, "https://awb.example.com/api/wellness/ingest/health-auto-export"));
    assertNull(HealthLink.ingestUrl(SERVER, "https://awb.example.com/api/wellness/ingest/"));
    assertNull(HealthLink.ingestUrl(SERVER, "https://awb.example.com/api/wellness/import"));
    assertNull(HealthLink.ingestUrl(SERVER, "https://awb.example.com/x/api/wellness/ingest"));
    assertNull(HealthLink.ingestUrl(SERVER, "https://awb.example.com/api/wellness/../wellness/ingest"));
    assertNull(HealthLink.ingestUrl("https://host.example/awb", "https://host.example/api/wellness/ingest"));
    // 쿼리 · 조각 · 사용자 정보 · 다른 종류의 주소
    assertNull(HealthLink.ingestUrl(SERVER, "https://awb.example.com/api/wellness/ingest?to=evil"));
    assertNull(HealthLink.ingestUrl(SERVER, "https://awb.example.com/api/wellness/ingest#x"));
    assertNull(HealthLink.ingestUrl(SERVER, "https://user@awb.example.com/api/wellness/ingest"));
    assertNull(HealthLink.ingestUrl(SERVER, "javascript:alert(1)"));
    assertNull(HealthLink.ingestUrl(SERVER, "file:///api/wellness/ingest"));
    assertNull(HealthLink.ingestUrl(SERVER, "/api/wellness/ingest"));
    assertNull(HealthLink.ingestUrl(SERVER, ""));
    assertNull(HealthLink.ingestUrl(SERVER, null));
    assertNull(HealthLink.ingestUrl(null, "https://awb.example.com/api/wellness/ingest"));
  }

  @Test
  public void tokensLookLikeTheServersIngestTokens() {
    assertTrue(HealthLink.validToken(TOKEN));
    assertFalse(HealthLink.validToken(null));
    assertFalse(HealthLink.validToken(""));
    assertFalse(HealthLink.validToken("awbh_short"));
    assertFalse(HealthLink.validToken("awbd_" + TOKEN.substring(5)));
    assertFalse(HealthLink.validToken(TOKEN + "\r\nX-Evil: 1"));
    assertFalse(HealthLink.validToken(TOKEN.replace('A', ' ')));
    assertFalse(HealthLink.validToken("awbh_" + "a".repeat(96)));
    assertTrue(HealthLink.validToken("awbh_" + "a".repeat(95)));
  }
}

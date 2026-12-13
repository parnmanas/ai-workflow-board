package com.parnmanas.awb.health;

import com.parnmanas.awb.ServerUrls;
import java.net.URI;
import java.net.URISyntaxException;
import java.util.regex.Pattern;

/**
 * `health.connect` 가 받는 값 검사 — 화면이 넘긴 수신 주소 · 토큰이 그 화면을 띄운 서버의 것인지.
 *
 * 건강 기록은 그 서버로만 간다. 브릿지는 서버 오리진의 문서에만 들어가지만, 화면이 실수로(또는 주입된 스크립트가)
 * 다른 주소를 넘겨도 앱이 받지 않는다: 같은 오리진 · 정해진 경로 · https(단말 자신을 가리키는 http 만 예외).
 * JVM 단위 테스트로 고정한다(HealthLinkTest).
 */
public final class HealthLink {
  public static final String INGEST_PATH = "/api/wellness/ingest";
  /** 서버가 발급하는 수신 토큰 — `awbh_` + base64url, 전체 40–100자(wellness-connections.service.ts). */
  private static final Pattern TOKEN = Pattern.compile("^awbh_[A-Za-z0-9_-]{35,95}$");

  private HealthLink() {}

  /**
   * serverUrl(그 화면의 서버) 의 수신 주소면 정규화한 주소(`scheme://host[:port]<서버 경로>/api/wellness/ingest`),
   * 아니면 null.
   */
  public static String ingestUrl(String serverUrl, String candidate) {
    if (serverUrl == null || candidate == null) return null;
    String raw = candidate.trim();
    if (raw.isEmpty() || raw.length() > 2048) return null;
    URI u;
    URI server;
    try {
      u = new URI(raw);
      server = new URI(serverUrl.trim());
    } catch (URISyntaxException e) {
      return null;
    }
    // 같은 오리진(scheme · host · port) — ServerUrls 가 WebView 와 같은 모양으로 맞춘다. http(s) 가 아니면 "".
    String origin = ServerUrls.originOf(raw);
    if (origin.isEmpty() || !origin.equals(ServerUrls.originOf(serverUrl))) return null;
    String authority = u.getRawAuthority() == null ? "" : u.getRawAuthority();
    if (authority.contains("@") || u.getRawQuery() != null || u.getRawFragment() != null) return null;
    if (origin.startsWith("http://") && !loopback(hostOf(origin))) return null;
    String base = server.getRawPath() == null ? "" : server.getRawPath();
    while (base.endsWith("/")) base = base.substring(0, base.length() - 1);
    String expected = base + INGEST_PATH;
    if (!expected.equals(u.getRawPath())) return null;
    return origin + expected;
  }

  /** `scheme://host[:port]` → host(IPv6 는 대괄호째). */
  private static String hostOf(String origin) {
    String rest = origin.substring(origin.indexOf("://") + 3);
    if (rest.startsWith("[")) return rest.substring(0, rest.indexOf(']') + 1);
    int colon = rest.lastIndexOf(':');
    return colon < 0 ? rest : rest.substring(0, colon);
  }

  /** 단말 자신 — WebView 가 보안 컨텍스트로 보는 http 주소(에뮬레이터 · 개발 서버). */
  static boolean loopback(String host) {
    return "localhost".equals(host) || "127.0.0.1".equals(host) || "[::1]".equals(host);
  }

  public static boolean validToken(String token) {
    return token != null && TOKEN.matcher(token).matches();
  }
}

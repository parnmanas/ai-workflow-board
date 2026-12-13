package com.parnmanas.awb.health;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.TreeSet;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.Test;

/**
 * 묻는 권한(HealthAccess) = 매니페스트에 선언한 권한. 선언하지 않은 권한은 Health Connect 가 조용히 거절하고, 선언만 한
 * 권한은 쓰지도 않을 데이터를 묻는다. 릴리스 매니페스트에는 읽기만 있고, 쓰기는 디버그 소스 세트에만 있다.
 */
public class HealthAccessTest {
  private static final Pattern PERMISSION = Pattern.compile("uses-permission\\s+android:name=\"(android\\.permission\\.health\\.[A-Z0-9_]+)\"");

  private static String read(String path) throws Exception {
    File f = new File(path);
    if (!f.exists()) f = new File("app", path); // 저장소의 apps/android 에서 돌릴 때
    return new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
  }

  private static TreeSet<String> declared(String manifest) {
    TreeSet<String> out = new TreeSet<>();
    Matcher m = PERMISSION.matcher(manifest);
    while (m.find()) out.add(m.group(1));
    return out;
  }

  @Test
  public void mainManifestDeclaresExactlyWhatTheAppAsksFor() throws Exception {
    assertEquals(new TreeSet<>(HealthAccess.all()), declared(read("src/main/AndroidManifest.xml")));
    for (String p : HealthAccess.all()) assertTrue(p, p.startsWith("android.permission.health.READ_"));
    assertFalse(HealthAccess.all().contains("android.permission.health.READ_EXERCISE_ROUTES"));
  }

  @Test
  public void writePermissionsLiveOnlyInTheDebugSourceSet() throws Exception {
    List<String> writes = new ArrayList<>();
    for (String p : declared(read("src/debug/AndroidManifest.xml"))) {
      assertTrue(p, p.startsWith("android.permission.health.WRITE_"));
      writes.add(p);
    }
    assertFalse(writes.isEmpty());
  }

  @Test
  public void healthConnectCanOpenThePrivacyScreen() throws Exception {
    String manifest = read("src/main/AndroidManifest.xml").replaceAll("\\s+", " ");
    // Android 14+: START_VIEW_PERMISSION_USAGE 로 보호한 alias 가 VIEW_PERMISSION_USAGE + HEALTH_PERMISSIONS 를 받는다.
    Matcher alias = Pattern.compile("<activity-alias (.*?)</activity-alias>").matcher(manifest);
    assertTrue(alias.find());
    String body = alias.group(1);
    assertTrue(body.contains("android:targetActivity=\".health.HealthPrivacyActivity\""));
    assertTrue(body.contains("android:permission=\"android.permission.START_VIEW_PERMISSION_USAGE\""));
    assertTrue(body.contains("android:exported=\"true\""));
    assertTrue(body.contains("<action android:name=\"android.intent.action.VIEW_PERMISSION_USAGE\" />"));
    assertTrue(body.contains("<category android:name=\"android.intent.category.HEALTH_PERMISSIONS\" />"));
    assertTrue(manifest.contains("<package android:name=\"com.google.android.apps.healthdata\" />"));
  }

  @Test
  public void shortNamesDropThePrefix() {
    assertEquals("READ_STEPS", HealthAccess.shortName(HealthAccess.STEPS));
    assertEquals("READ_HEALTH_DATA_IN_BACKGROUND", HealthAccess.shortName(HealthAccess.BACKGROUND));
    assertEquals(HealthAccess.DATA.size(), HealthAccess.shortNames(HealthAccess.DATA).size());
  }
}

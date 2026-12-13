package com.parnmanas.awb.health;

import android.app.Activity;
import android.graphics.Insets;
import android.os.Build;
import android.os.Bundle;
import android.view.WindowInsets;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import com.parnmanas.awb.R;

/**
 * Health Connect 권한 화면의 "개인정보처리방침" 이 여는 안내 — 무엇을 읽고, 어디로 보내는지.
 *
 * Android 14+ 는 매니페스트의 activity-alias(VIEW_PERMISSION_USAGE + HEALTH_PERMISSIONS, START_VIEW_PERMISSION_USAGE
 * 로 보호)로 연다. Health Connect 지침상 이 화면이 있어야 권한을 요청할 수 있다.
 */
public final class HealthPrivacyActivity extends Activity {
  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    setTitle(R.string.health_privacy_title);
    int pad = Math.round(20 * getResources().getDisplayMetrics().density);
    LinearLayout column = new LinearLayout(this);
    column.setOrientation(LinearLayout.VERTICAL);
    column.setPadding(pad, pad, pad, pad);
    column.addView(text(R.string.health_privacy_title, 20));
    TextView body = text(R.string.health_privacy_body, 15);
    body.setLineSpacing(0, 1.3f);
    body.setPadding(0, pad, 0, 0);
    column.addView(body);
    ScrollView scroll = new ScrollView(this);
    scroll.setBackgroundColor(getColor(R.color.surface));
    scroll.addView(column);
    if (Build.VERSION.SDK_INT >= 30) {
      // targetSdk 35+ 는 가장자리까지 그린다 — 상태 · 내비게이션 표시줄만큼 안쪽에 둔다.
      scroll.setOnApplyWindowInsetsListener((v, insets) -> {
        Insets i = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
        v.setPadding(i.left, i.top, i.right, i.bottom);
        return WindowInsets.CONSUMED;
      });
    }
    setContentView(scroll);
  }

  private TextView text(int resource, int sizeSp) {
    TextView view = new TextView(this);
    view.setText(resource);
    view.setTextSize(sizeSp);
    view.setTextColor(getColor(R.color.text_primary));
    return view;
  }
}

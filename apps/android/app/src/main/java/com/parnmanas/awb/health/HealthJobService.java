package com.parnmanas.awb.health;

import android.app.job.JobParameters;
import android.app.job.JobService;

/**
 * 몇 시간마다의 Health Connect 동기화 — 최선 시도. 백그라운드 읽기 권한(READ_HEALTH_DATA_IN_BACKGROUND)이 있을
 * 때만 걸린다(HealthSync.updateJob). 실패하면 다음 주기나 앱을 열 때 다시 읽는다.
 */
public final class HealthJobService extends JobService {
  @Override
  public boolean onStartJob(JobParameters params) {
    if (!HealthSync.backgroundAllowed(this)) {
      HealthSync.updateJob(this);
      return false;
    }
    HealthSync.request(this, HealthSync.Trigger.BACKGROUND, result -> jobFinished(params, false));
    return true;
  }

  @Override
  public boolean onStopJob(JobParameters params) {
    // 주기 작업이라 다음 주기에 다시 돈다 — 도중의 동기화는 끝까지 두고(서버는 같은 기록을 다시 받아도 된다), 다시 걸지 않는다.
    return false;
  }
}

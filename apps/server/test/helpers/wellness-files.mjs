// docs/wellness.md 파일 가져오기 테스트용 합성 파일. 실제 사람의 기록이 아니다.
//
// SAMPLE_GPX: Garmin Connect 가 내보낸 모양의 자전거 기록(2026-10-03, 약 445 m, 심박 평균 133 · 최고 140).
// SAMPLE_TCX: Polar Flow 가 내보낸 모양의 달리기 두 바퀴(2026-10-04, 6 km, 420 kcal, 기록 1800 s · 경과 1900 s).
// SAMPLE_FIT_BASE64: Garmin FIT SDK 21.223.0 의 Encoder 로 만든 달리기(2026-11-20T21:10:00Z, 1800 s, 5012.34 m,
//   356 kcal, 케이던스 86 rpm → 172 걸음/분, 현지 오프셋 +09:00, 기기 Forerunner 265).

export const SAMPLE_GPX = `<?xml version="1.0" encoding="UTF-8"?>
<gpx creator="Garmin Connect" version="1.1" xmlns="http://www.topografix.com/GPX/1/1" xmlns:ns3="http://www.garmin.com/xmlschemas/TrackPointExtension/v1">
  <metadata><time>2026-10-03T03:00:00Z</time></metadata>
  <trk>
    <name>Lunch &amp; Ride</name>
    <type>cycling</type>
    <trkseg>
      <trkpt lat="37.5000" lon="127.0000"><ele>20</ele><time>2026-10-03T03:00:00Z</time><extensions><ns3:TrackPointExtension><ns3:hr>125</ns3:hr><ns3:cad>80</ns3:cad></ns3:TrackPointExtension></extensions></trkpt>
      <trkpt lat="37.5004" lon="127.0000"><ele>21</ele><time>2026-10-03T03:00:20Z</time><extensions><ns3:TrackPointExtension><ns3:hr>127</ns3:hr><ns3:cad>80</ns3:cad></ns3:TrackPointExtension></extensions></trkpt>
      <trkpt lat="37.5008" lon="127.0000"><ele>22</ele><time>2026-10-03T03:00:40Z</time><extensions><ns3:TrackPointExtension><ns3:hr>129</ns3:hr><ns3:cad>80</ns3:cad></ns3:TrackPointExtension></extensions></trkpt>
      <trkpt lat="37.5012" lon="127.0000"><ele>23</ele><time>2026-10-03T03:01:00Z</time><extensions><ns3:TrackPointExtension><ns3:hr>131</ns3:hr><ns3:cad>80</ns3:cad></ns3:TrackPointExtension></extensions></trkpt>
      <trkpt lat="37.5016" lon="127.0000"><ele>24</ele><time>2026-10-03T03:01:20Z</time><extensions><ns3:TrackPointExtension><ns3:hr>133</ns3:hr><ns3:cad>80</ns3:cad></ns3:TrackPointExtension></extensions></trkpt>
      <trkpt lat="37.5020" lon="127.0000"><ele>25</ele><time>2026-10-03T03:01:40Z</time><extensions><ns3:TrackPointExtension><ns3:hr>134</ns3:hr><ns3:cad>80</ns3:cad></ns3:TrackPointExtension></extensions></trkpt>
      <trkpt lat="37.5024" lon="127.0000"><ele>26</ele><time>2026-10-03T03:02:00Z</time><extensions><ns3:TrackPointExtension><ns3:hr>135</ns3:hr><ns3:cad>80</ns3:cad></ns3:TrackPointExtension></extensions></trkpt>
      <trkpt lat="37.5028" lon="127.0000"><ele>27</ele><time>2026-10-03T03:02:20Z</time><extensions><ns3:TrackPointExtension><ns3:hr>136</ns3:hr><ns3:cad>80</ns3:cad></ns3:TrackPointExtension></extensions></trkpt>
      <trkpt lat="37.5032" lon="127.0000"><ele>28</ele><time>2026-10-03T03:02:40Z</time><extensions><ns3:TrackPointExtension><ns3:hr>140</ns3:hr><ns3:cad>80</ns3:cad></ns3:TrackPointExtension></extensions></trkpt>
      <trkpt lat="37.5036" lon="127.0000"><ele>29</ele><time>2026-10-03T03:03:00Z</time><extensions><ns3:TrackPointExtension><ns3:hr>140</ns3:hr><ns3:cad>80</ns3:cad></ns3:TrackPointExtension></extensions></trkpt>
    </trkseg>
  </trk>
</gpx>
`;

export const SAMPLE_TCX = `<?xml version="1.0" encoding="UTF-8"?>
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2">
  <Activities>
    <Activity Sport="Running">
      <Id>2026-10-04T08:00:00.000Z</Id>
      <Lap StartTime="2026-10-04T08:00:00.000Z">
        <TotalTimeSeconds>900</TotalTimeSeconds><DistanceMeters>3000</DistanceMeters><Calories>200</Calories>
        <AverageHeartRateBpm><Value>130</Value></AverageHeartRateBpm><MaximumHeartRateBpm><Value>150</Value></MaximumHeartRateBpm>
        <Track>
          <Trackpoint><Time>2026-10-04T08:00:00.000Z</Time><AltitudeMeters>10</AltitudeMeters></Trackpoint>
          <Trackpoint><Time>2026-10-04T08:15:00.000Z</Time><AltitudeMeters>14</AltitudeMeters></Trackpoint>
        </Track>
      </Lap>
      <Lap StartTime="2026-10-04T08:16:40.000Z">
        <TotalTimeSeconds>900</TotalTimeSeconds><DistanceMeters>3000</DistanceMeters><Calories>220</Calories>
        <AverageHeartRateBpm><Value>140</Value></AverageHeartRateBpm><MaximumHeartRateBpm><Value>160</Value></MaximumHeartRateBpm>
        <Track>
          <Trackpoint><Time>2026-10-04T08:16:40.000Z</Time><AltitudeMeters>14</AltitudeMeters></Trackpoint>
          <Trackpoint><Time>2026-10-04T08:31:40.000Z</Time><AltitudeMeters>18</AltitudeMeters></Trackpoint>
        </Track>
      </Lap>
      <Creator><Name>Polar Vantage V3</Name></Creator>
    </Activity>
  </Activities>
  <Author><Name>Polar Flow</Name></Author>
</TrainingCenterDatabase>
`;

export const SAMPLE_FIT_BASE64 = 'DgLnUi8CAAAuRklUDYpAAAAAAAUBAoQCAoQEBIYAAQIIDwcAAQChEChrY0UERm9yZXJ1bm5lciAyNjUAQQAAFAAF/QSGAASFAQSFAwECBQSGAShrY0W8Tq4a6QBMWowAAAAAAYJrY0VWfa4a1jhMWo2oYQAAAdxrY0Xxq64awnBMWo5QwwAAATZsY0WL2q4ar6hMWo/4JAEAAZBsY0UmCa8am+BMWpCghgEAAepsY0XAN68aiBhNWpFI6AEAAURtY0VbZq8adFBNWpLwSQIAAZ5tY0X1lK8aYYhNWpOYqwIAAfhtY0WQw68aTcBNWpRADQMAAVJuY0Uq8q8aOvhNWpXobgMAAaxuY0XFILAaJzBOWpaQ0AMAAQZvY0VfT7AaE2hOWpc4MgQAAWBvY0X6fbAaAKBOWpjgkwQAAbpvY0WUrLAa7NdOWpmI9QQAARRwY0Uu27Aa2Q9PWpowVwUAAW5wY0XJCbEaxUdPWpvYuAUAAchwY0VjOLEasn9PWpyAGgYAASJxY0X+ZrEanrdPWp0ofAYAAXxxY0WYlbEai+9PWp7Q3QYAAdZxY0UzxLEaeCdQWp94PwcAATByY0XN8rEaZF9QWqAgoQcAQgAAEgAO/QSGAgSGBQECBgECBwSGCASGCQSGCwKEEAECEQECEgECFgKEfASGFAKEAjByY0Uoa2NFAQBAdxsAhMUaAPKlBwBkAZesVioAKQsAAPUAQwAAIgAE/QSGBQSGAQKEAgECAzByY0XA8GNFAQAAYIA=';

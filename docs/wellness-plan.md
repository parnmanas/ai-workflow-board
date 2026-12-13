# 건강 계획 (2026-12)

[건강](wellness.md) 워크스페이스를 단계로 나눈 계획이다. 원칙은 하나다: AWB 가 건강을 직접 재지 않고, 이미 쓰는
앱의 기록을 API · MCP · Health Connect · 자동 내보내기 · 파일로 모아 보여 준다. 연결 순서는 "사용자 손이 가장 덜
가는 길 × 덮는 앱 수"로 정했다.

| 단계 | 내용 | 상태 |
| --- | --- | --- |
| 1. 기반 | 정규화 모델(운동 · 수면 · 지표, 출처 + 원본 id 로 중복 제거), 연결 · 수집 상태, 소유자 확인, 비밀값 암호화, 읽기 MCP 7개(연결별 에이전트 읽기 끄기) | 완료 |
| 2. 서버가 끌어오는 연결 | Garmin Connect Personal API(소유자 키, 1년 채우기, 자동 · 수동 수집, 오류 코드) | 완료 — 실제 Garmin 계정으로는 아직 확인하지 않음 |
| 3. 휴대폰이 보내는 연결 | Apple Health(Health Auto Export REST, 수신 토큰), 파일(GPX · TCX · FIT · .gz) | 완료 |
| 4. 화면 | 요약 · 추세 · 운동 목록과 상세 · 연결된 앱, 1280px · 390px 확인 | 완료 |
| 5. Health Connect | Android 앱이 Health Connect 를 읽어 보내는 브리지(삼성 헬스 · Fitbit · Oura · Withings · Strava 일부)와 연결된 앱 화면의 연결 카드 | 완료 — 2026-12-13 사용자 승인으로 APK 게시. 에뮬레이터에서만 확인했고 실제 폰 확인은 아직 |
| 6. 다음 후보 | 공식 API 가 AI 사용을 허용하는 공급자(Oura · Withings · Polar 등)의 직접 연결, 공식 Strava MCP 확인 | 조사 필요 |

## 정한 것

- **Strava API 는 쓰지 않는다**. Strava API 정책 §5.3 이 API 데이터를 AI 앱에 쓰는 것을 막는다. Strava 기록은 Health
  Connect 와 내보낸 파일로 받는다. 공식 Strava MCP 는 확인 전까지 지원한다고 쓰지 않는다.
- **Garmin 연결은 에이전트 읽기를 끈 채로 시작한다**. Garmin Personal API 조건의 AI 사용 조항을 확인하지 못했다.
  소유자가 조건을 읽고 켠다.
- **Nike Run Club · 삼성 헬스는 공개 API 가 없다**. 각각 Apple Health · Health Connect 를 거쳐 들어온다.
- **Apple Health 는 서버 API 가 없다**. iPhone 앱(Health Auto Export, 예약 전송은 유료)이 유일한 자동 경로다.
  AWB iOS 앱을 따로 만들지 않는다.
- **위치는 화면에만 보인다**. 운동 경로는 지도 타일 없이 모양만 그리고, MCP 응답에는 넣지 않는다.

## 사용자가 할 일

- Garmin: Garmin Connect 웹에서 개인 API 키를 만들고 이용 조건에 직접 동의한 뒤 붙여 넣는다. 에이전트 읽기는 조건을
  읽은 뒤 연결 설정에서 켠다.
- Apple Health: Health Auto Export 의 Premium 을 사서 REST API 자동화를 만든다(주소 · 헤더는 연결된 앱 화면에 나온다).
- Health Connect: 휴대폰의 AWB Android 앱을 업데이트하고, 앱 안의 건강 → 연결된 앱에서 Health Connect 를 연결한다.
  Strava 는 Strava 앱에서 Health Connect 공유를 켜야 들어온다.

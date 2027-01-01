# Voice Operator (음성 대화 · 음성 알림)

AWB 전체를 관리하는 에이전트 하나(**operator**)와 웹·Android 앱에서 **말로 대화**하고, 세션이나
작업이 끝나면 AWB 가 **알림음으로 알려 주고, 사용자가 요청하면 내용을 설명하는** 기능의 설계다. 2026-10-04 의 리서치와 결정에서
출발한다 — 벤더·모델·가격은 그날 기준이고 빨리 낡으므로, 구현 직전에 다시 확인한다.

## 실시간 음성 비서와 전화 발신

**관리 → Voice**에서 실시간 대화의 기본 모델을 선택하고 해당 공급자의 키를 저장한다. 여러 공급자를 등록하면 **음성 비서**(`/voice`)에서 대화할 때 모델을 바꿀 수 있다. 웹에서 마이크를 쓰려면 HTTPS 또는 localhost와 마이크 권한이 필요하다.

### 연락처 찾기

실시간 모델 세 가지는 대화 중에 `find_contact` 로 소유자의 [연락처](contacts.md#실시간-음성-비서)에서 사람을 찾는다. 브라우저가 소유자의 로그인으로 `POST /api/contacts/assistant`를 부르고 짧은 글을 모델에 돌려준다. 글에는 번호와 함께 마지막 연락, 다음 생일, 다시 연락할 날이 있다. 연락처 화면의 **에이전트가 볼 수 있는 범위**가 **아무도 안 됨**이거나 화면이 `contacts: true`를 보내지 않으면 세션에 이 도구를 넣지 않는다. 전화 통화에는 넣지 않는다.

### 화면 배치 (2026-12-17)

**관리 → Voice**는 위에서부터 **음성 출력**(TTS 엔진 카드) · **음성 입력** · **실시간 대화** · **전화 발신** · 작업 보고 알림음 ·
**음성 실험실** 순이다. 실시간 대화는 모델마다 상자 하나(키 상태 · 목소리 · 연결 확인 · 접어 둔 키 칸), 전화 발신은 공급자마다
상자 하나(준비 상태와 빠진 칸 · 통화 목소리 · 접어 둔 연결 칸)다. 음성 실험실은 처음에 접혀 있고, 펼친 상태는 이 브라우저가
기억한다. 펼친 뒤 다시 접어도 만든 클립과 평가는 남는다. 바꾼 값은 모두 아래의 저장 막대로 한 번에 저장한다.

### 실시간 받아쓰기

음성 사용 권한이 있는 사용자는 `POST /api/voice/live/transcription`으로 OpenAI Live의 전사 전용 임시 자격 증명을 받는다. Live 설정을 켜고 OpenAI 키를 설정해야 한다. 이 경로는 대화 기본 모델을 바꾸지 않는다. 서버가 `gpt-live-transcribe`와 24 kHz PCM으로 고정한다. 클라이언트는 발화를 감지하고 OpenAI 실시간 전사 연결로 오디오를 보낸 뒤 발화마다 커밋한다. 서버는 오디오와 전사문을 받지 않는다. 응답이나 도구 호출을 생성하지 않으며 장기 키는 서버에만 둔다.

### 실시간 대화 목소리

**관리 → Voice → 실시간 대화**의 모델 상자에서 목소리를 고르고 **저장**한다.

- **GPT-Live** — `voice.live.openai.voice`. 초기 선택은 노을(`noeul`)이고 Marin, Cedar 등
  [Live API의 기본 목소리 38개](https://developers.openai.com/api/reference/resources/live/methods/create/) 중 하나를 고른다. OpenAI가 한국어 음성으로
  소개하는 목소리는 노을이다. [목소리별 언어와 억양 안내](https://developers.openai.com/api/docs/guides/live-conversations#voice-options)
- **Gemini Live** — `voice.live.gemini.voice`. [기본 목소리 30개](https://ai.google.dev/gemini-api/docs/live-guide#change-voice-and-language) 중 하나를 고르거나,
  **모델 기본 목소리**로 두면 공급자에게 목소리를 지정하지 않는다.
- **Eleven Realtime** — `voice.live.elevenlabs.voice`. 음성 출력에 ElevenLabs를 연결하면 그 계정의 목소리 목록에서 고른다(검색 · 언어별 묶음은
  음성 출력 카드와 같다). 초기값은 Brian이다.
- 저장한 목소리는 새 대화부터 적용된다. **음성 비서 → 이번 대화 목소리**에서 GPT-Live와 Gemini Live의 목소리를 한 번만 바꿀 수 있다.
  대화 중에는 선택이 잠기고, 모델을 바꾸거나 대화를 끝내면 저장값으로 돌아간다. 이 선택은 서버 기본값 · 전화 · 낭독 설정을 바꾸지 않는다.
- 음성 출력 카드와 음성 실험실의 미리듣기는 낭독용이다. 실시간 대화 목소리는 해당 모델로 새 대화를 시작해 확인한다.

### 연결 확인

모델 상자의 **연결 확인**은 서버가 저장된 키로 공급자에 무료 요청 하나를 보내 그 키가 실시간 모델을 쓸 수 있는지 본다
([live-check.ts](../apps/server/src/modules/voice/live-check.ts)). 키는 응답에 담지 않는다. 고치고 저장하지 않은 키는 확인할 수 없다.

| 모델 | 확인 요청 | 실패 표시 |
|---|---|---|
| GPT-Live | `GET /v1/models/gpt-live-1.1` | 401 · 403 키 거절, 404 이 키로 쓸 수 없는 모델 |
| Gemini Live | `GET /v1beta/models/gemini-3.8-live` | 400 · 401 · 403 키 거절, 404 모델 없음 |
| Eleven Realtime | `POST /v1/convai/realtime/client_secrets` (60초짜리 접속 자격 — 대화는 열지 않는다) | 401 · 403 키 거절 |

429는 요청 한도, 그 밖의 응답은 HTTP 상태를 그대로 보인다. 10초 안에 답이 없으면 연결할 수 없다고 표시한다.

### 엔진 설정 사용 (STT → AI → TTS)

실시간 대화의 모델 목록에 **엔진 설정 사용 (STT → AI → TTS)**(`voice.live.provider = engines`)이 있다. 실시간 모델 대신
**음성 입력**의 STT 엔진으로 받아 적고, 음성 비서에서 고른 **AWB operator**가 답하고, **음성 출력**의 TTS 엔진 · 목소리로 읽는다.
말이 끝나면 VAD가 끊어 보내는 손 놓고 대화(`useHandsFreeConversation`)와 같은 경로다.

- 브라우저 대화 전용이다. 전화는 이 선택을 쓰지 않는다 — 기본값이 엔진 설정이면 전화 화면은 연결된 첫 전화 공급자를 고른다.
- 답할 때마다 operator 턴을 기다리므로 실시간 모델보다 느리다. operator 없이 대화만 하는 선택은 없다.
- STT · TTS가 모두 준비되고(`GET /api/voice/config` 의 `live.engines.ready`) 이 계정에 operator가 있을 때만 고를 수 있다.
  상자에는 음성 입력 · AI · 음성 출력 각각의 상태가 보인다.

### 전화 목소리

공급자마다 통화 목소리를 정하는 방법이 다르다. 2026-12-17에 공식 문서로 확인했고, 실제 발신으로는 확인하지 않았다.

| 공급자 | 통화마다 목소리 지정 | AWB 동작 |
|---|---|---|
| OpenAI GPT-Live (KAT Cloud 번호 · SIP 회선) | 된다 — 음성 세션을 열 때 목소리를 싣는다 | `voice.phone.openai.voice`. 비우면 실시간 대화의 GPT-Live 목소리(`voice.live.openai.voice`, 초기 `noeul`)를 쓴다. |
| ElevenLabs | 에이전트가 허용하면 된다 — [`conversation_initiation_client_data.conversation_config_override.tts.voice_id`](https://elevenlabs.io/docs/api-reference/sip-trunk/outbound-call) | `voice.phone.elevenlabs.voice`. 비우면 에이전트 목소리를 쓴다. 값이 있으면 매 발신에 재정의를 싣는다. |
| KAT Cloud (Gemini 3.8 Live) | 안 된다 — 발신 API(`ai-outbound/calls`)에 목소리 칸이 없다 | 에이전트 목소리를 읽어서 보여 주기만 한다. 바꾸려면 KAT Cloud 콘솔에서 에이전트를 고친다. |

- **ElevenLabs 재정의 허용** — 에이전트의 **Security** 탭에서 **Voice ID** 재정의(`platform_settings.overrides.conversation_config_override.tts.voice_id`)를
  켜야 한다. 꺼진 에이전트에 재정의를 보내면 공급자가 통화를 거절하므로, AWB는 에이전트를 먼저 읽어 꺼져 있으면 발신 전에
  `elevenlabs_voice_override_not_allowed`로 멈춘다. 화면은 에이전트의 현재 목소리(`conversation_config.tts.voice_id`와 그 이름)를 보이고,
  재정의가 꺼져 있으면 Security 탭 안내를 띄운다. Realtime(`eleven_realtime_v1_max`) 에이전트에서 목소리 재정의가 실제로 적용되는지는
  문서에 명시돼 있지 않다 — 처음 쓸 때 시험 통화 한 번으로 확인한다.
- **KAT 목소리** — 에이전트 조회(`GET /group/{g}/agent/{a}`)의 `voice`: `HIGH_FEMALE` · `LOW_FEMALE` · `HIGH_MALE` · `LOW_MALE`, 비어 있으면
  그룹 목소리다. KAT는 에이전트 수정 API로 목소리를 바꿀 수 있지만 그 뒤의 모든 통화가 바뀌므로 AWB는 읽기만 한다.
- 에이전트 목소리는 `GET /api/voice/engines/phone/agents`가 공급자에 무료 조회로 묻는다(연결 정보가 저장된 공급자만). 화면의
  **에이전트 목소리 다시 읽기**로 다시 묻는다.

### 모델과 발신 설정

| Voice에서 선택할 모델 | 브라우저 대화에 필요한 설정 | 일반 전화번호로 발신할 때 필요한 추가 설정 |
|---|---|---|
| OpenAI GPT-Live 1.1 | GPT-Live 사용 권한이 있는 OpenAI 프로젝트 API 키. 한국어 기본 음성은 `noeul` | **KAT Cloud 번호**: KAT Cloud API 키 하나. **SIP 회선**: 발신이 허용된 SIP 트렁크 주소(`sips:호스트`), Digest 사용자명·비밀번호, 사업자에 등록된 E.164 발신번호. 사업자가 SIP TLS와 SRTP를 지원해야 한다. |
| Google Gemini 3.8 Live | Gemini Developer API 키 | KAT Cloud의 API 키, 그룹 ID, 활성 발신 에이전트 ID, 발신 채널 ID, 결과 보고용 비밀값. KAT 에이전트의 모델은 `gemini-3.8-live`로 설정한다. |
| ElevenLabs Eleven Realtime v1 Max | ElevenLabs API 키 | SIP 회선에 연결된 전화번호 ID와 `eleven_realtime_v1_max` 에이전트 ID. 진행 중인 통화를 AWB에서 원격 종료하려면 ElevenLabs의 모니터링 쓰기 권한과 해당 기능을 지원하는 요금제가 필요하다. |

대화를 시작하면 마이크 소리가 선택한 공급자로 전송된다. 기존 받아쓰기의 **내 목소리** 화자 필터는 이 경로에 적용되지 않는다. 브라우저는 OpenAI와 WebRTC로 통신하고 Gemini와 ElevenLabs에는 짧게 유효한 접속 자격으로 연결한다. 장기 API 키는 서버에서 관리한다. 일반 대화를 하다가 AWB 작업을 요청하려면 오퍼레이터를 연결한다. “여기로 전화해 줘”라고 말하면 편집 가능한 발신 초안이 열린다. 대상 번호, 목적, 허용할 대안을 확인하고 발신 버튼을 누른다. 사람 카드의 [AI가 대신 전화](contacts.md#ai가-대신-전화)도 같은 초안과 버튼을 쓴다.

**전화 발신**을 활성화하고 계정별 월 발신 건수 한도를 지정한다. 실시간 대화 권한은 `voice.use`, 전화 권한은 `voice.call`이다. 발신과 통화 내역은 선택한 계정의 소유자에게 귀속된다. 한도는 UTC 월 기준으로 접수한 요청 수에 적용되며 통화료 및 모델 사용료는 공급자가 정산한다.

- **OpenAI**는 통화 시작 시 AWB의 AI 비서임을 밝힌다. 전화망에 잇는 길은 두 가지다 — [KAT Cloud 번호](#gpt-live를-kat-cloud-번호로-걸기) 또는 SIP 회선. SIP 회선에서는 OpenAI가 직접 걸고, 서버는 그 세션에 연결해 상태와 상대가 명시적으로 답한 내용을 수신한다. GPT-Live에서 AWB 도구를 호출하는 작업은 Responses 모델 `gpt-6-luna`에 위임하므로 프로젝트에 두 모델의 접근 권한이 필요하다. [OpenAI SIP 연동](https://developers.openai.com/api/docs/guides/voice-sip)
- **KAT Cloud의 Gemini 에이전트**로 걸 때는 에이전트에 `objective`, `conditions` 두 입력을 만들고 첫 인사에 AI 대리 통화임을 밝히도록 설정한다. 국내 휴대전화(010), 인터넷전화(070), 지역번호를 지원한다. 0507 및 1588 등 대표번호는 이 경로에서 발신할 수 없다. 결과 보고용 쓰기 HTTP 도구(`write: true`)를 `POST https://<AWB 호스트>/api/voice/phone/results/kat`에 연결하고 AWB와 같은 32자 이상의 무작위 비밀값을 Bearer 인증으로 설정한다. KAT가 보내는 통화·에이전트 식별자와 재시도 키를 유지한다. 본문 필드는 `outcome`과 `summary`이다. [KAT Cloud API](https://katcloud.kr/docs/api)
- **ElevenLabs** 에이전트의 한국어 지침에 `{{awb_objective}}`와 `{{awb_conditions}}`를 넣고, 첫 인사에서 AI임을 밝히고 조건을 벗어난 제안은 사용자에게 전달하도록 설정한다. 용무를 마치고 끝인사를 한 뒤 통화를 종료할 수 있도록 에이전트의 `end_call` 도구를 활성화한다. 통화 후 수집할 문자열 필드는 `awb_outcome`과 `awb_summary`다. [ElevenLabs 에이전트 모델](https://elevenlabs.io/docs/eleven-agents/customization/realtime-models) · [통화 모니터링](https://elevenlabs.io/docs/eleven-agents/guides/realtime-monitoring)

공급자에 설정하는 결과 값은 `confirmed`(상대가 명시적으로 수락), `alternative`(다른 조건을 제안), `declined`(거절), `unconfirmed`(확인할 수 없음)이다. 확정 결과에는 상대가 최종 조건에 명시적으로 동의했는지 나타내는 불리언 필드를 추가한다. KAT 결과 도구에서는 `counterparty_confirmed`, ElevenLabs 데이터 수집에서는 `awb_counterparty_confirmed`이다. 상대가 동의한 경우에만 이 필드에 `true`를 보낸다. 요약에는 날짜·시간·인원 등 실제 답변을 담는다. 발신 접수·연결·종료와 약속의 성립은 통화 내역에 각각 표시된다. 응답이 끊긴 요청은 같은 요청 ID로 조회·재시도한다. 상대방 전화가 이미 울렸을 수 있으므로 새 요청을 자동 생성하지 않는다.

부재중이거나 상대가 다른 조건을 제시한 통화는 종료 후 내역에서 **후속 통화 준비**를 누르면 이전 번호·목적·조건이 입력된다. 상대의 제안에 맞춰 조건을 수정하고 **전화 걸기**를 눌러 새로 발신한다.

AWB 통화 내역은 전화번호, 요청 목적·조건, 상태와 결과 요약을 저장한다. AWB는 통화 녹음이나 전체 녹취를 보관하지 않는다. 공급자 측 녹음·보관은 해당 계정의 설정을 확인한다. 오퍼레이터에게 직접 맡긴 작업은 해당 세션 기록에 남는다.

**ChatGPT Dot**에서 워크스페이스가 AWB 앱의 쓰기 작업을 지원하고 허용하면, 해당 계정에 연결한 앱으로 전화를 맡길 수 있다. OAuth에서 `awb.manage`에 동의하고 계정 소유자에게 `voice.call`을 부여한다. 도구 목록을 새로 고치면 `list_voice_phone_calls`, `start_voice_phone_call`, `get_voice_phone_call`, `cancel_voice_phone_call`이 제공된다. 일반 전화망 연결과 과금은 AWB에 설정한 회선을 사용한다. [AWB 앱 연결](mcp-connections.md) · [Dot의 앱 권한](https://help.openai.com/en/articles/20001554-managing-dots-in-chatgpt-workspaces)

### GPT-Live를 KAT Cloud 번호로 걸기

**관리 → Voice → 전화 발신 → OpenAI · GPT-Live**의 연결 설정에서 **전화 회선**을 고른다(`voice.phone.openai.route`). 고르지 않으면
SIP 회선 주소를 저장해 두었을 때는 SIP, 아니면 KAT Cloud다. KAT Cloud([katcloud.kr](https://katcloud.kr))는 API 키만 넣으면 된다.
프로젝트와 발신 번호는 키로 찾고, 번호가 여럿이면 **발신 번호**에서 고른다(`voice.phone.kat.caller_number`, 비우면 대표 번호).

```
AWB ──(발신 요청)──▶ KAT Cloud ──(전화)──▶ 상대
상대가 받으면  KAT Cloud ──(WebSocket)──▶ AWB ──(WebSocket)──▶ OpenAI GPT-Live
```

- **음성은 AWB 서버가 중계한다.** 양쪽 모두 G.711 μ-law 8 kHz라 변환하지 않고 넘기며 저장하지 않는다. 그래서 AWB가 인터넷에서 닿는
  HTTPS 주소를 가져야 하고, 서버를 재시작하면 진행 중인 통화가 끊긴다(통화 내역에 이유가 남는다).
- **걸기 전에 확인한다** — 공개 주소, 받는 번호, KAT 프로젝트와 발신 번호, OpenAI 키의 GPT-Live 권한, KAT 서명 키. 하나라도
  안 되면 걸지 않는다. 받는 번호 규칙은 KAT Cloud를 따른다(국내 010 · 070 · 지역번호, 국제 번호는 KAT에서 켠 프로젝트만).
- **접속 주소는 `/api/voice/phone/stream/<통화 ID>`다.** 로그인 없이 닿지만 AWB가 건 통화이고 KAT의 서명(`X-Webhook-Signature`, 5분 이내)이
  맞는 접속만 받는다. 주소에는 키를 싣지 않는다. KAT는 5초 안에 접속하지 못하면 통화를 끊으므로 서명 키는 걸기 전에 받아 둔다.
- **끊기** — 끝인사가 상대에게 다 재생된 것을 확인한 뒤 소켓을 닫는다. 상대가 먼저 끊었는데 결과가 없으면 GPT-Live에게 지금까지의
  대화로 결과를 기록하게 하고(최대 15초) 세션을 닫는다. 통화 한 건은 최대 30분이다.
- **응답을 잃은 발신**은 같은 통화 ID(`Idempotency-Key`)로 한 번 더 묻는다. KAT는 같은 키로 다시 걸지 않는다.

요금은 KAT Cloud 통화료와 OpenAI GPT-Live 사용료가 각각 붙는다. 상대가 받은 뒤 음성 연결에 실패해도 받은 시간의 통화료는 붙는다.
[KAT Cloud 미디어 스트림](https://katcloud.kr/docs/api) · [GPT-Live WebSocket](https://developers.openai.com/api/docs/guides/voice-websockets?api=live)

## 목소리 등록과 인식 개선 (2026-10-05)

- **Admin → Voice → My voice**: 평소 마이크로 한국어·영어 샘플을 2~3회 녹음한다. 한 샘플에 실제 말소리 6초 이상이
  필요하고 최대 5개를 유지한다. 등록하면 필터가 바로 켜진다. 켜기/끄기, 민감도 조절, 인식 테스트, 전체 삭제가 같은 카드에 있다.
- AWB는 로그인 사용자의 화자 특징만 `SystemSetting`의 `voice-speaker-profile.<user id>`에 **암호화**해 저장한다.
  녹음 파일은 저장하지 않는다. 서버가 인증된 사용자 id로 조회하며 API 응답은 샘플 수·활성 상태·문턱값뿐이다.
  새 엔티티나 DB별 SQL을 추가하지 않아 SQLite/PostgreSQL 이관 경로도 그대로 쓴다.
- 발화는 ragnar에서 Silero VAD로 말소리 구간을 찾고, Sherpa ONNX의 3D-Speaker ERes2Net 특징을 등록한 특징과 비교한다.
  최대 2초 구간별로 검사해 일치하는 구간만 STT로 넘긴다. 이름 호출·대화·실시간 자막·수동 입력, 클라우드 STT에도 같은
  필터가 적용된다. 필터가 켜진 상태에서 엔진에 문제가 생기면 사유를 표시하고 원본을 보내지 않는다.
- 매우 짧은 말, 동시에 겹치는 화자, 다른 마이크·큰 잡음은 어려울 수 있다. 본인 목소리가 누락되면 샘플을 추가하거나
  문턱값을 낮춘다. 화자 필터는 입력 품질을 위한 기능이며 신원 인증을 대체하지 않는다.
- `ko,en`처럼 여러 언어가 설정되면 Qwen/Whisper에 한국어를 강제하지 않는다. 한 언어만 설정했으면 그 힌트는 유지한다.
- **STT comparison**은 등록 필터를 거치지 않은 동일 녹음을 공급자·로컬 모델별로 비교한다. ragnar에 설치된 Qwen과
  `whisper-large-v3-turbo`를 나란히 호출하고, 정답을 적어 CER을 비교한 뒤 **Use this engine → Save**로 적용한다.
  Whisper는 별도 `voice-tools` 환경의 CPU/int8 비교용으로 설치되며 기존 GPU ASR/TTS와 기본 선택을 바꾸지 않는다.
- ragnar 실측: SpeechBrain의 공개 테스트 파일에서 등록한 화자의 다른 문장은 통과(유사도 0.676), 다른 화자는 차단(0.049),
  필터 시간은 50~70ms. 2.87초 영어 문장의 첫 요청은 Qwen 약 0.3초, Whisper 약 13초(모델 로딩 포함), 전사는 동일했다.
  이 결과는 한국인 영어 발음의 우열을 증명하지 않는다. 실제 선택은 본인 혼합 발화로 비교한다.
- 설치와 API: [`services/voice-server/README.md`](../services/voice-server/README.md).

## 결정 (2026-10-04)

| 질문 | 결정 |
|---|---|
| 음성 엔진 | **품질 우선**, 외부 클라우드 전송 허용 |
| 앱 | **Android 먼저** → 네이티브 껍데기가 서버의 웹 화면을 그대로 띄우고 상시 음성만 네이티브로(`docs/android-app.md`). Capacitor 껍데기는 2026-10-15 에 버렸다 |
| operator 두뇌 | **CLI 를 고를 수 있어야 한다** — 실행은 agent-manager 가 맡는다 |

## Claude · Codex 의 음성은 왜 못 쓰는가

- **Claude**: Messages API 에 오디오 입출력이 없다. Claude Code `/voice` 는 받아쓰기 전용이고 claude.ai
  로그인과 **로컬 마이크**가 필요하며 SSH·헤드리스에서는 동작하지 않는다(공식 문서). TTS 는 어디에도 없다.
  AWB 는 CLI 를 Runtime Host 에서 헤드리스(ACP)로 돌리고 마이크는 사용자의 폰에 있으므로 붙일 자리가 없다.
- **Codex**: `/voice`(GPT-Live)는 ChatGPT 로그인일 때 비공개 `chatgpt.com/backend-api` 를 부른다.
  "Sign in with ChatGPT"(2026-10-02)는 오디오 입력·전사 API 를 지원하지 않는다고 명시한다.
  OpenAI 음성 모델을 정식으로 쓰는 길은 Platform API 키(구독과 별도 종량제)뿐이다.

기존 받아쓰기·읽어주기 모드에서는 AWB가 STT와 TTS를 처리하고 CLI 오퍼레이터는 텍스트를 받는다.

## 구조

```
[웹 / Android 앱]  마이크 · 재생 큐 · (v2) VAD
   │ ① 발화 오디오 업로드 — 또는 (v2) 서버가 발급한 임시 토큰으로 STT 공급자에 직결 스트리밍
   ▼
[AWB 서버 · modules/voice] ──── STT / TTS 공급자 (Soniox · ElevenLabs · Typecast · Azure · Google · OpenAI 호환)
   │ ② 텍스트 프롬프트 — 기존 Agent Session prompt API 그대로
   ▼
[agent-manager @ operator 호스트] → operator 세션 (Claude Code / Codex / …, 텍스트만 다룬다)
   │ ③ 응답 텍스트 — 기존 agent_session_event 그대로
   ▼
[AWB 서버] → toSpeakable() → TTS → [웹 / 앱] 재생

[서버 이벤트: 세션 턴 종료 · 미션 종료 · 확인 필요 · notify_user]
   → announcer → SSE voice_announcement → 단말 알림음 또는 수신자가 요청한 답변 클립
```

### agent-manager 를 오디오 경로에 넣지 않는 이유

1. **알림은 서버 이벤트에서 시작한다.** 수신 단말이 operator 답변을 요청하면 서버가 클립을 합성한다.
2. **마이크와 스피커는 단말에 있고, 단말은 서버와만 통신한다.** reverse RPC(SSE↓ + base64 JSON POST↑,
   본문 10MB, op 별 타임아웃)는 제어용이다. 음성 공급자 WebSocket 은 AWB 서버에서 직접 연다.
3. **음성은 사용자 단위, 매니저는 호스트 단위다.** CLI 가 텍스트만 다루면 agent-manager 코드도, SSE contract 도,
   매니저 재배포도 필요 없다 — "AWB 는 Agent 내부 구현에 의존하지 않는다" 와 같은 방향이다.
4. **선례가 있다.** `services/embedding.service.ts` 가 이미 OpenAI 를 서버에서 직접 부른다(키는 암호화된 SystemSettings).
5. **엔진 교체가 서버 설정 변경으로 끝난다.** 클라이언트에 공급자 SDK 를 박으면 교체가 앱 업데이트가 된다.

agent-manager 가 맡는 것은 **operator 세션의 실행**뿐이다(아래 Operator).

## 엔진

### 공급자 인터페이스

- STT — `transcribe({ audio, mimeType, model, languages, terms }) → text`(발화 하나). 실시간 직결(v2)을 붙일 때
  공급자가 임시 토큰 발급을 추가로 구현한다.
- TTS — `synthesize({ text, voice, model }) → 오디오 바이트`, 그리고 `listVoices(model) → 목소리 목록`(모든 TTS 공급자 — 아래 "목소리 고르기").
- 공급자는 `soniox`(STT), `elevenlabs`·`local`·`openai`(STT·TTS), `typecast`·`azure`·`google`·`openai-realtime`(TTS)이다.
- 키는 SystemSettings `voice.<provider>.*`(암호화 — `embedding.*` 와 같은 방식), 활성 공급자는 `voice.stt.provider` /
  `voice.tts.provider`. 공급자마다 키를 따로 두므로 바꿀 때 키를 다시 넣지 않고, Voice lab 이 등록된 공급자를
  나란히 비교할 수 있다.

### 목소리 고르기 (2026-12-14)

Admin → Voice 의 **음성 출력**은 TTS 엔진마다 카드 하나다. 카드에서 목소리를 검색해 고르고(언어별 묶음, 한국어 먼저 —
그다음 `voice.stt.languages` 순, 다국어, 나머지 언어는 접어 둔다), ▶ 한국어 · ▶ English 로 미리 듣고, 모델을 바꾼다.
연결이 안 된 엔진은 아래에 사유와 함께 한 줄로 접혀 있고 **연결**을 누르면 키 칸이 펼쳐진다. 바꾼 값은 아래에 떠 있는
저장 막대로 한 번에 저장한다.

**엔진마다 따로 저장한다.** `voice.tts.<engine>.voice` · `voice.tts.<engine>.model`(Realtime 은 `voice.openai_realtime.voice` ·
`.model`, Azure · Google 은 목소리 이름에 모델이 들어 있어 모델 칸이 없다). 엔진을 바꿔도 다른 엔진의 목소리는 남는다.
예전의 공유 키 `voice.tts.voice` · `voice.tts.model` 은 부팅 때 그때의 활성 엔진 몫으로 옮기고(이미 값이 있으면 덮지 않는다)
지운다 — `migrateLegacyTtsSettings`.

| 엔진 | 목록 출처 | 비고 |
|---|---|---|
| `local` | 게이트웨이 `GET /v1/audio/voices` (`services/voice-server/voices.json`) | 서버가 정한 기본 목소리를 함께 준다 |
| `openai` (공식) | 공식 문서 목록 — [Speech 목소리](https://developers.openai.com/api/docs/guides/text-to-speech), 2026-12-14 확인 | 목록 API 가 없다. 13개, `tts-1` · `tts-1-hd` 는 9개 |
| `openai` (호환 서버) | 그 서버의 `GET /audio/voices` | 없으면 사유를 보이고 id 를 직접 적는다 |
| `openai-realtime` | 공식 문서 목록 — [Realtime 목소리](https://developers.openai.com/api/docs/guides/realtime-conversations), 2026-12-14 확인 | 10개 |
| `elevenlabs` | `GET /v2/voices` (100개씩, 최대 10쪽) | 다 못 받으면 "라이브러리 일부만" 으로 표시한다 |
| `typecast` | `GET /v3/voices?model=` | 모델마다 목록이 다르다 |
| `azure` | `GET https://<region>.tts.speech.microsoft.com/cognitiveservices/voices/list` | 모든 언어 |
| `google` | `GET /v1/voices` | Chirp3 HD → Chirp → Neural2 · WaveNet · Studio 순 |

문서 목록은 [documented-voices.ts](../apps/server/src/modules/voice/providers/documented-voices.ts)에 출처 주소와 확인
날짜를 함께 둔다. 공급자가 목소리를 늘리면 그 파일을 고친다.

- **캐시** — 목록은 서버가 엔진 · 주소 · 키(와 목록이 모델에 따라 다른 Typecast · OpenAI 의 모델) 별로 하루 보관한다
  ([voice-catalog.ts](../apps/server/src/modules/voice/voice-catalog.ts)). 카드의 ↻ 새로고침은 공급자에 다시 묻는다.
  다시 묻다 실패하면 받아 둔 목록을 그대로 쓴다. 키가 없거나 엔진이 준비되지 않으면 카드 대신 사유를 보인다.
- **미리듣기** — `POST /api/voice/engines/:provider/preview` 가 고정 예문(한국어 · 영어 한 문장씩)을 `VoiceService.synthesize`
  로 읽는다. operator 답변과 같은 경로라 들은 소리가 실제 소리다. 같은 엔진 · 키 · 모델 · 목소리 · 언어는 하루(최대 120개)
  캐시하고 목록 새로고침 때 비운다. 브라우저 탭도 받은 클립을 기억한다.
- **적용 범위** — 고른 목소리는 `VoiceService.synthesize` · `streamSpeech` 를 거치는 모든 낭독에 쓰인다: operator 음성 답변,
  레포트 읽어주기, 서버 알림 낭독(웹과 Android 앱 안의 웹 화면이 부르는 `/api/voice/speech(/stream)` 포함), 실시간 대화의
  **엔진 설정 사용**. 실시간 모델과 전화는 각자의 목소리를 쓰는 별도 엔진이라 바뀌지 않는다(GPT-Live, Gemini Live, Eleven Realtime,
  ElevenLabs 에이전트, KAT) — [실시간 대화 목소리](#실시간-대화-목소리) · [전화 목소리](#전화-목소리).
- **operator 별 목소리는 없다** — operator 설정(`OperatorEntry`)에 목소리 칸이 없고 낭독 요청도 operator 를 싣지 않는다.
  그래서 목소리는 엔진마다 하나, 서버 전체 설정이다.
- **없어진 목소리** — 저장한 목소리가 공급자 목록(문서 목록이 아닌 API · 서버 목록, 다 받은 경우)에 없으면 기본 목소리로
  읽는다: 서버가 정한 기본 → 엔진 기본값 → 원하는 언어(한국어 먼저)를 말하는 첫 목소리 → 다국어 → 첫 목소리. 목록을 받아
  두지 않았는데 공급자가 400 · 404 · 422 로 거절하면 목록을 다시 확인해(1분 안에 받은 목록은 재사용) 없어진 경우에만 한 번
  다시 읽는다. 카드와 `GET /api/voice/config` 의 `tts.voice_fallback` 이 무엇으로 대신 읽는지 보여 준다. Lab 처럼 목소리를
  직접 지정한 요청은 바꾸지 않는다.

### OpenAI Speech 종료와 TTS 전환 (2026-12-12 확인)

[OpenAI 종료 목록](https://developers.openai.com/api/docs/deprecations)은 2026-10-01 발표, **2027-01-06 종료**로
`tts-1`, `tts-1-hd`, `gpt-4o-mini-tts`와 2025-03-20·2025-12-15 스냅샷을 명시한다.
[공식 TTS 안내](https://developers.openai.com/api/docs/guides/text-to-speech)에 따른 대체 모델은
`gpt-realtime-2.1-mini`이며 Realtime API를 사용한다. 기존 `/v1/audio/speech`는 이 모델을 지원하지 않는다.

**배포만으로 저장된 설정이나 라우팅은 바뀌지 않는다.** 먼저 Admin → Voice에서 활성 TTS 공급자, 주소가 공식인지 호환인지,
모델·목소리와 키의 등록 여부만 확인한다. 키나 인증 헤더를 기록하지 않는다. 설치 기본값은 `none`이며 아래 값은 공급자를 선택하고
모델·목소리 칸을 비웠을 때의 기본값이다.

| `voice.tts.provider` | 경로 | 설정 |
|---|---|---|
| `openai` | `voice.openai.base_url` + `/audio/speech` (HTTP MP3) | `voice.tts.openai.model`과 `voice.tts.openai.voice`의 기본값은 `gpt-4o-mini-tts`와 `marin`. 호환 서버 고유 모델·주소·키는 그대로 둔다. 공식 API에서 기존 모델은 종료 전 비교용이다. |
| `openai-realtime` | 서버에서 `wss://api.openai.com/v1/realtime?model=…` | `voice.openai_realtime.model`과 `voice.openai_realtime.voice`의 기본값은 `gpt-realtime-2.1-mini`와 `marin`. 암호화한 전용 `voice.openai_realtime.api_key`가 우선한다. 비었으면 정규화한 주소가 정확히 `https://api.openai.com/v1`일 때만 기존 OpenAI 오디오 키를 쓴다. |
| `local` | `voice.local.base_url` + `/audio/speech` | [Ragnar 게이트웨이](../services/voice-server/README.md)의 Qwen3-TTS-12Hz-1.7B-CustomVoice, `sohee`(`voice.tts.local.voice`). 실제 모델은 게이트웨이의 `TTS_MODEL`과 vLLM-Omni의 제공 이름 `qwen3-tts`로 정한다. 기존 PCM 스트리밍도 유지한다. |

Realtime 낭독은 STT·실시간 대화·전화와 독립적이다. 대화나 전화의 전용 키는 사용하지 않는다.
[WebSocket](https://developers.openai.com/api/docs/guides/voice-websockets?voice-api=realtime)의 `session.created` 이후
요청당 [`response.create`](https://developers.openai.com/api/reference/resources/realtime/client-events)를 한 번 보낸다.
히스토리를 공유하지 않으며(`conversation: "none"`) 낭독 지시와 읽을 원문을 분리한다.
[`response.created`의 ID와 일치하는 이벤트](https://developers.openai.com/api/reference/resources/realtime/server-events)에서
`response.output_audio.delta`를 모은다. `response.output_audio.done`과 `response.done`의 `completed`를 모두 확인한 뒤
24 kHz 모노 PCM16LE를 서버에서 96 kbps MP3로 인코딩한다. 최대 오디오 길이는 180초다. 중단·오류·잘린 응답은 폐기한다.
30초 제한이나 직접 합성 요청의 연결 종료 시 활성 응답에 `response.cancel`을 보내고 소켓을 닫는다.
인증·권한 설정 오류는 409, 공급자 장애는 502, 시간 초과는 504다. 다른 공급자로 자동 전송하지 않는다.

#### 비용과 비교 방법

- [Realtime 2.1 mini 요금](https://developers.openai.com/api/docs/models/gpt-realtime-2.1-mini)은 100만 토큰당
  입력·캐시 입력·출력 순으로 텍스트 $0.60 / $0.06 / $2.40, 오디오 $10 / $0.30 / $20이다. 낭독 입력은 텍스트다.
  [출력 오디오 약 50ms당 1토큰](https://developers.openai.com/api/docs/guides/voice-latency-cost?voice-api=realtime)으로 계산하면
  오디오 출력만 분당 약 $0.024이다. Lab의 추정액은 이 모델의 `response.done.usage`에서 확인한 텍스트와 오디오 합계다.
- [gpt-4o-mini-tts](https://developers.openai.com/api/docs/models/gpt-4o-mini-tts)는 100만 토큰당 텍스트 입력 $0.60, 오디오 출력 $12다.
  [tts-1](https://developers.openai.com/api/docs/models/tts-1)과 [tts-1-hd](https://developers.openai.com/api/docs/models/tts-1-hd)는
  100만 문자당 각각 $15, $30이다. 사용량이 없는 표본은 미집계로 둔다. 실제 비용은 실험 시간대의 프로젝트 청구 내역으로 확인한다.
  로컬은 같은 LLM 부하의 기준 전력 대비 추가 전력량과 전력 단가, GPU 점유 시간을 기록한다.

1. Admin → Voice의 **음성 합성 블라인드 테스트**에서 [평가 문장 100개](../apps/client/src/components/admin/voiceLab.corpus.ts)를 불러온다.
   한국어 20, 영어 10, 혼용 15, 숫자 15, 날짜 15, 고유명사 10, 알림 15개다. 공식 OpenAI 주소와 세 후보가 설정돼 있으면
   Qwen·Speech·Realtime 비교 버튼이 나온다. 기존 주소가 호환 서버라면 운영 주소를 덮어쓰지 말고 별도 평가 환경을 쓴다.
2. **합성 직후 재생**을 켠다. 동일한 단말·네트워크에서 GPU 유휴와 LLM 실행 중을 각각 한 번씩 선택하고 실제 사용률·메모리와
   실행 시각을 따로 기록한다. 부하 표시는 수동이다. 회당 300건을 순차 실행하며 이 중 200건은 외부 유료 요청이 될 수 있다.
   비교는 모두 버퍼 방식 MP3로 한다. 로컬의 실시간 PCM 경로 지연은 별도로 잰다.
3. 문장마다 섞인 후보를 듣고 이름 공개 전에 자연스러움 1~5점, 원문 일치·추가·요약·기타 오류, 숫자와 날짜의 정확성을 표시한다.
   공개하면 점수가 잠긴다. JSON에는 원문, 표본별 요청 시각(UTC)과 결과가 들어간다. 두 조건의 내보내기 파일을 구분해 보관한다.
4. MOS는 청취 점수의 평균이다. 재생 시작 p50·p95는 요청 직전부터 브라우저의 첫 `playing`까지의 시간이다.
   클립 수동 재생과 HTTP 수신 완료는 제외한다. 스피커에서 실제 소리가 나는 시각은 단말에서 별도 검증한다.
   RTF는 서버 합성 시간 합계 ÷ 재생 길이 합계다. 성공 건수와 시도 건수, 채점·비용 집계 표본 수도 함께 확인한다.
5. 두 조건에서 원문 임의 추가·요약 0건, 중요 숫자·날짜 100%, 첫 재생 p50 1.5초·p95 3초 이내를 목표로 한다.
   실패·미평가·기타 누락을 검토하고 조건을 충족하는 지원 모델 중 MOS가 가장 높은 후보를 우선한다.
   실측 전에는 기본값을 유지한다. 공식 Speech를 쓰는 경우 종료 전에 결과를 확인해 **Use this voice → Save**으로 전환하고
   웹과 Android에서 재생을 확인한다. 복구도 관리자가 검증된 공급자를 직접 선택한다. 종료된 모델은 복구 대상으로 삼지 않는다.

### 선정 절차 (bake-off)

품질이 기준이므로 **본인 목소리와 본인 귀로** 정한다. 공개 벤치마크는 낭독체라 한영 혼용과 호스트 이름을 재지 않는다.

| | 후보 | 공개 근거 | 직접 잴 것 |
|---|---|---|---|
| STT | Soniox `stt-rt-v5` · ElevenLabs Scribe v2 · OpenAI 전사 | FLEURS-ko 실시간 CER 4.4 / 4.6 / 6.7(gpt-4o-transcribe) | 명령형 문장 15~20개(영어 용어·rolf/ralf/ragnar 포함), 같은 용어집으로 전사해 비교 |
| TTS | Qwen3-TTS · OpenAI Speech(종료 전 기준) · OpenAI Realtime | 한국어 자연스러움은 직접 청취 | 위 100문장 블라인드 평가 |

- 지연이 상관없는 알림 낭독은 한국어 발음 평판이 좋은 CLOVA Voice 를 따로 볼 수 있다(스트리밍 없음).
- 제외: Supertone(API 2026-08-31 종료), Kokoro(한국어 없음).

## 대화 (STT → operator → TTS)

### 입력

- **v1** — 탭해서 말하고 다시 탭(push-to-talk) → MediaRecorder(Chrome·Android WebView 는 webm/opus, Safari 는 mp4) →
  `POST /api/voice/transcribe`(raw body) → 전사되면 곧바로 보낸다(턴 중이면 큐로, 보낼 수 없는 순간이면 입력창에 남긴다).
- **v2** — 실시간. 서버는 임시 토큰만 발급하고 클라이언트가 공급자에 직결해 말하는 동안 자막을 띄우고,
  공급자의 endpointing 으로 발화 끝을 판정한다. 핸즈프리(VAD: Silero, 턴 판정: Smart Turn)는 v2 위에 얹는다.
- **용어집** — 설정의 고정 용어 + 서버가 붙이는 동적 용어(호스트 이름, 최근 세션·미션 제목). rolf/ralf 처럼
  발음이 거의 같은 이름은 용어집으로도 완전히 못 막는다 → operator 의 확인 규칙으로 막는다(아래).

### 출력

에이전트 응답은 마크다운·코드·UUID 덩어리라 그대로 읽으면 안 된다. 두 겹으로 처리한다.

1. **operator 지침** — 답의 맨 앞에 "말할 2~3문장", 상세는 그 뒤(화면용).
2. **서버 `toSpeakable()`** — 코드 블록·표·URL·UUID·해시 제거/치환, 마크다운 기호 제거, 길이 상한.
   대화·알림·앱이 모두 같은 함수를 지난다(경로마다 규칙이 갈라지면 같은 답이 단말마다 다르게 읽힌다).
3. **operator 의 답은 첫 문단만** — `toSpokenSummary()`(같은 파일)가 빈 줄 앞의 첫 문단만 골라(제목·표·코드만 있는 문단은
   건너뛴다) 300자 안에서 문장 경계로 자른다. operator 세션 화면의 낭독(`POST /api/voice/speakable {summary:true}`)과
   `operator_reply` · `operator_report` 알림 글이 이 규칙을 쓴다. operator 가 다른 세션의 작업 결과를 통째로 옮겨 적은 답을
   그대로 읽으면 길고 장황했다(2026-10-08 사용자 지적). 지침과 보고 프롬프트가 "첫 문단은 1~2문장 요약" 을 가르친다.
   operator 가 아닌 세션의 "Read aloud" 는 그대로(`toSpeakable`, 1500자) 읽는다.
4. **레포트 읽어주기는 문단 단위** — 화면이 레포트 본문을 문단 · 제목 · 목록 항목으로 나눠 `POST /api/voice/speakable {units}`
   로 보내면, 단위마다 같은 `toSpeakable` 규칙(한 단위 8,000자)을 지난 조각을 돌려준다(`toReadingChunks`). 읽는 동안 온 음성
   알림은 줄을 서고, operator 의 답이 오면 읽기는 그 자리에서 멈춘다. 읽는 중 “리포터”라고 부르면 그 레포트에 대한 대화가
   열린다 — operator 와 다른 부름이고, 이 화면이 마이크를 쥔 동안 상시 청취는 비켜선다. 자세한 것은
   [Reports — 읽어주기 · 리포터 대화](reports.md#읽어주기--리포터-대화).

- 대화 답은 턴 종료를 기다리지 않고 **완성된 문장부터** 합성한다. 미완성 문장·링크·인라인 코드·코드 펜스는
  서버 `stableSpeechPrefix()`에서 보류한다. 일반 낭독 정리는 계속 `toSpeakable()`/`toSpokenSummary()`가 담당한다.
- 한 턴의 텍스트는 도구 호출 사이사이에 끼어 온다. 스트리밍 대화에서는 "확인해 볼게요" 같은 설명도 먼저 읽고,
  도구·권한·질문·plan 경계에서 설명 구간을 마무리한다. operator는 **각 설명 구간의 첫 문단**만 읽는다.
  도구 출력·계획 데이터 자체는 읽지 않으며, 종료 시 이미 읽은 내용을 반복하지 않는다. 기록의 수동 낭독과
  작업 보고는 기존처럼 마지막 비어 있지 않은 텍스트 구간을 고른다.
- 재생 규칙: 사용자가 말하기 시작하면 즉시 멈춘다(barge-in). autoplay 는 마이크·읽기 버튼을 누르는 제스처로 재생 요소를
  깨워 둔다(iOS 는 제스처 안에서 한 번 재생된 요소만 나중에 소리를 낸다). 대화 낭독은 **보고 있는(visible) 탭만** 하고,
  화면과 무관한 음성 알림(P2)은 탭이 여러 개일 때 한 탭만 말하도록 리더를 정한다.

## 스트리밍 TTS 조사와 구현 (2026-10-15)

지연은 세 부분이다: **LLM이 읽을 문장을 만들 때까지 + TTS 첫 오디오까지 + 전송·재생 버퍼**.
오디오만 스트리밍해도 턴 종료까지 기다리면 긴 답의 대기 시간은 남는다. 이번 구현은 문장이 완성될 때 요청하고,
오디오는 24 kHz / mono / signed PCM16 little-endian 조각을 받는 대로 재생한다.
토큰 하나마다 발음하는 모델 수준의 양방향 스트리밍과는 구분한다. 문장별 합성은 문장 사이 운율 연결에 한계가 있다.

| 후보 | 텍스트 입력·오디오 출력 | 비용/적용 판단 |
|---|---|---|
| 현재 Qwen3-TTS + vLLM-Omni | HTTP PCM 스트리밍. WebSocket은 문장/절 단위로 나눌 수 있음 | 현재 모델·GPU 재사용. AWB의 초기 구현으로 선택 |
| ElevenLabs Flash v2.5 / v4 Turbo | Flash는 TTS WebSocket, v4 계열은 Text-to-Dialogue WebSocket. 텍스트를 나눠 넣고 오디오를 받음 | 공식 API 표시가 둘 다 $0.04/1,000자. 현재 ElevenLabs 어댑터는 파일 출력이며 별도 스트리밍 어댑터가 필요 |
| Cartesia Sonic | WebSocket `context_id` + `continue`, PCM 출력, context 취소 | Pro 월 $5/100K credits, TTS 1자=1 credit. 한국어 지원. AWB 신규 공급자 추가 필요 |
| Google Chirp 3 HD | gRPC 양방향 텍스트/오디오 스트리밍, 한국어 `ko-KR` | 정가 $30/백만 자, 무료 사용량·할당량 별도. 기존 AWB REST API-key 어댑터와 다른 인증/전송 배선 필요 |

가격은 조사 당일 공식 페이지의 USD 표기이며 세금·플랜 조건·무료 사용량은 별도다. 공식 업체 수치인
Flash 약 75ms, v4 Turbo 중앙 추론 약 100ms는 AWB의 STT·LLM·네트워크를 포함한 실측값이 아니다.
한국어의 자연스러움과 한영 혼용 발음은 동일한 문장·목소리 조건으로 직접 비교해야 한다.

근거: [vLLM-Omni v0.30.0 고정 소스](https://github.com/vllm-project/vllm-omni/blob/v0.30.0/docs/serving/speech_api.md),
[vLLM 스트리밍 API](https://docs.vllm.ai/projects/vllm-omni/en/stable/serving/speech_api/),
[ElevenLabs WebSocket 구분](https://elevenlabs.io/docs/eleven-api/guides/how-to/websockets/tts-vs-ttd-websockets),
[ElevenLabs API 가격](https://elevenlabs.io/pricing/api), [ElevenLabs 모델](https://elevenlabs.io/docs/overview/models),
[Cartesia WebSocket](https://docs.cartesia.ai/api-reference/tts/websocket), [Cartesia 가격](https://www.cartesia.ai/pricing),
[Cartesia 언어](https://www.cartesia.ai/languages),
[Chirp 3 HD 스트리밍·언어](https://docs.cloud.google.com/text-to-speech/docs/chirp3-hd),
[Google 가격](https://cloud.google.com/text-to-speech/pricing).

### 연구·오픈소스 후보

- [Qwen3-TTS Technical Report, 2026-01](https://arxiv.org/abs/2601.15621): 텍스트·음성의 dual-track 생성과
  12.5Hz 토크나이저, 인과적 오디오 디코더를 사용한다. 논문의 97ms 첫 패킷은 해당 실험 조건의 수치다.
  [공식 구현](https://github.com/QwenLM/Qwen3-TTS)과 현재 vLLM 서빙이 있으므로 AWB에 연구 모델을 새로 학습할 필요가 없다.
- [SpeakStream, 2025-05](https://arxiv.org/abs/2505.19206): 텍스트와 음성 조각을 교차 학습해 입력 텍스트가
  계속 들어오는 동안 음성을 생성하는 접근. 문장 경계 대기 자체를 줄이는 연구 방향이다.
- [FlashTTS, 2026-06](https://arxiv.org/abs/2606.09141): 지연된 여러 트랙, 다중 토큰 예측과 flow distillation으로
  문장 버퍼링·디코딩 지연을 줄인다. 논문 첫 패킷 325ms를 다른 모델의 광고 수치와 동등 조건으로 비교하면 안 된다.
- [X-Square-Robot/Qwen3TTS-Streaming](https://github.com/X-Square-Robot/Qwen3TTS-Streaming): Qwen 기반의
  토큰 입력 스트리밍 대안. 개발자 RTX 5090 벤치마크는 현재 GB10 환경의 보장이 아니므로 별도 검증 대상으로 둔다.

### AWB 전송 계약과 적용

- `GET /api/voice/config`의 `tts.streaming`은 AWB 공급자 어댑터의 PCM 스트리밍 지원 여부다. 현재 `local`만 지원한다.
  다른 공급자를 선택했을 때도 완성 문장부터 기존 합성을 요청하지만 오디오는 기존 파일 방식으로 재생한다.
  공급자를 자동으로 바꾸거나 스트리밍 실패를 성공한 것처럼 숨기지 않는다.
- `POST /api/voice/speakable {text, summary, partial:true}`는 누적 텍스트에서 확정된 부분만 정리한다.
  구간 종료 때 `partial:false`로 남은 문장을 마무리한다. 클라이언트는 이미 읽은 접두부를 빼고 추가분만 보낸다.
- `POST /api/voice/speech/stream {text}`는 기존 `voice.use` 권한으로 보호한다. 응답은 `audio/pcm`,
  `X-Audio-Sample-Rate: 24000`, `X-Audio-Channels: 1`, `Cache-Control: no-store, no-transform`,
  `X-Accel-Buffering: no`다. 서버가 키를 보관하고, backpressure·합성 제한 시간·클라이언트 취소를 처리한다.
- Python 게이트웨이는 `stream:true, stream_format:"audio", response_format:"pcm", sample_rate:24000`를
  vLLM-Omni로 보낸다. `stream:true`만 쓰면 현재 버전은 **SSE**를 반환하므로 raw PCM 재생기에 바로 줄 수 없다.
  기존 WAV 디코딩 → MP3 인코딩은 스트리밍 경로에서 건너뛴다. 목소리·스타일은 기존 `voices.json`을 사용한다.
- 웹은 Fetch ReadableStream → Web Audio 예약 재생, Android 백그라운드는 HTTP InputStream → AudioTrack을 쓴다.
  새 발화·중단·화면 이탈에서는 재생과 진행 중 요청을 취소하고, `[[sleep]]`은 턴과 낭독이 끝난 뒤 처리한다.
- 적용 순서: **로컬 Python 게이트웨이 → AWB 서버/웹 → Android 앱 업데이트**. 게이트웨이가 예전 MP3를 반환하면
  형식 오류를 표시한다. 모델 재설치나 agent-manager 변경은 필요 없다.
- 검증은 가짜 스트리밍 업스트림으로 첫 패킷 선전달, EOF 전 재생, 홀수 바이트 경계, 취소, 중복 낭독 방지,
  Markdown 보류, 기존 HTTP 권한을 확인한다.
- 2026-10-15 Ragnar 게이트웨이 실측: Sohee의 “네, 듣고 있어요. 무엇을 도와드릴까요?” 요청에서 첫 PCM
  0.335초, 전체 전송 1.887초, 5패킷·192,000바이트(4초 음성). 이는 단일 GPU 요청의 HTTP 수신 측정이며
  STT·LLM·브라우저/휴대폰 재생을 포함한 대화 지연이나 반복 벤치마크는 아니다.

## Operator

### 실체 — 고정된(pinned) Agent Session

| | Agent Session (채택) | ChatRoom DM (폐기된 workspace assistant 방식) |
|---|---|---|
| CLI 선택 | 세션 = (Host, CLI) — 그대로 고른다 | runtime identity 로 dispatch |
| 응답 | ACP 스트림 그대로 — 문장 단위 낭독 가능 | `send_chat_room_message` 호출 단위 |
| 위험 작업 확인 | `session/request_permission` 이 사용자에게 릴레이된다 → 음성 확인으로 잇기 쉽다 | 어댑터 tier 로 사전 결정 |
| 기록 | CLI 홈(호스트) | AWB DB |
| 실행 identity | 운영자 로그인 또는 고정된 credential | 격리 cli-home |

CLI 선택·권한 릴레이·스트리밍이 이미 있고 chat 모드의 기본 표면이다. 기록이 호스트에 있다는 약점은 operator 를
서버와 같은 상시 장비(rolf)에 두어 상쇄한다. operator 는 admin 전용이다(사이트 권한을 가진 에이전트이므로).

### 설정 — 여러 operator, 이름 (P3 구현)

operator 를 고르는 화면을 따로 만들지 않는다 — **세션을 여는 화면이 이미 Host · CLI · 모델 · 작업 폴더를 고른다**
(새 세션 대화상자의 `RuntimeSelectionFields`, 실행은 agent-manager). 원하는 조합으로 세션을 연 뒤 세션 헤더 ☰ 메뉴의
**☆ Make operator…** 를 누르고 **이름**을 붙이면 그 세션이 operator 가 된다(admin). 등록과 함께 짧은 등록 알림을 그
세션의 다음 프롬프트로 보낼 수 있다 — operator 지침(아래)은 AWB 가 넣는다. operator 는 **여러 개** 둘 수 있다(예: rolf 의 Claude "자비스", ragnar 의 Codex
"프라이데이") — 사이드바 맨 위의 **OPERATORS** 가 어디서든 각 세션을 연다.

화면은 operator 목록을 탭 하나에 하나만 받아 둔다(`apps/client/src/voice/operator.ts`, `utils/retainedList.ts`). **불러오기에 실패해도 빈 목록으로 기억하지 않는다.** 마지막으로 받은 목록을 그대로 보여 주고 1초부터 30초까지 간격을 늘려 다시 묻는다. 연결 실패, 5xx, 408, 429에만 재시도하고, 다른 4xx에는 재시도하지 않는다. 이 브라우저의 SSE가 다시 연결되면 목록을 다시 받는다. 2026-12-11에는 배포 재시작 중에 한 번 실패한 것이 `[]`로 캐시돼, 새로고침할 때까지 사이드바의 OPERATORS가 통째로 사라졌다. 같은 이유로 사이드바의 Sessions 호스트, Teams/Missions, Chat 방 목록도 실패하면 마지막 목록을 유지한다. 계정을 바꿀 때만 목록을 비운다.

오퍼레이터 이름 옆의 점은 음성 호출을 꺼 두어도 세션 상태를 표시한다. 작업 중에는 점이 깜빡이고, 승인이나 답변이 필요하면 고리가 표시된다. 목록을 접으면 **OPERATORS** 옆에 점이 나타나며, 여러 세션 중 사람의 응답을 기다리는 세션을 먼저 표시한다. 점에 포인터를 올리면 상태를 읽을 수 있다.

- 이름은 부르는 말(웨이크워드)이다. 음성 인식이 이름을 다른 철자로 적을 수 있어(`Jarvis` → `자비스`) **별칭**을 함께
  둔다. 이름·별칭은 operator 끼리 겹칠 수 없다(대소문자·공백·문장부호 무시, 409 `operator_name_taken`). 등록
  대화상자의 **🎙 불러 보기** 가 "헤이 <이름>" 을 실제 엔진으로 받아 적어 보고, 이름이 다르게 적히면 그 철자를 별칭으로
  더한다 — 키워드 모델 학습 대신 이 확인이 인식률을 정한다.
- 저장: SystemSettings 한 행 `operator.sessions`(JSON 배열: id · name · aliases · manager_id · cli · session_id · cwd · title ·
  created_at · created_by · updated_at). 한 개만 두던 시절의 `operator.session` 은 처음 읽을 때 이름 "Operator"(별칭
  "오퍼레이터")로 옮기고 지운다 — 이름을 바꿔 쓴다. Admin Settings 정의 목록에는 넣지 않는다(`modules/voice/operator-config.ts`).
- REST: `GET /api/voice/operators`(voice.use) · `POST` / `PATCH /:id` / `DELETE /:id`(admin). 세션 주소는 바꾸지 않는다 —
  다른 세션이면 새로 등록한다. 읽고-고치고-쓰기는 한 줄로 세운다(`updateOperators`).
- operator 이름·별칭은 **모든 전사의 용어집에 더한다**(`VoiceService.transcribe`) — 엔진이 등록한 철자로 적게.
- Admin → Voice 의 **Operators** 카드가 목록을 보여 주고 이름·별칭을 고치거나, 장비에서 사라진 세션의 등록을 푼다.
- CLI 를 바꾸려면 다른 CLI 로 세션을 열어 등록한다 — 이전 세션은 세션 목록에 남고, 컨텍스트는 이어지지 않는다.

### 지침 (persona)

지침의 원본은 **서버 한 곳**에 있다(`apps/server/src/modules/voice/operator-instructions.ts`). 화면이나 작업 폴더의
파일에 사본을 두지 않는다 — 예전에는 등록할 때 화면이 지침을 프롬프트로 한 번 보내고 operator 에게 `AGENTS.md` 에 옮겨
적게 했는데, 그러면 지침을 고쳐도 이미 등록된 operator 는 예전 판으로 돌았다(2026-12-10).

- **글의 구성**: 고정 부분 + 운영 지침. 고정 부분(`operatorFixedInstructions(name)`)은 그 이름으로 불린다는 것 · 말하기용
  요약 먼저 · 작업 보고와 말로 답하기 · **다른 세션에 일 시키기**(사용자가 시킨 일은 바로, 사용자의 말이 없는 턴에서는
  권한 모드에 따라 바로 보내거나 제안 — 아래 "자동 전송") · **대화를 마치면 답 끝에 `[[sleep]]`**(아래 "음성 지원 · 잠들기") ·
  위험 작업은 복창 확인 · 발음이 비슷한 이름(rolf/ralf/ragnar)·숫자는 되묻기를 담는다. 답 전하기(권한 요청 · 질문)와 작업
  지시 보내기는 항목을 나눠 적는다 — 앞의 것은 권한 모드와 무관하게 언제나 사용자가 고른 턴에서만이다. "작업 폴더의 AGENTS.md·CLAUDE.md 같은 파일과 다르면 이 시스템 지침이 우선" 이라고도 적는다. **운영 지침**은
  계정마다 화면에서 고치는 부분이고 기본값은 위임 규칙이다(`DEFAULT_OPERATOR_GUIDANCE` — 무엇을 맡기고 무엇을 직접
  하는지 · 세션 고르기(`list_sessions` 의 `context_tokens`) · 모델과 effort · 맡기는 프롬프트에 넣을 것 · 프로젝트의 완료
  기본값(`completion_default`, [티켓과 프로젝트](tickets.md)) · 되돌리기 어려운 일의 확인).
- **판(version)**: 최종 글의 sha256 앞 12자. 같은 입력이면 같은 글 · 같은 판이고, 이름 · 운영 지침 · 모델 등급 설정 중
  하나라도 바뀌면 판이 바뀐다. 글 끝에 `(operator 지침 v<판>)` 이 붙는다.
- **모델 이름은 글에 넣지 않는다**: 운영 지침의 `{{model.top}}` · `{{model.high}}` · `{{model.standard}}` · `{{model.light}}`
  자리를 Admin Settings 의 `operator.model_tier.*`(기본 Fable 5.2 · Opus 5.5 · Sonnet 5.5 · Haiku 5.5)로 채운다. 모르는 자리는
  그대로 남긴다(오타가 조용히 사라지지 않게).
- **저장과 REST**: 운영 지침은 SystemSettings `operator.guidance.<account_id>`(행이 없으면 기본값 — 기본값을 고친 배포가
  따라온다). `GET /api/voice/operators/guidance?account_id=` → `{ guidance, is_default, default_guidance, max_chars,
  model_tiers }`, `PUT /api/voice/operators/guidance` `{ account_id?, guidance }`(`null` 이나 기본값과 같은 글 = 기본값으로
  되돌리기, 8,000자 상한 `guidance_too_long`). 볼 수 있는 계정만(`account_access_denied`). 화면은 operator 설정 창
  (세션 헤더 ☰ → operator, Admin → Voice 의 Operators 카드)의 **운영 지침** 칸이다.

**전달** — 서버는 세션을 (다시) 띄울 수 있는 요청(`open` · `prompt` · `set_config_option` · `set_mode` · `restart`)마다
`operator_instructions` 를 싣는다: 등록된 operator 세션이면 `{ version, text }`, 아니면 `null`, 지침을 못 읽었으면 필드를
비운다(`AgentSessionsService.operatorInstructions`). Agent Manager 가 받아서(`apps/agent-manager/src/lib/operator-instructions.ts`,
`agent-session-runner.ts`):

1. **세션을 띄울 때 시스템 지침으로 넣는다.** claude 는 ACP `session/new` · `session/load` 의 `_meta.systemPrompt.append`
   (`CliSessionSpec.systemInstructions.sessionMeta`) — 새로 열 때도, 기록에서 불러올 때도, 매니저가 프로세스를 다시 띄울
   때도 같은 길이다(모두 서버 요청을 들고 `#openAdapter` 를 지난다). 컴팩션 뒤에도 시스템 지침은 남는다.
2. **시스템 통로가 없는 CLI 는 프로세스의 첫 턴 앞에 전문을 붙인다.** codex 가 여기에 든다: `developer_instructions`
   (env `CODEX_CONFIG`)는 **새 스레드에만** 적용되고 재개한 스레드에는 들어가지 않는다(codex 0.174 실측 — 재개에 다른
   값을 줘도 처음 값으로 답했다). operator 는 이미 있는 세션을 등록하는 것이라 언제나 재개 경로이므로 통로로 쓰지 않는다.
3. **판이 바뀌면 다음 새 턴 앞에 한 번 붙인다.** 프로세스가 받은 판을 기억해 두고(`LiveSession.operatorInstructionsVersion`)
   요청의 판이 다르면 "operator 지침이 바뀌었다" 와 새 전문을 붙인다. 이미 떠 있던 세션이 처음 operator 로 등록될 때도
   같은 길이다(받은 판이 없다 → 전문). 등록이 풀리면(`null`) 해제를 한 번 알린다. 턴이 실패하면 받은 것으로 치지 않아
   다음 턴에 다시 붙는다. slash command 와 턴 중 끼워 넣기(steering)에는 붙이지 않는다.

턴 앞에 붙는 글은 `[AWB operator 지침 v<판>]` … `[/AWB operator 지침]` **블록**이다(`· 변경` · `· 시스템 지침 적용` ·
`해제`). 시스템 지침으로 뜬 프로세스도 첫 턴에 한 줄짜리 "시스템 지침 적용" 블록을 받는다 — 대화 기록에 예전 판 전문이
남아 있어도 **가장 나중에 받은 표시가 지금 따를 판**이 되게 하기 위해서다. 전사에는 `system` 이벤트
(`code: 'operator_instructions'`, `kind` · `version` · `detail`)로 남고 화면은 접어서 보여 준다(펼치면 붙인 글). 기록을
다시 읽을 때는 리더가 사용자 글에서 블록을 떼어 같은 이벤트로 내보내므로(`splitManagerPromptPrefix`), 사용자 프롬프트 ·
세션 제목 · `get_session_messages` · 끊긴 턴 잇기에는 사람이 한 말만 남는다.

등록할 때 보내는 것은 지침이 아니라 **등록 알림** 한 문단이다(`apps/client/src/voice/operator.ts`
`operatorRegistrationNotice`) — operator 가 지침을 지금 읽고 준비됐다고 답하게 할 뿐이고, 보내지 않아도 다음 턴에 지침이
함께 간다. "지침 다시 보내기" 는 없다. 작업 폴더에 예전 지침으로 만든 `AGENTS.md` 가 남아 있으면 지워도 된다 — 남아
있어도 시스템 지침이 우선이라고 지침이 말한다. operator 는 전용 폴더(예: `~/awb-operator/`)에서 여는 것을 권한다.

- 회귀: `apps/server/test/operator-instructions.test.mjs`(글 · 판 · 등급 채우기 · REST · 요청에 실리는 값),
  `apps/agent-manager/test/agent-session-runner.test.mjs` "operator instructions …"(load 의 `_meta` · 한 번만 붙이기 · 변경 ·
  해제 · 통로 없는 CLI), `apps/agent-manager/test/operator-instructions.test.mjs`(블록 왕복 · 기록 리더),
  `apps/client/test/operator-instructions.test.mjs`(접힌 블록 · 운영 지침 편집).

### 세션의 로그인 선택

operator가 `open_session`이나 `update_session_settings`에서 `credential`을 지정하면
`answer_session_permission`과 같은 사용자 턴 검사를 거친다. 작업 보고·호스트 점검·연결 앱 메시지로
시작한 턴에서는 자동 전송 모드여도 로그인을 지정할 수 없다. [로그인 후보와 사용법](agent-sessions.md#mcp에서-세션-로그인-바꾸기)

### 권한 — 사이트 전체 (P3 구현)

세션의 AWB MCP 는 매니저 키로 주입되고(`apps/agent-manager/src/lib/agent-session-runner.ts` `#defaultMcpServers`),
일반 Account-scoped MCP 연결은 그 계정 범위로 제한된다(`mcp/shared/authz.ts`의 역사적 helper 이름
`callerCanAccessAccount`). Host는 장비 신원이고, 페어링 키의 `account_id` stamp만으로
Host의 실행 접근 범위를 정하지 않는다.

**operator 로 등록된 세션의 MCP 연결만 그 묶음을 푼다**(`modules/voice/operator-config.ts` `isOperatorConnection`,
`mcp.controller.ts`). 조건은 셋이 다: ① 매니저가 Agent Session 에 주입한 연결(`X-AWB-Client-Type: agent-session`),
② `X-AWB-Session-Id` 가 등록된 operator 세션 중 하나(새로 만든 세션의 연결은 세션 id 대신 매니저가 정한 참조값을 싣고,
하트비트 `agent_sessions[].mcp_session_ref` 가 알려 준 대응으로 바꿔 본다 — 예전 매니저는 `'new'` 를 실어 operator 가 Restart
전까지 인식되지 않았다), ③ 키가 그 operator Host 의 full 키. 풀린 연결은 Host 신원(장비 단위,
계정 scope 없음)으로 판정된다. 판정은 요청마다 다시 한다 — 이미 열린 MCP 세션도 지정·해제 직후의 요청부터 맞는
범위로 돈다(지정값은 5초 캐시, 지정·해제 때 즉시 버림).

- 처음에는 agent-manager 를 바꾸지 않는 방식으로 만들었지만, 새 세션의 연결이 `'new'` 를 싣는다는 것을 운영에서 발견해
  하트비트 `mcp_session_ref` 를 더했다(server · agent-manager 같은 PR). 처음 생각한 "operator 전용 키를 open RPC 로
  넘기기" 와 신뢰 경계가 같다 — 어느 쪽이든 그 장비의 사용자로 도는 다른 프로세스가 매니저 키를 읽고 같은 헤더를
  만들 수 있다. 그래서 지정은 admin 전용이고, 풀린 연결이 처음 붙을 때 `MCP` 로그를 남긴다.
- 회귀: `apps/server/test/voice-operator-scope.test.mjs`(등록 전 거부 → 등록 후 허용 → 다른 세션은 거부 → 두 번째 operator 도
  허용 → 하나를 해제하면 그 하나만 거부), `voice-operators.test.mjs`(옛 단일 값 이전 · 이름 충돌 · 겹친 쓰기).

### 음성 지원 · 잠들기 (2026-10-04)

"헤이 <이름>" 하고 부르면 그 operator 가 깨어나고, 깨어 있는 동안은 이름 없이 이어서 말한다. 대화를 마치는 말이
나오면 operator 가 알아듣고 다시 잠든다.

```
잠듦 ─ 헤더 👂 on ─▶ 상시 청취(WakeListener: VAD → /voice/transcribe?purpose=wake → matchWake)
  │                                         │ "헤이 자비스, 오늘 배포 상태 알려줘"
  │                                         ▼  신호음 ↑ · 그 세션 화면으로 이동
  │                              깨어 있음: 대화 모드가 스스로 켜지고 호출어를 포함한 발화 전체가 첫 요청으로 간다
  │                                         │ 이름 없이 계속 대화(답은 탭이 숨어 있어도 읽는다)
  └──── 신호음 ↓ ◀── operator 답 끝의 [[sleep]] 을 다 읽은 뒤 · 60초 조용 · 💤/🎙 끄기 · 화면 이탈
```

- **확인은 글자로 한다.** 키워드 모델(openWakeWord · Porcupine)은 이름마다 따로 학습해야 해서 "이름을 마음대로" 와 맞지
  않는다. 잠든 동안 들린 발화마다 셀프호스팅 STT(ragnar Qwen3-ASR, 한 발화 ~0.2초)로 받아 적고 맨 앞이 부르는
  말인지 본다(`apps/client/src/voice/wake.logic.ts` `matchWake`): 앞머리(헤이 · hey · 하이 · 오케이 · 야 …) + 이름, 또는
  이름 + 부름 조사(…야 · …아). 대소문자·공백·문장부호를 무시하고, 한글은 **소리 나는 대로** 자모로 풀어(받침과 초성을
  같은 자음으로, 묵음 ㅇ 은 빼고, ㅐ/ㅔ 같은 모음은 하나로) 이름 길이에 비례하는 만큼만 틀려도 같은 이름으로 본다 —
  실측으로 ragnar ASR 이 용어집 없이 "자비스" 를 **"잡이스"** 로 적었다(연음, 같은 소리). 이름은 낱말 경계에서 끝나야 하고,
  문장 중간·이야기("자비스 진짜 좋다")는 부름이 아니다.
- **이름만 한 발화는 부름이 아니다.** Qwen3-ASR 은 짧은 잡음이나 말의 앞부분에 대해 문맥으로 준 용어집을 그대로 읊는다
  (실측: "헤이 자비스" 앞 1.5초 → "자비스, Jarvis."). 이름 단독을 받으면 기침 한 번에 깨어난다. 서버도 용어 둘 이상만으로 된
  전사를 메아리로 보고 버린다(`isVocabularyEcho`, 응답 `ignored: 'vocabulary_echo'`; Voice lab 은 날것 그대로).
- **상시 청취는 셀프호스팅 STT 에서만** 받는다(`?purpose=wake`, 아니면 409 `voice_wake_needs_self_hosted`, `/voice/config` 의
  `wake.ready`). 깨어 있지 않은 동안 마이크 근처의 모든 말이 엔진으로 가므로, 비용이 들고 대화가 바깥으로 나가는
  클라우드 엔진에서는 켜지 않는다.
- **단말마다 음성 지원을 켠다**(localStorage `awb.voice.wake`, 맨 위 헤더의 👂 — 듣기 + 읽기 한 묶음. 359px 이하에서는
  계정 메뉴). 클라우드 엔진에서도 켜진다: 이름 부르기만 빠지고 작업 소식·답은 그대로 소리로 온다. 스위치는 언제나
  눌리고, 엔진이 모두 꺼져 있거나 설정을 읽지 못해 켤 수 없으면 그 이유를 알린다(`voice/WakeToggle.tsx` `voiceAbility`).
  예전에는 사이드바 OPERATORS 머리에 있었고, 이름 부르기를 쓸 수 없으면 스위치 전체가 잠겼다(2026-12-31에 바꿈).
  알림의 자동 마이크는 별도 옵션(`listenAfterWorkSound`, 화면에서는 "Open operator and microphone on notification")으로 제어한다.
  음성 지원이 켜져 있을 때만 작업·질문 알림을 받으면 해당 operator의 세션 화면으로 이동하고 입력창에 포커스를 둔 뒤,
  입력창의 🎙 대화 모드를 자동으로 켠다. 작업을 보낸 원래 세션이 아니라 알림의 operator로 연결한다.
  음성 지원이 꺼져 있으면 듣지도 읽지도 않는다 — 알림은 토스트와 알림음까지만 받고 operator 세션으로 이동하지 않으며,
  대화 답 알림(TTS)과 세션 종료 낭독("답을 소리로 읽기" 설정과 무관)도 건너뛴다.
  마이크 준비를 알림음의 재생 완료에 의존시키지 않으므로, 자동 재생이 막혀도 마이크 시작은 진행된다.
  알림음·답을 읽는 동안에는 듣기를 쉬고 끝나면 다시 듣는다. 사용자가 "보고해"라고 말하기 전에는
  질문을 읽거나 프롬프트를 보내지 않는다. 마이크를 끄거나 화면을 떠나거나, 듣는 중 60초 조용하면 다시 잠든다.
  다른 탭의 상시 청취도 대화 모드가 켜져 있는 동안 쉬며 종료하면 다시 이름을 기다린다.
  한 단말에서는 한 탭만 상시 청취한다(Web Lock
  `awb-voice-wake-listener`). 탭이 숨어 있어도 듣는다 — 켜 둔 단말을 스피커처럼 쓰는 것이 이 기능의 쓰임새다. 무엇을
  읽는 동안은 쉬고, 대화 모드가 마이크를 쓰는 동안(`wakeStore.claimMic`)은 마이크를 열지 않는다. 브라우저는 사용자
  동작 전에는 소리 처리를 막으므로, 새로고침 직후에는 화면을 한 번 누르면 시작한다(상태 `tap`).
- **잠들기는 operator 가 정한다.** "고마워" 같은 낱말로 화면이 추측하지 않는다 — "고마워, 그리고 하나 더" 를 끝으로
  읽으면 안 된다. 지침이 "대화를 마치는 말이면 짧게 인사하고 답 맨 끝에 `[[sleep]]`" 을 가르치고, 화면은 그 표시를 떼어
  읽은 뒤(낭독 정리 `toSpeakable` 도 지운다) 잠든다. 긴 세션에서 지침이 요약돼 사라져도 규칙이 남도록 깨어난 뒤 첫 요청
  앞에 안내 한 줄(`WAKE_PROMPT_NOTE`)을 붙이고, 화면은 그 줄을 떼고 "🎙 불러서 시작" 으로 보여 준다.
- 그 밖에 잠드는 경우: 답을 기다리거나 읽는 동안이 아닌데 60초 조용(`WAKE_IDLE_SLEEP_MS`), 💤 잠들기 또는 🎙 끄기,
  그 operator 화면을 떠남(마지막 화면이 닫히면 한 틱 뒤 — React 개발 모드의 붙였다 떼기를 견디게), 깨어났는데
  10초 안에 화면이 열리지 않음.
- **호출도 대화의 첫 턴이다.** "헤이 자비스"만 말해도 발화 전체를 해당 operator에 보내고, operator가 듣고 있다고 짧게 답한다.
  첫 요청의 음성 안내에도 이 규칙을 실어 기존 operator 세션에도 적용한다. 이어진 요청이 있으면 함께 전달해 그 요청에 답한다.
  깨어 있는 동안 다시 부를 때도 발화 전체를 보낸다. **다른 operator 를 부르면 그쪽이 깨어나 답한다**(화면 이동).
  군소리("음", "어")는 보내지 않는다 — "네" 는 확인 대답이라 보낸다.
- 검증: 헤드리스 Chromium 가짜 마이크에 ragnar TTS 로 만든 "헤이 자비스." / "오늘 배포 상태 알려줘." / "고마워, 이제 됐어." 를
  넣고 실제 ragnar ASR 로 — 듣기 시작 1.6초 → 이름 인식 216ms → 깨어나 세션 화면·대화 모드까지 0.3초 → 첫 요청(안내 한 줄
  포함) 전송 → 두 번째 말은 답 뒤로 큐 → `[[sleep]]` 답에 잠듦 → 다시 "Hey, 자비스." 로 깨어남.
- 회귀: `apps/client/test/voice-wake.test.mjs`(부르는 말 · 메아리 · 철자 틀림 · 잠들기 표시 · 탭 상태),
  `apps/server/test/voice-gateway.test.mjs`(메아리), `voice-http.test.mjs`(purpose=wake 거절/허용, 용어집의 이름).
- 남은 것: 앱(P4)에서는 화면이 꺼져 있어도 들어야 한다 — 브라우저 탭으로는 안 되고 네이티브 서비스(Foreground Service +
  같은 VAD/전사 경로)가 맡는다.

### 먼저 말 걸기

MCP 도구 `notify_user(text, priority)` — operator(또는 다른 에이전트)가 사용자에게 말로 알릴 때. announcer 로 간다.
`docs/runbooks/mcp-tool-wiring.md` 를 따른다(TOOL_AUTHZ_TABLE tier, ticket-ref-capture 분류).

## 음성 알림

### 작업 보고 — 세션 소식은 operator 가 전한다 (2026-10-04)

세션마다 따로 말하지 않는다. AWB 를 거쳐 연결된 세션(driver 가 있는 Agent Session)의 턴이 끝나거나(오류 포함)
사용자의 승인·답을 기다리면, **AWB 가 그것을 알아채 operator 에게 보고**하고, operator 가 쓴 요약이 사용자에게
선택한 알림음(+토스트)으로 간다. 자세한 설명은 사용자가 operator 에게 요청한 뒤 TTS 로 듣는다.

**음성 지원 스위치로 끈다(2026-10-09 사용자 요청).** 맨 위 헤더의 👂 스위치는 단말마다 따로라, 화면이 켤 때 ·
끌 때 · 앱이 열릴 때 `PUT /api/voice/support { device_id, enabled }` 로 서버에 알린다(`VoiceSupportService`, SystemSettings
`operator.voice_support_devices` — 배포 재시작에도 남는다). 그 사용자의 **단말이 모두 꺼져 있으면** 세션 턴 종료 · 오류를
operator 에게 보고하지 않고 직접 알림으로 돌리지도 않는다(결과를 전하는 기능 자체를 끈 것). 단말이 하나라도 켜져 있으면
보고한다 — 일주일 넘게 소식 없는 단말은 이 판단에서 빠지고, 남은 단말이 없으면 마지막 선택을 따르며, 한 번도 알려 온 적이
없으면 예전처럼 보고한다. 꺼져 있어도 보내는 것 둘: **승인 · 질문 대기**(놓치면 15분 뒤 취소된다)와 **operator 가 시킨 작업의
결과**(아래 "작업 제안" — 그 operator 의 일이다). operator 가 하나도 없으면 스위치도 보이지 않으므로 그때의 직접 알림은 그대로다.
회귀: `apps/server/test/voice-support-switch.test.mjs`(HTTP 로 끄고 켜서 보고가 멈추고 다시 가는지),
`voice-operator-reports.test.mjs`(단말 OR 규칙 · 예외 둘 · 재시작 뒤 기억 · operator 없을 때), `apps/client/test/voice-support-switch.test.mjs`.

```
세션 턴 종료 · 오류 · 승인/질문 대기 (agent_session_update/event — 서버가 이미 안다)
   │  사용자가 그 세션 화면을 보고 있어도 보고한다 — "보고 있음" 표시(VoicePresenceService, 화면이 30초마다 알린다)
   ▼
OperatorReportService: 받을 operator = 같은 호스트(여럿이면 최근 대화) → 없으면 가장 최근에 대화한 operator
   │  바쁘면(사용자와 대화 중) 줄 세웠다가 한가해지면 묶어서 한 번에
   ▼
operator 세션에 대신 보낸 프롬프트 "[AWB 작업 보고] … 1. 완료 — rolf / Codex · '배포 정리' · 12분 …"
   ▼  (operator 가 1~2문장 요약)
voice_announcement kind `operator_report`(+ operator 이름) → 토스트 "🎙 자비스: …" + 선택한 알림음
동시에 해당 operator 화면으로 이동 → 입력창 포커스 + 🎙 대화 모드 자동 시작
사용자: "보고해" / "무슨 작업이 끝났어?" → 그 operator에 음성 요청 전송 → 답변만 TTS
```

- **알림 시 operator·마이크 자동 열기**는 VOICE와 알림 옵션에서 끌 수 있다. 브라우저의 마이크 권한과 STT가 필요하다
  (대화 입력이므로 클라우드 STT도 지원하며, 상시 청취의 셀프호스팅 조건과 별개다).
  알림음을 재생하는 탭에서 해당 operator 화면과 입력창의 🎙 마이크를 연다. 소리의 자동 재생이 막혀도 마이크 준비는 진행한다.
  음소거 또는 자동 마이크 옵션을 끈 경우 자동으로 열지 않는다. 사용자가 마이크를 끄거나 화면을 떠나면 진행 중인 인식을 취소한다.
  알림음만 듣고 선택지 번호를 말하면 operator가 먼저 질문과
  선택지를 설명해 확인하며, 승인·답변 전송은 사용자가 시작한 턴에서만 허용한다.
  모델 로딩·마이크 권한·브라우저 사용자 동작 대기는 60초 무응답 시간에 포함하지 않는다.
  오디오 처리는 사용자 동작 안에서 먼저 재개하고, 정지된 `AudioContext`를 실제 청취 중으로 표시하지 않는다.
  자동 마이크 옵션을 꺼 두어도 최근 보고 operator를 10분간 기억한다. 사용자가 👂를 직접 켜고 명시적으로
  "보고해"라고 요청하면 그 operator로 연결한다. 다른 일반 발화나 선택지 번호는 이 기억만으로 전달하지 않는다.
  내 목소리 필터의 거절·너무 짧은 발화는 헤더의 스위치와 대화 입력창에 이유를 표시한다.

- **감지는 AWB 가 한다(MCP 자가보고가 아니다).** 턴 종료·승인 대기는 AWB 가 이미 정확히 알고, 승인 대기로 멈춘
  세션은 MCP 도구를 부를 수도 없으며, 에이전트마다 "끝나면 보고해" 를 지키길 기대할 수 없다.
- 받을 operator 는 `routeOperators()`(`modules/voice/operator-report.ts`). "대화" 는 사용자가 시작한 operator 턴이다 —
  AWB 가 보낸 보고 턴은 세지 않는다. 시각은 `OperatorEntry.last_conversation_at` 에 1분 간격으로 남는다(재시작 뒤에도).
- 보고는 `AgentSessionsService.promptOnBehalf()` — 화면이 보낸 것처럼 driver 의 라이브 전사에 프롬프트 행도 흘린다.
  소유 계정은 `OperatorEntry.account_id`와 해당 세션의 `AgentSessionExecution`에서 해소한다.
  재개는 고정된 credential/config/backend를 사용하며 화면의 계정 힌트나 나중에 바꾼 기본값으로 대체하지 않는다.
  전사는 보고 프롬프트를 "📋 AWB 작업 보고 · n건" 으로 접는다.
- **조용히 버리지 않는다.** operator 에게 닿지 못하면(호스트 꺼짐) 다음 후보로, 아무도 안 되거나 operator 가 보고 턴을
  실패·10분 무응답하면, 승인·질문 보고가 바쁜 operator 를 2분 넘게 기다리면(요청은 15분이면 취소된다), 나머지는
  20분 넘게 기다리면 — 아래 템플릿 문장으로 직접 알린다. 등록된 operator 가 없으면 예전처럼 직접 알린다.
  operator 의 호스트가 끊겼어도 마지막 소식이 3분 안이면(`OPERATOR_HOST_RETURN_MS`) 넘기지 않고 줄에 둔다 — 배포로 서버가
  다시 뜨면 모든 operator 의 호스트가 함께 끊겨 있어, 다음 후보로 넘겨도 아무에게도 닿지 않는다.
- operator 자신의 턴은 보고하지 않는다. 사용자가 그 operator 화면을 떠나 있을 때 끝난 대화 턴은 operator 의 답 자체를
  들려준다(`operator_reply`). operator 가 사용자의 승인을 기다리면 직접 알린다.
- **보고 있는 세션도 보고한다**(2026-10-04 사용자 결정) — operator 가 사이트의 흐름을 결과까지 알게. **승인·질문은 보고
  있어도 알림음을 낸다**(`shouldSpeakAnnouncement`). 사용자가 operator 를 불러 자세한 내용을 요청하면 선택지를 설명하고
  말로 답을 받는다. 알림음만 듣고 번호를 말한 경우에는 어떤 선택인지 먼저 확인한다. 그 밖의 보고에 "보고 있음" 이 붙으면 **소리로 전하지
  않는다**: 전부 보고 있던 것이면 operator 에게 기록만 하고 한 문장으로 확인하라고 하고 알림을
  내지 않으며, 섞여 있으면 보고 있던 것은 요약에서 빼라고 한다(화면 이동도 안 본 세션으로). 직접 알림 대체 경로도 보고
  있던 것은 말하지 않는다.
- **서버가 다시 떠도 보고한다** — 세션의 driver 는 메모리에만 있어 재시작(배포마다) 뒤 아무도 그 세션을 다시 열지 않으면
  비어 있다. 예전에는 driver 가 없으면 세션 이벤트를 서버 안에서조차 내보내지 않아 그 소식이 operator 에게 가지 않았다
  (2026-10-04 실측: 배포 직후 띄운 질문). 이제 이벤트는 언제나 서버 안으로 흐르고(사용자 SSE 는 여전히 driver 에게만),
  driver 를 모르는 소식은 **그 operator 를 등록한 사용자**에게 간다. 그렇게 처음 만들어진 세션 상태도 Host 이름을 쓴다(예전엔
  id 앞부분 "9a5c9625" 가 보고에 실렸다 — 매니저 하트비트 때 이름을 미리 읽어 둔다).
- **결과까지** — 끝난 턴의 보고에 그 턴에서 정해진 것(권한 선택 · 질문의 답, 누가 정했는지)을 싣는다("이 턴에서 정해진
  것: 'Run npm publish' → Allow once (사용자)"). 매니저의 결정 행(`permission_decision` / `elicitation_decision`)을 요청 행과
  맞춰 글로 만든다.
- 같은 답을 두 번 읽지 않는다: 세션 화면은 **자기가 보낸 턴만** 읽고(보고 턴은 알림음만 낸다), 깨어 있는 대화를 맡은
  화면은 탭이 숨어도 "보고 있음" 으로 알린다(그 답은 화면이 읽는다).
- operator 는 보고만 보고 다른 세션의 권한 요청을 승인하거나 질문에 답하지 않는다(지침, 그리고 서버가 막는다 — 아래 "말로 답하기"). 이어서 시킬 **작업 지시**는 operator 세션의 권한 모드에 따라 다르다: 사람에게 묻지 않는 모드면 보고 턴에서 바로 보내고(아래 "자동 전송"), 그 밖의 모드면 **제안**만 하고 보내는 것은 사용자가 승인한 뒤다(아래 "작업 제안"). 매니저 재시작이 끊은 턴의 재개는 어느 모드에서든 바로 한다(아래 "재시작으로 끊긴 작업" — 고정 문구라 다른 세션의 글이 명령이 되지 않는다). 그래서 보고마다 세션 참조(`manager_id` · `cli` · `session_id`)와, 그 operator 의 모드에 맞는 안내 한 줄("바로 보내세요" 또는 "제안하세요")이 실린다.
- **SSE 전달 목록(event-registry)은 필드를 골라 담는다** — `voice_announcement` 에 필드를 더하면 `map()` 에도 더할 것
  (`operator` 가 빠져 화면에 안 갔던 것을 `event-registry-payload-parity-guard` 가 잡았다).
- 회귀: `apps/server/test/voice-operator-reports.test.mjs`(라우팅 · 보고 문장 · 요약 전달 · 보고 있음 · 바쁨/묶음 ·
  다음 후보 · 직접 알림으로 되돌리기 · operator 자신의 턴 · 화면과의 계약).

### 말로 답하기 — 승인·선택지를 듣고 말로 고른다 (2026-10-04)

Codex의 `request_user_input_async`도 질문으로 전달한다. 이 도구는 ACP elicitation 대신 네이티브 rollout의
`AgentMessage(delivery=async, questions)`를 남기므로, Codex 모듈이 새 기록만 읽어 `elicitation_request(async=true)`로 중계한다.
서버는 `async_question` 상태 변경의 보고를 보낸다(작업은 계속 `busy`/`ready`일 수 있다). 질문을 낸 턴이 끝나도 미결 질문은 유지한다.
사용자가 오퍼레이터나 질문 카드로 답하면 원래 세션에 답변 프롬프트를 보내며, 진행 중인 턴이 있으면 그 턴이 끝난 뒤 전달한다.
ACP 질문·승인과 동일하게 사용자 턴·driver·선택값 검증을 거치며, 보고 턴은 답을 대신 정하지 않는다.
매니저 프로세스 종료·세션 종료·질문 타임아웃에서 미결 질문을 닫는다. 새 매니저로 재시작해야 이 중계가 적용된다.

세션이 승인이나 답을 기다리면 먼저 알림음만 낸다. 사용자가 상세를 요청하면 operator 가 선택지를 번호와 함께 읽어 주고, 사용자가 말로 고르면 operator 가 그 세션에
대신 답을 전한다.

```
세션 승인 대기(permission_request) / 질문(elicitation form)
   ▼ 작업 보고: 요청 id · 번호 붙은 선택지 · "답 전하기: answer_session_permission(… request_id, option_id=1)"a" 2)"r")"
operator 보고 턴: 화면용 요약만 작성 → 선택한 알림음
사용자: "헤이 자비스, 무슨 일이야?" → operator가 상세와 선택지를 설명
사용자: "이번만 허용해" → operator에게 명시적인 선택 전달
   ▼ operator 의 턴(사용자가 시작) — MCP answer_session_permission / answer_session_question
AgentSessionsService.decidePermission / answerElicitation → 매니저 op 'permission' / 'elicitation' → 세션이 이어서 돈다
```

- MCP 도구(`mcp/tools/operator-tools.ts`, 티어 `full`): `list_pending_session_requests` · `answer_session_permission` ·
  `answer_session_question`. 미결 요청은 `AgentSessionsService` 가 매니저가 중계한 요청·결정 행으로 메모리에 둔다
  (`PendingSessionInteraction` — 결정 · 턴 종료 · 프로세스 종료에서 지운다).
- **사람이 정했다는 근거** — MCP 는 에이전트만 붙는 표면이라 증명을 못 하므로(티켓 `pending_user_action` 해제가
  MCP 로 막혀 있는 것과 같은 문제), 서버가 확인할 수 있는 사실로만 허락한다(`voice/operator-decision.service.ts`):
  1. 호출자가 등록된 operator 세션의 연결(매니저가 주입한 연결 · 그 세션 id · 그 Host 의 full 키 — MCP 세션에
     `agentSessionId` 로 남는다),
  2. 그 operator 가 **사용자가 시작한 턴**을 돌고 있다 — 로그인한 화면에서 사람이 방금 말을 걸었다. AWB 가 보낸 보고
     턴, 서버가 모르는 턴(재시작 직후)에서는 `not_user_turn` 으로 거절한다. 보고에는 다른 세션이 쓴 글(믿을 수 없는
     입력)이 실려 오므로, 그 글만 보고 operator 가 스스로 승인하는 길을 이 조건이 막는다,
  3. 기다리는 세션의 driver 가 지금 operator 와 대화하는 사람과 같다(`not_this_user`),
  4. 요청이 아직 미결이고(`request_gone`) 고른 선택지·값이 그 요청의 것이다(`option_unknown` · `choice_unknown` ·
     `field_missing`) — 자유 형식으로 승인을 만들어 내지 못한다.
  전할 때마다 operator · 사용자 · operator 턴 · 요청 · 고른 것을 `Voice` 로그에 남긴다.
  이 조건은 operator 세션의 권한 모드와 **무관하다** — 묻지 않는 모드로 도는 operator 가 작업 지시는 보고 턴에서 바로
  보내도(아래 "자동 전송"), 다른 세션의 권한 요청 · 질문에 답하는 것과 제안을 말로 승인받아 보내는 것은 여전히 사용자
  턴에서만이다. 권한 요청은 그 세션의 사용자가 정하라고 올라온 것이라, 대신 정할 근거가 operator 의 모드에서 나오지 않는다.
- **짧은 숫자는 잘못 들린다** — 실측으로 가짜 마이크의 "1번." 을 ragnar ASR 이 "일반." 으로 적었다("이번만" ↔ "2번만"도
  같은 소리). 그래서 지침이 "답이 숫자 하나뿐이거나 선택지 이름과 정확히 맞지 않으면 전하기 전에 한 번 확인하고 '네' 를
  들은 뒤 전한다" 를 가르친다. 선택지 이름("이번만 허용해")으로 답하면 바로 전한다.
- 알림음 직후에는 이름 없이 숫자 답을 받는 창을 열지 않는다. 먼저 이름을 불러 내용을 요청한다. 이미 깨어 있는 대화는
  이름 없이 계속 이어진다. 선택지를 설명하기 전에 숫자만 들으면 먼저 선택지를 설명하고 확인한다.
- 회귀: `apps/server/test/voice-operator-answers.test.mjs`(보고 문장 · 목록 · 보고 턴 거절 · 사용자 턴 전달 · 한 번만 ·
  비operator · 다른 사용자 · 질문 값 검증 · 턴이 끝나면 다시 막힘 · SSE 필드), `apps/client/test/voice-wake.test.mjs`(답 창).

### 작업 제안 — operator 가 다른 세션에 일을 시킨다 (2026-10-07)

operator 는 보고를 보고 다음 일을 떠올리지만, 보고는 다른 세션이 쓴 글(믿을 수 없는 입력)이다. 그 글만으로 다른 세션을
움직이게 두면 한 세션의 문장이 다른 세션에 대한 명령이 된다. 그래서 **사람의 말이 없는 턴**(보고 · 점검 · 다른 operator 가
보낸 작업)에서 operator 는 **제안만** 남기고, 보내는 것은 사람이 정한다(2026-10-07 사용자 결정: "자율 위임 + 사용자 확인").
바로 보내는 길은 둘이다 — 사용자가 직접 시킨 일(아래 "직접 위임"), 그리고 operator 세션이 사람에게 묻지 않는 권한 모드로
돌 때(아래 "자동 전송"). 되돌리기 어려운 일은 그 모드에서도 제안으로 남긴다.

```
세션 A 턴 종료 → 작업 보고(세션 참조 · 제안 도구 안내)
   ▼ operator 보고 턴: propose_session_prompt(A, text, reason) — 아무것도 보내지 않는다
AgentSessionPromptProposal(pending) → SSE agent_session_proposal → 토스트 · 세션 화면의 제안 카드
   ▼ 사용자 승인: 화면 Send(REST) 또는 "응 보내" → 사용자가 시작한 operator 턴에서 send_session_prompt_proposal
queued → 대상이 한가하면 바로, 턴 중이면 그 턴이 끝날 때 promptOnBehalf(A, "[AWB 오퍼레이터 작업] <이름> — 사용자 승인\n<text>")
   ▼ sent — A 의 턴이 끝나면 다시 보고 → 루프
```

- 저장: `AgentSessionPromptProposal`(`agent_session_prompt_proposals`). 사용자 승인을 기다리는 상태라 메모리가 아니라 DB 에
  둔다 — 메모리였다면 배포(서버 재시작)마다 승인 대기 제안이 조용히 사라진다. status: `pending` → `queued` → `sent` | `failed`,
  또는 `dismissed`(사용자) · `withdrawn`(operator) · `superseded`(같은 operator 가 같은 세션에 새 제안 — 마지막 생각만 남긴다).
  `queued` 는 대상의 턴이 끝나기를, 또는 끊긴 호스트가 다시 연결되기를 기다린다(아래 "기다리는 작업").
- MCP(`mcp/tools/operator-tools.ts`, 티어 `full`): `propose_session_prompt` · `send_session_prompt_proposal` ·
  `withdraw_session_prompt_proposal` · `list_session_prompt_proposals`. 서비스는 `voice/operator-proposal.service.ts`.
- REST(사용자, 권한 `agent_sessions.use` — 보내는 것은 그 세션에 프롬프트를 넣는 일이다): `GET /api/voice/proposals`,
  `POST /api/voice/proposals/:id/send`, `POST /api/voice/proposals/:id/dismiss`. 제안은 **승인할 사용자에게만** 보이고 그 사용자만
  정한다(보고 턴이면 그 보고를 받는 사용자, 사용자 턴이면 지금 operator 와 대화하는 사람).
- 조건(서버가 확인한다):
  1. 제안은 등록된 operator 연결만(말로 답하기와 같은 `operatorFor`).
  2. 다른 사람이 모는 세션에는 제안하지 않는다(`not_this_user`), AWB 가 모르는 세션도(`session_unknown`).
  3. 음성 승인은 **사용자가 시작한 operator 턴**에서만(`not_user_turn`). 제안을 operator 가 스스로 승인해 보내지는 못한다 —
     묻지 않는 권한 모드에서도 같다(그 모드의 operator 는 제안 대신 처음부터 `send_session_message` 로 보낸다).
  4. 이미 정해진 제안은 다시 정하지 않는다(`proposal_closed`). 실패한 것만 다시 보낼 수 있다(Retry).
- 대상이 operator 세션이어도 된다(같은 호스트든 다른 호스트든 — ralf 가 ragnar 에게 일을 시키거나 질문하고 답을 받는
  식). 승인되면 출처 줄을 단 프롬프트가 가고, 그 턴은 **작업 턴으로 표시**돼 그 operator 의 "사용자 턴" 으로 세어지지
  않으므로, 승인된 글로 승인 권한(말로 보내기·말로 답하기)을 얻는 길은 생기지 않는다. 끝난 답·실패는 `delegated` 로
  시킨 operator 에게만 돌아가고, 받는 쪽 사용자에게는 굳이 알리지 않는다(화면 전사에는 그대로 보인다). operator 가
  시킨 작업이 또 다른 operator 에게 이어지려면 새 제안 + 사용자 승인이 필요하다. 받은 operator 가 묻지 않는 권한 모드면
  승인 없이 이어 보낼 수 있지만(자동 전송) 그 고리는 사람의 말 없이 3번에서 멈춘다 — operator 끼리 끝없이 일을 주고받는
  고리는 생기지 않는다.
- 다른 호스트의 일반 세션에도 제안할 수 있다 — 보고에 적힌 `manager_id`를 그대로 쓰면 된다. 승인되면 그 호스트에
  프롬프트가 가고(`promptOnBehalf`), 결과는 `delegated`로 제안한 operator 에게 돌아온다(호스트 무관). 승인할 때 대상 호스트가
  꺼져 있으면 바로 실패(`failed`)로 남고, 켜진 뒤 Retry로 다시 보낼 수 있다. 회귀:
  `apps/server/test/voice-operator-proposals.test.mjs` "cross-host proposals".
- 출처 줄 `[AWB 오퍼레이터 작업] <이름> — 사용자 승인` 은 server(`voice/operator-proposal.ts`)·client
  (`sessionTranscript.logic.ts` `OPERATOR_TASK_PREFIX`) 계약이다 — 받는 세션은 누가 시켰고 사람이 승인했다는 것을 알고,
  화면은 그 프롬프트를 "🧭 <이름> 제안 · 사용자 승인" 으로 그린다. 끝말은 셋 중 하나다: `사용자 승인`(제안을 승인) ·
  `사용자 요청`(직접 위임) · `자동 전송`(operator 가 스스로 보냄). 그 밖의 끝말은 operator 작업으로 그리지 않는다.
- 화면: 새 제안은 어느 화면에서든 토스트(누르면 그 세션으로), 세션 화면 위에 제안 카드(글 원문 · Send · Dismiss, 대기 중이면
  Cancel, 실패면 Retry). operator 세션 화면에도 그 operator 가 낸 제안이 대상과 함께 보인다.
- **시킨 작업의 결과는 시킨 operator 에게 돌아간다** — 보낸 턴(`delivered_turn_id`)이 끝나면(실패 · 그 턴의 승인/질문 대기도)
  그 보고에 `delegated` 를 달아 같은 호스트 · 최근 대화 순서보다 먼저 **제안한 operator** 에게 보낸다(닿지 못하면 평소 순서로).
  보고에는 "· 네가 시킨 작업" 표시와 보낸 작업 원문이 실리고, operator 는 결과를 옮기지 말고 1~2문장으로 요약하라는 안내를 받는다.
  같은 세션의 다음 보고가 줄 선 이 결과를 대신하지 않는다(`mergeReport`). 소리 · 마이크 설정과 무관하게 operator 의 문맥에는
  언제나 들어가고, 소리는 평소 규칙대로다(꺼져 있으면 읽지 않는다 · 사용자가 그 세션을 보고 있으면 알림음도 없다).
- 지침의 고정 부분이 제안 방법을 가르친다(위 "지침"). 보고 프롬프트의 안내 한 줄과 도구 설명도 같은 말을 한다.
- 회귀: `apps/server/test/voice-operator-proposals.test.mjs`(보고의 세션 참조 · 보고 턴 제안 · 거절 조건 · 보고 턴 자기 전송 거절 ·
  superseded · 화면 승인 → 턴 끝나면 전송 · 음성 승인 · 거둠/거절), `apps/client/test/session-proposals.test.mjs`(목록 규칙 · 화면별
  필터 · 전사 라벨 · 카드 동작).

#### 기다리는 작업 — 재시작해도 사라지지 않는다 (2026-12-26)

받을 세션이 턴 중이면 승인된 제안과 위임은 `queued` 로 기다린다. 예전에는 기다리는 동안 AWB 서버가 다시 뜨면(배포) 부팅
점검이 어느 호스트도 붙기 전에 보내려다 "This Runtime Host is not connected right now." 로 실패시키고 끝냈다. 운영 로그에는
10월 21일부터 12월 26일까지 11번 있었고 모두 서버가 뜬 직후였다. 맡긴 operator 에게는 알리지 않았다. 매니저가 업데이트로
내려갈 때는 전달 연결이 닫힌 뒤에 보내고 `sent` 로 적었다. 지금은 이렇게 한다(`voice/operator-proposal.service.ts`):

- **호스트가 끊기면 기다린다.** 이미 기다리던 작업은 `queued` 로 두고, 처음 끊긴 시각을 행(`host_missing_since`)에 적는다.
  화면 카드에는 호스트를 기다린다고 나온다(`waiting_for_host`).
- **닿을 수 있을 때만 보낸다.** 등록(하트비트)과 전달 연결(SSE)이 모두 있고, 전달 연결이 5초 이어졌을 때다
  (`AgentSessionsService.hostReachable`). 서버가 다시 뜨면 둘은 따로 붙는데, 요청에는 답이 없어서 등록만 된 매니저에게 보낸
  프롬프트는 사라져도 보낸 것으로 보인다. 다시 뜬 서버는 세션의 상태를 하트비트에서 읽어(`reportedSession`) 도는 턴에
  끼어들지 않는다.
- **취소나 오류로 끝난 턴 뒤에는 5초를 두고 보낸다.** 내려가는 매니저도 도는 턴을 이렇게 끝내는데, 그때 서버는 전달 연결이 닫힌
  것을 아직 모를 수 있다. 5초 뒤에도 연결이 그대로면 다음 작업을 보낸다(`settleCut`).
- **30분까지 기다린다**(`HOST_WAIT_MS`). 배포 · 매니저 업데이트 · 재부팅은 몇 분이면 끝난다. 더 길면 장비가 꺼졌거나 잠든
  것이고, 몇 시간 뒤 상황이 달라졌을 때 갑자기 실행하는 것보다 맡긴 쪽이 알고 다시 정하는 편이 낫다. 배포가 이어져도 처음 끊긴
  때부터 센다. 서버가 꺼져 있던 시간 때문에 바로 실패하지 않게, 뜬 뒤 2분은 한도가 지났어도 기다린다(`BOOT_GRACE_MS`).
- **두 번 보내지 않는다.** 보낼 턴의 id 를 먼저 행에 적고(`delivered_turn_id`), 요청을 내보낸 뒤 `sent` 로 바꾼다. 그 사이에
  서버가 멈췄으면 다시 뜬 서버는 그 행을 다시 보내지 않는다 — 그 턴이 돌고 있으면 `sent` 다. 보이지 않으면 세션을 아직 여는
  중일 수 있어(매니저는 다 연 세션만 알린다) 3분을 기다린 뒤(`OPENING_MS`) 받았는지 알 수 없다는 이유로 `failed` 다. 넘기는 중인
  작업은 거둘 수도 없다(`proposal_closed`). 첫 시도가 DB 오류로 멈추면 오류 대신 지금 상태(`queued` · `sent`)로 답한다 — 행이 남아
  AWB 가 이어서 보내므로, 오류로 답하면 맡긴 쪽이 같은 일을 다시 보낸다.
- **끝내 못 보내면 맡긴 operator 에게 "전달 못 함" 으로 보고한다**(보고 종류 `undelivered`). 한도를 넘겼을 때, 받았는지 알 수
  없을 때, 매니저가 세션을 열지 못했을 때다(`prompt_failed` — 그 턴이 시작되지 않았을 때만). 보고에는 이유와 맡긴 글,
  거두는 도구 호출이 실린다. 화면에 Retry 가 24시간 남아 있으므로, operator 는 다시 맡기기 전에 먼저 거둔다. operator 에게
  닿지 못하면 사용자에게 직접 알린다. 알릴 것이 남았다는 표시(`notice_due`)를 행에 두므로 그 사이에 서버가 다시 떠도 알린다.
- **처음 보낼 때 호스트가 꺼져 있으면 기다리지 않는다.** 보낸 쪽이 그 자리에서 보고 있으므로 바로 오류로 답한다.
- **매니저가 다시 떴으면 끊긴 턴의 재개가 먼저다.** 기다리던 작업은 그 턴이 끝난 뒤에 갈 것이었다. 먼저 보내면 재개가
  `session_busy` 로 거절된다. 재개되지 않으면 10분 뒤에 보낸다(`RESUME_FIRST_MS`).
- **먼저 맡긴 것이 먼저 간다.** 같은 세션에 기다리는 작업이 있으면 새로 보낸 작업은 그 뒤에 선다. 한 번에 하나씩, 앞의 턴이 끝나면
  다음 것이 간다.
- 회귀: `apps/server/test/voice-operator-restart.test.mjs`(같은 DB 위에 서버를 다시 띄워: 호스트가 없으면 그대로 대기 · 등록만 된
  호스트에 보내지 않음 · 도는 턴에 끼어들지 않음 · 한 번만 전달 · 앞 서버가 넘기던 작업 · 30분 한도와 보고 · 매니저 재시작 뒤 순서 ·
  세션을 열지 못한 작업), `voice-operator-reports.test.mjs`(보고 글 · 3분 대기 · 직접 알림), `apps/client/test/session-proposals.test.mjs`(카드).

#### 보낸 작업의 결과 — 재시작해도 맡긴 operator 에게 돌아온다 (2026-12-26)

결과는 그 턴이 끝날 때 작업 보고로 간다. 그런데 매니저는 턴의 끝을 한 번만 알리고(`agent-session-delivery.ts`), 보고의 줄은 서버
메모리에 있다. 그래서 서버가 꺼져 있는 동안 끝난 턴의 결과와, 바쁜 operator 를 기다리던 결과는 배포 때 사라졌다. 지금은 작업을
넘길 때 행에 표시(`result_due`)를 켜고, 결과나 끊김 보고가 operator 에게 넘어간 뒤에 지운다. 표시가 남은 채 그 턴이 더는 돌지
않으면 **"결과 못 받음"**(보고 종류 `result_missed`)으로 알린다.

- 30초 점검 두 번에 걸쳐 정한다(`RESULT_GRACE_MS`) — 막 끝난 턴의 소식이 오는 중일 수 있다. 호스트가 이어져 있고, 매니저가 알려
  온 그 세션이 한가하거나 다른 턴을 돌고 있을 때만이다(`sessionAtRest`). 호스트가 끊겨 있으면 그 턴이 아직 돌 수 있어 기다린다.
  넘긴 지 3분(앞 서버가 넘긴 것은 서버가 뜬 지 3분) 안이고 시작 소식이 없으면 세션을 여는 중으로 본다(`OPENING_MS`).
- AWB 가 답을 대신 찾아 싣지는 않는다. 그 세션이 그 사이에 다른 턴을 돌았을 수 있어서다. 보고에는 맡긴 글과 세션 참조, 먼저
  `get_session_messages` 로 읽어 보라는 안내가 실린다. 읽어 보지 않고 다시 맡기면 끝난 일을 두 번 하게 된다.
- 사용자가 멈춘 턴은 알리지 않는다(멈춘 사람이 안다). 멈춘 지 5초 뒤에도 매니저가 이어져 있으면 표시를 지운다 — 내려가는 매니저가
  끊은 턴도 똑같이 `cancelled` 로 끝난다. 진행이 없어 매니저가 멈춘 턴(`turn_stalled`)도 그렇게 끝나지만 아무도 모르므로 알린다.
  7일이 지난 것은 찾지 않는다.
- 매니저 재시작에 끊긴 작업은 그 호스트의 operator 가 이을 차례이므로 기다린다. 10분 안에 이어지지 않으면 맡긴 operator 에게
  알린다(아래 "재시작으로 끊긴 작업").
- 매니저가 세션을 닫느라 끊은 턴은 어댑터가 무엇이든 `cancelled` 다([세션을 닫을 때](agent-sessions.md#세션을-닫을-때-도는-턴)).
  1.6.399 까지의 매니저는 Hermes 와 OpenCode 의 턴을 `acp_closed` 오류로 알려, 맡긴 operator 가 "오류" 보고를 받고 이어진 턴의
  결과는 받지 못했다. 업데이트를 하는 것도 옛 매니저이므로 서버(`relayEvents`)도 그 오류를 취소로 읽는다.
- 회귀: `voice-operator-restart.test.mjs`(꺼진 동안 끝난 턴 · 줄 서 있던 결과 · 다른 턴으로 넘어간 세션 · 아직 돌거나 여는 중인 턴 ·
  한 번만 · 사용자가 멈춘 턴 · 매니저가 멈춘 턴 · 매니저가 죽은 경우), `voice-operator-reports.test.mjs`(보고 글 · 늦게 온 진짜 결과 ·
  기다리는 승인 요청을 밀어내지 않음).

#### 직접 위임 — 사용자가 시킨 일은 바로 보낸다 (2026-12-10)

사용자가 operator 에게 "그 세션에 테스트 돌리라고 해" 라고 했는데 제안을 만들고 다시 승인받게 하면 같은 말을 두 번 하게
된다. 그래서 **사용자가 시작한 operator 턴**에서는 operator 가 `send_session_message` 로 바로 보낸다(2026-12-10 사용자 결정).
새 세션이 필요하면 `open_session`(model · effort 포함)으로 먼저 열고, 이미 있는 세션의 모델은 `update_session_settings` 로 맞춘다.

- 판정은 말로 답하기 · 음성 승인과 같은 `userTurnInProgress`(지금 도는 턴이 사용자가 연 턴인가)다. 보고 턴 · 호스트 점검 턴 ·
  다른 operator 가 보낸 작업 턴에서는 operator 세션이 묻지 않는 권한 모드일 때만 나가고(아래 "자동 전송"), 아니면
  `operator_requires_proposal` 로 거절한다 — 그때는 제안을 남긴다.
- 전달은 제안과 **같은 길**이다(`OperatorProposalService.sendDirect` → `deliver`). `AgentSessionPromptProposal` 행을
  `queued` · `origin: 'user'` · `decided_via: 'direct'` 로 만들어 곧바로 보낸다: 받는 세션이 한가하면 그 자리에서(`submitted`),
  턴 중이면 그 턴이 끝날 때(`queued`, 위 "기다리는 작업"). 꺼져 있던 세션은 먼저 연다. 곧바로 실패하면 행을 거두고 오류를
  돌려준다.
- 받는 세션의 프롬프트 첫 줄은 `[AWB 오퍼레이터 작업] <이름> — 사용자 요청` 이다(승인된 제안은 `— 사용자 승인`). 화면은
  "🧭 <이름> 위임 · 사용자 요청" 으로 그린다.
- **결과는 맡긴 operator 에게 돌아온다.** 같은 행의 `delivered_turn_id` 로 제안과 똑같이 `delegated` 가 붙어, 그 턴의 완료 ·
  오류 · 승인 대기 · 질문이 "네가 시킨 작업(<이름>, 사용자 요청)" 보고로 간다. 음성 지원 스위치가 꺼져 있어도 간다.
- **승인 권한은 새지 않는다.** 받는 쪽이 operator 세션이면 그 턴을 작업 턴으로 표시한 뒤에 보낸다(`beforeDispatch`) — 받은
  operator 에게 그 턴은 사용자 턴이 아니므로 거기서 다시 보내거나 말로 답하지 못한다. 일반 세션이 받은 작업에서 다른
  세션으로 보내는 것은 평소의 세션 간 메시지 규칙(사람 승인 없음 · 3단계 상한)을 따른다.
- 회귀: `apps/server/test/voice-operator-delegation.test.mjs`(보고 턴 거절 · 사용자 턴 전송 · 바쁜 세션 대기 · 결과와 승인
  대기가 맡긴 operator 에게 · 다른 operator 로 권한이 넘어가지 않음), `apps/client/test/operator-instructions.test.mjs`(전사 라벨).

#### 자동 전송 — 묻지 않는 권한 모드의 operator 는 사용자의 말이 없는 턴에서도 바로 보낸다 (2026-12-12)

operator 가 보고를 보고 "그 세션에 이어서 이걸 시키자" 고 할 때마다 제안 카드의 Send 를 눌러 달라고 하면, 사용자는 일을
맡겨 놓고도 계속 화면 앞에 있어야 한다. 그런데 사람에게 묻지 않는 권한 모드(claude `bypassPermissions`, codex
`agent-full-access`)로 도는 operator 세션은 이미 확인 없이 명령을 실행하고 파일을 고친다 — 그 세션이 다른 세션에 일을
보낼 때만 Send 를 기다리게 하는 것은 막는 것이 없는 확인이다. 그래서 그 모드의 operator 는 **사용자의 말이 없는 턴에서도**
`send_session_message` 로 바로 보낸다(2026-12-12 사용자 결정: "bypass permission 이면 그냥 보내야지").

- **적용되는 턴**: 작업 보고 턴 · 호스트 점검 턴 · 연결 앱(ChatGPT 등)이나 다른 세션 · 다른 operator 가 보낸 메시지로 도는
  턴 · AWB 가 종류를 모르는 턴(서버가 턴 도중에 다시 떴다). 사용자가 시작한 턴은 그대로 직접 위임이다.
- **판단 근거는 operator 세션의 라이브 권한 모드 하나다**(`voice/operator-autonomy.ts` `unattendedSessionMode`,
  `OperatorReportService.unattendedMode`). 매니저가 보고한 어댑터의 mode(`current_mode`)와 category `mode` 설정값을 보고,
  CLI 마다 "묻지 않는" 값은 서버 CLI 카탈로그의 `sessions.unattended_modes` 에 둔다(매니저 실행 옵션 `__permission_mode` 의
  `--dangerously-…` 선택지와 같아야 한다 — `apps/agent-manager/test/cli-catalog-contract.test.mjs` 가 강제한다). 저장된 실행
  설정(`config_defaults.__permission_mode`)은 보지 않는다 — "띄울 때 걸 값" 이라, 사용자가 세션 화면에서 모드를 바꾸면
  프로세스의 실제 모드와 달라진다. **모르면 제안으로 돌아간다**: 라이브 상태가 없거나, 모드를 보고받지 못했거나, 두 값이
  서로 다르거나, 그런 모드가 없는 CLI(opencode · hermes)면 `operator_requires_proposal`.
- **서버가 모드를 모르면 매니저에게 묻는다.** 서버는 라이브 모드를 메모리에만 두고, 매니저는 프로세스를 띄우거나 모드가
  바뀔 때만 모드를 밀어 보낸다 — 세션 목록과 하트비트에는 상태만 실린다. 그래서 서버가 다시 뜬 뒤(배포마다 그렇다)에는
  누가 operator 세션 화면을 열기 전까지 모드를 모른다. 그대로 두면 묻지 않는 모드의 operator 가 배포 때마다 제안으로
  돌아간다. 모를 때(`sessionAutonomy` 가 `unknown`) `AgentSessionsService.learnLiveMode` 가 매니저의 `info` RPC 로 살아 있는
  프로세스의 상태를 물어 채운다. 같은 출처(매니저가 보고한 라이브 값)를 당겨 오는 것뿐이다. 이미 밀려온 값은 덮지 않고,
  같은 세션은 60초에 한 번만 묻고, 연결이 없는 호스트에는 묻지 않는다. 묻는 때는 둘이다: 보고를 보낼 때(기다리지 않고
  묻기만 한다)와 operator 가 사용자의 말이 없는 턴에서 `send_session_message` 를 부를 때(물은 때부터 3초까지 답을
  기다린다). 답이 없거나 프로세스가 없다는 답이면 모르는 채로 남고, 그 전송은 `operator_requires_proposal` 이다.
- **기록**: 직접 위임과 같은 행(`AgentSessionPromptProposal`)이고 `decided_via: 'auto'` · `decided_by: null`(사람이 정하지
  않았다) · `origin`(`report` · `host_check` · `task` · `unknown`) · `chain_depth` 가 남는다. operator 의
  `list_session_prompt_proposals` 는 자동 전송을 24시간 동안 보여 준다(그 밖의 결정은 2시간) — 사용자가 나중에 "스스로 뭘
  보냈어?" 를 물을 수 있게. 도구 응답에도 `via: 'auto'` 와 `chain_depth` 가 실린다.
- **받는 세션**: 프롬프트 첫 줄이 `[AWB 오퍼레이터 작업] <이름> — 자동 전송` 이다. 화면은 "🧭 <이름> 자동 전송 · 사용자 승인
  없음" 으로 그린다 — 받는 세션도 사용자도 그 글을 사람이 시키거나 보지 않았다는 것을 안다. 배달은 제안과 같은 길이라
  대상이 턴 중이면 그 턴이 끝날 때 가고(`queued`, 화면에 대기 카드와 Cancel), 결과는 "네가 시킨 작업(<이름>, 자동 전송)"
  보고로 보낸 operator 에게 돌아온다.
- **3번까지만 이어진다.** 사람의 말 없이 이어진 전송의 깊이를 센다(`CHAIN_DEPTH_CAP = 3`, 세션 간 메시지와 같은 상한 ·
  같은 `messageChainDepth`). 자동 전송은 보낸 operator 턴의 깊이 + 1 을 행(`chain_depth`)에 남겨 받는 턴에 싣고, 그 턴의
  보고는 그 깊이를 실어(`SessionReport.chain_depth`) operator 의 보고 턴이 물려받는다. 그래서 "보고 → 자동 전송 → 보고 →
  자동 전송 …" 은 세 번째 전송 뒤의 보고 턴에서 `message_chain_limit` 로 멈춘다 — 그때도 제안은 남길 수 있다. 사용자가
  operator 나 그 세션에 말을 걸면 깊이는 0 으로 돌아간다. 사용자가 승인한 제안과 직접 위임은 사람이 정한 것이라 0 에서
  시작한다. 깊이는 메모리의 세션 상태에 있으므로 서버가 다시 뜨면 0 으로 돌아가되, 줄 서 있는 전송은 행의 값으로 간다.
- **그대로인 것**: 자기 자신에게 보내기 금지(`self_message`) · 다른 사람이 모는 세션 금지(`session_driver_mismatch` ·
  `not_this_user`) · 대상 호스트 연결 확인. **답 전하기는 바뀌지 않았다** — `answer_session_permission` ·
  `answer_session_question` · `send_session_prompt_proposal` 은 묻지 않는 모드에서도 사용자가 시작한 턴에서만이다(위
  "말로 답하기").
- **되돌리기 어려운 일은 서버가 가르지 않는다 — 지침이 가른다.** 프롬프트 글에서 "지우기 · 머지 · 배포 · 재시작 · 권한이나 키
  변경" 을 서버가 알아볼 방법은 없다. 지침의 고정 부분("다른 세션에 일 시키기")과 보고 안내, 도구 설명이 같은 말을 한다:
  그런 일은 권한 모드와 상관없이 사용자의 말이 없는 턴에서 바로 보내지 말고 `propose_session_prompt` 로 제안한다(운영
  지침의 예외 — 완료 기본값이 deploy 인 프로젝트의 배포 — 는 따른다).
- **지침과 안내가 같이 바뀌었다.** 지침이 "보고 턴에서는 제안만" 이라고 하는 동안에는 operator 가 서버가 허락해도 계속
  제안을 썼다. 지침은 판이 바뀌므로 떠 있는 operator 도 다음 새 턴 앞에 새 전문을 받는다(위 "지침"의 3). 보고 프롬프트의
  안내 한 줄은 보낼 때 그 operator 의 모드를 보고 고른다(`composeReportPrompt(…, { autoSend })`): 묻지 않는 모드면
  "send_session_message 로 바로 보내세요", 묻는 모드면 "propose_session_prompt 로 제안하세요", 모르면 "먼저
  send_session_message 로 보내 보고, operator_requires_proposal 로 거절되면 제안하세요"(보낼 때 AWB 가 매니저에게 물어 가른다).
- 회귀: `apps/server/test/voice-operator-auto-send.test.mjs`(모드 규칙 · 권한을 묻는 모드의 거절 · 보고 턴 전송과 기록 ·
  답 전하기는 여전히 거절 · 결과 보고 · 3번 상한과 그 뒤의 제안 · 사용자 턴이 고리를 푼다 · 바쁜 세션 대기 · 다른 operator 가
  보낸 작업 턴 · 모드를 모를 때의 안내와 매니저에게 묻기), `apps/server/test/operator-instructions.test.mjs`(지침의 두 항목이
  섞이지 않는다),
  `apps/client/test/operator-instructions.test.mjs`(전사 라벨).

### 호스트 세션 정기 점검

operator 하나를 **세션 점검 전담**으로 지정하면 그 operator가 계정의 모든 Runtime Host 세션을 점검한다(2026-12-08 사용자 요청: 일반 operator 세션에 호스트마다 점검 턴이 쌓여 대화를 보기 어려웠다). 지정은 operator 설정 창(세션 화면의 ☆ Operator, 또는 Voice → Operators → Edit)의 체크박스로 한다. 계정마다 한 명이며, 다른 operator를 지정하면 이전 전담은 해제된다(`putOperatorEntry`). 전담이 없으면 점검을 보내지 않는다. 다른 operator에게는 점검 메시지가 가지 않는다. 작업 보고·중단 보고는 전담을 빼고 고르며(`reportRecipients`), 전담밖에 없을 때만 전담이 받는다. 전담이 제안해 승인된 작업의 결과는 전담에게 돌아간다.

점검 턴의 `continue_unfinished_session`은 최근 메시지 ID가 일치하는 같은 계정 호스트의 AWB 세션에 고정된 재개 지시를 보낸다. 호출한 세션이 현재 그 계정의 전담 operator이고 점검 턴 안에 있어야 한다. 사용자의 원 요청마다 한 번만 재개하며, 운영자 세션·진행 중인 턴·승인 및 입력 대기·취소된 턴은 제외한다. 요청 지문만 실행 설정에 보관하고 대화 원본은 호스트에 둔다.

사용자가 세션 화면에서 턴을 취소하거나 세션을 중지하면 AWB가 해당 세션의 자동 재개를 일시 중지한다. 이 설정은 서버를 재시작해도 유지되며, 사용자가 그 세션에 새 메시지를 보내면 해제된다.

점검은 계정에 내장 skill `awb-session-status-check`의 버전이 공용으로 배정돼 있고, 전담 operator를 계정 소유자가 등록했을 때만 돈다. 서버는 매 UTC 정시와 매니저 프로세스가 새로 시작할 때 점검을 예약한다. 30초마다 연결을 확인하고, 전담 operator 호스트의 하트비트와 SSE가 모두 연결되고 전담 세션이 입력을 받을 수 있을 때 보낸다. 전담이 다른 일(사용자 대화·이전 점검)을 하고 있으면 끝날 때까지 기다린다. 정시 점검은 그때 연결된 호스트를 모두 한 메시지에 나열하고, 그 사이에 새로 시작한 매니저는 그 호스트만 나열한다.

서버는 계정 소유자별로 한 행(`operator.session-check.<account>.<owner>`)에 마지막 정시 시간대와 호스트별 마지막 매니저 프로세스 ID·시작 시각을 저장한다. 디스패치 전에 이 행을 먼저 커밋하므로 SSE 재연결이나 서버 재시작으로 같은 점검을 다시 보내지 않는다. 오프라인 동안 놓친 시간대는 누적하지 않는다. 더 오래된 프로세스의 하트비트는 새 프로세스의 기록을 되돌리지 못한다. 호스트마다 점검하던 때의 기록(`operator.host-check.*`)은 서버 시작 때 지운다.

각 점검 턴은 AWB MCP의 `get_skill`에서 현재 공용 배정과 버전 ID·digest를 확인한 뒤 나열된 호스트마다 전체 세션 목록을 살핀다. 점검 메시지는 가벼운 저비용 모델 사용을 권장한다. 검토 대상이 여러 개면 경량 서브에이전트가 나눠 살피고, 전담 operator가 결과를 확인해 직접 재개한다. 지난 점검 결과가 여전히 유효하면 같은 기록을 다시 읽는 비용을 줄일 수 있다. 새로 발견했거나 변경·미확인된 세션, 경과 시간에 따라 판단이 달라질 세션을 다시 평가한다. 사용자 대신 승인하는 도구는 이 턴에서 동작하지 않는다. 작업 지시
(`send_session_message`)는 전담 operator 세션이 묻지 않는 권한 모드일 때만 이 턴에서 나간다(위 "자동 전송").

- 회귀: `apps/server/test/voice-operator-host-check.test.mjs`(전담만 받음 · 모든 호스트 나열 · 재시작 호스트만 · 중복 방지), `apps/server/test/operator-session-continuation.test.mjs`(다른 호스트 재개 · 다른 계정 거절 · 전담이 아니면 거절), `apps/server/test/voice-operators.test.mjs`(계정마다 한 명), `apps/server/test/voice-operator-reports.test.mjs`(보고는 전담을 뺀다).

### 프로젝트 정기 점검 (2026-12-13)

operator 하나를 **프로젝트 점검 전담**으로 지정하면, 정한 주기(기본 매일)마다 AWB 가 계정의 모든 Runtime Host 에서 프로젝트 저장소에 끝나지 않은 채 남은 git 상태(커밋·푸시 안 된 변경, stash, 남은 worktree 등)를 모아 그 operator 에게 보고한다(2026-12-13 사용자 요청: 맡긴 세션이 커밋만 하고 푸시하지 않았거나 여러 호스트의 clone 이 뒤처진 것을 뒤늦게 알았다). 검사 대상 · 읽기 전용 계약 · 결과 모양은 [Project check](project-check.md)에 있다.

- 설정은 operator 설정 창의 세션 점검 전담 바로 아래에 있다. 켜면 주기를 고른다. 계정마다 한 명이고, 세션 점검 전담과 같은 operator 여도 된다(`operator-config.ts` `putOperatorEntry`).
- 보고는 작업 보고와 같은 길로 간다: `[AWB 작업 보고]` 프롬프트의 한 항목("프로젝트 점검: 정리 안 된 저장소 N곳 …")이고, operator 가 요약하면 사용자에게 알림음이 간다. 받을 operator 는 프로젝트 점검 전담이 먼저다(`SessionReport.operator_id`). 닿지 못하면 다른 operator, 그것도 안 되면 한 줄 요약이 `project_check` 알림으로 직접 나간다.
- **지금 세션이 작업 중인 저장소는 보고에서 뺀다.** 남은 것이 없으면 보고하지 않는다. pull 만 하면 되는 clone 은 개수만 덧붙인다.
- operator 는 알리기만 한다. 정리는 사용자가 시키면 그 저장소의 세션에 맡기고, 보고 턴에서 정리 작업을 스스로 보내거나 제안하지 않는다 — 권한을 묻지 않는 모드의 자동 전송(위 "자동 전송")도 프로젝트 점검에는 쓰지 않는다(지침 "작업 보고"의 프로젝트 점검 항목). 지금 상태는 `check_host_projects` 로 다시 본다.
- 회귀: `apps/server/test/project-check-rules.test.mjs`(주기 · 제외 규칙 · 보고 글 · 전담은 계정마다 하나), `apps/server/test/project-check.test.mjs`(전담에게 보고 · 침묵 · 재시도 · 직접 알림).

### 자동 실행 보고

[자동 개선과 자동 QA](auto-runs.md)는 사람이 없는 시간에도 돈다. 실행이 보낸 턴은 끝나도 소리 · 음성 · 토스트 · 작업 보고를 내지 않고, 정기 세션 점검에서도 빠진다. 대신 두 가지가 작업 보고와 같은 길로 간다.

- **바로**: 사용자가 정해야 하는 것, 되풀이된 실패나 막힘, 로그인 문제, 이어진 시작 실패.
- **하루 한 번**: 지난 보고 뒤에 끝난 실행과, 사람이 손대기 전에는 시작할 수 없는 프로젝트(`operator-report.ts` 의 `isDigestReport`). 실을 것이 없으면 보내지 않는다.

보고의 종류는 `auto_runs` 하나다. 받을 operator 는 프로젝트 점검 전담이 먼저이고, 없으면 작업 보고와 같은 순서로 고른다. 아무에게도 닿지 못하면 한 줄 요약이 `auto_runs` 알림으로 직접 나간다. 알림을 누르면 받기로 했던 전담의 세션이, 전담이 없으면 그 실행의 세션이 열린다.

- operator 는 알리기만 한다. 보고 턴에서 자동 실행을 켜거나 다시 돌리거나 고치는 작업을 보내지 않는다.
- **켜는 쪽은 사용자가 시작한 턴에서만 된다**: 옵션 켜기, 에이전트 지정과 변경, 간격, 멈춤 풀기, 지금 실행. 보고 턴에는 다른 세션이 쓴 글이 실려 오므로 서버가 거절한다(`OperatorDecisionService.requireUserTurnIfOperator`). 끄기와 멈추기는 어느 턴에서나 된다.
- 매니저 재시작으로 끊긴 자동 실행은 operator 에게 `중단됨` 으로 오지 않는다. AWB 가 스스로 잇는다.
- 회귀: `apps/server/test/auto-run-reports.test.mjs`(바로 알림 · 하루 보고 · 재시작 · 직접 알림), `apps/server/test/auto-runs-mcp.test.mjs`(보고 턴의 거절).

### 재시작으로 끊긴 작업 — operator 가 이어서 진행시킨다 (2026-10-22)

agent-manager 업데이트(·`restart_manager`)는 돌고 있는 작업을 기다리지 않는다. 매니저가 재시작 직전에 끊길 작업을
저장했다가 새 프로세스가 연결되면 AWB 에 넘긴다(`docs/agent-manager.md` → "재시작으로 끊긴 작업"). 티켓은 AWB 가 바로
다시 보내고, 끊긴 **Agent Session** 은 그 호스트의 operator(없으면 가장 최근에 대화한 operator — 작업 보고와 같은
`routeOperators()`)에게 `중단됨` 으로 보고한다(2026-10-22 사용자 요청: "해당 장비의 operator, 없으면 대표 operator 에게
진행 중이던 세션을 계속 진행시키도록").

```
매니저 재시작 직전: 턴 중 세션·티켓 저장 → 재시작 → 연결되면 POST /api/agent-manager/restart-resume
   ▼ 서버: 이 호스트의 티켓 resumeTicket(manager_restart) · 세션은 AGENT_MANAGER_RESTART_RESUME_EVENT
InterruptedSessionsService: 끊김 기록(메모리, 6시간) + operator 에게 "1. 중단됨 — rolf / Codex · '빌드' … 끊길 때: 턴 실행 중, 12분"
   ▼ operator 보고 턴: resume_interrupted_session(manager_id, cli, session_id)
promptOnBehalf(그 세션의 계정·사용자, "[AWB 재개] Agent Manager 가 재시작(업데이트)되면서 … 이어서 진행하세요 …")
```

- **작업 제안의 유일한 예외다 — 사용자 승인 없이 보낸다.** 제안이 승인을 요구하는 이유는 보고(다른 세션이 쓴 글)가
  다른 세션에 대한 명령이 되지 않게 하려는 것이다. 재개는 그 위험이 없다: 보내는 글은 AWB 가 정한 고정 문구
  (`composeResumePrompt`)이고 operator 가 고르는 것은 "재개할지" 뿐이며, 잇는 일은 사용자가 이미 시작한 일이다.
- 그래서 문을 좁게 둔다(`voice/interrupted-sessions.service.ts`): 등록된 operator 연결만(`not_an_operator`), AWB 가
  끊김을 기록한 세션만(`not_interrupted` — 다른 일은 `propose_session_prompt`), 기록 뒤 6시간 안, 끊김마다 한 번
  (`already_resumed`), 자기 세션은 아니다(`own_session` — 이미 다시 돌고 있으니 그 턴에서 잇는다). 보고 턴에서도 부를 수 있다.
- 보고는 음성 지원 스위치와 무관하게 간다 — 결과 알림이 아니라 operator 가 할 일이다. operator 가 없으면 보고하지 않는다(세션
  전사에 "Agent process stopped (self_update_restart)" 가 남는다). operator 에게 닿지 못하면 평소처럼 직접 알림으로 되돌리고,
  템플릿에 "끊김" 이 없어 "턴 실패" 문장을 쓴다.
- 끊김 기록은 메모리에만 있다 — 그 사이 서버가 다시 뜨면(배포) 아직 잇지 않은 세션은 사용자가 직접 이어야 한다. operator 가
  맡긴 작업이었으면 맡긴 operator 에게 "결과 못 받음" 으로 알린다(위 "보낸 작업의 결과").
- **끊긴 턴이 operator 가 맡긴 작업이었으면 이어진 턴도 같은 작업이다**(2026-12-26). 잇는 것은 위 규칙대로 그 호스트의 operator
  이고, 결과는 맡긴 operator 에게 `delegated` 로 돌아간다. 받은 세션이 operator 여도 그 턴은 작업 턴으로 표시돼 승인 권한이 생기지
  않는다. 맡긴 operator 가 그 호스트에 있으면 끊김 보고를 그 operator 가 받고 "네가 시킨 작업" 이 붙는다.
- 끊긴 세션에 줄 서 있던 작업은 재개를 기다린다(최대 10분, 위 "기다리는 작업").
- 재개 프롬프트 첫머리 `[AWB 재개]` 는 server(`voice/interrupted-sessions.ts` `SESSION_RESUME_PREFIX`)·client
  (`sessionTranscript.logic.ts`) 계약이다 — 화면은 사용자 말풍선이 아니라 "🔄 재시작으로 끊긴 턴 이어서 · AWB" 로 그린다.
- 회귀: `apps/server/test/manager-restart-resume.test.mjs`(티켓 재전송 범위 · 보고 문장 · 재개 문구·계정·사용자 · 거절 조건 ·
  한 번만 · resume-triggers), `voice-operator-restart.test.mjs`(맡긴 작업이 끊겼을 때),
  `apps/agent-manager/test/restart-resume.test.mjs`(저장·합치기·만료·전달 결과별 처리 · 끊긴 작업의 범위),
  `apps/client/test/agent-session-transcript.test.mjs`·`session-interactive-ui.test.mjs`(전사 표시).

### 출처 이벤트 (기본값)

| 이벤트 | 조건 | 대상 | 예 |
|---|---|---|---|
| 세션 턴 종료·오류·승인/질문 대기 | 언제나 operator 에게 보고. 소리는 사용자가 그 세션을 보고 있지 않을 때만 | driver | **operator 의 요약**(위 "작업 보고"). operator 가 없으면: "롤프 클로드 세션 '배포 스크립트' 작업이 끝났어요."(턴 30초 이상) · "… 세션에서 확인이 필요해요." · "… 세션이 오류로 멈췄어요." |
| operator 세션 턴 종료 | 그 operator 화면을 보고 있지 않음 | driver | operator 의 답(`operator_reply`) |
| `orchestration_update` status `completed` / `failed` / `cancelled` | — | 미션 `created_by` | "미션 '…'이 끝났어요. 12개 중 12개 성공." |
| 미션 사용자 확인 대기 | — | 기존 confirm-notify 수신자 | "미션 '…'에서 확인이 필요해요." |
| `notify_user` | — | 지정 사용자 | 본문 |
| 연락처의 하루 한 번 알림(`contact_day`) | 오늘 생일이나 연락하기로 한 사람이 있음([연락처](contacts.md#챙길-사람과-하루-한-번-알림)) | 연락처의 소유자 | "오늘은 김도현의 생일이고, 이수아에게 연락하기로 한 날이에요." |
| 티켓 완료 · QA/Security/Action 런 완료 | 티켓은 기본 끔, 런은 완료 이벤트부터 신설 | 관여자 | — |

### 전달

| 단말 상태 | 동작 |
|---|---|
| 웹·Android 앱 전경 | 수신자 전용 SSE `voice_announcement`를 받는다. 한 웹 탭 또는 WebView에서 처리한다. |
| Android 앱 백그라운드·잠금 | 실행 중인 포그라운드 서비스 `VoiceService`가 SSE로 수신한다. 작업 알림은 짧은 효과음, `operator_reply`는 인증된 클립을 재생한다. |
| 브라우저와 서비스 모두 종료 | 현재 음성 푸시는 지원하지 않는다. Android 앱에 FCM 수신 서비스가 없다. |

- `GET /api/voice/announcements/:id/audio`는 세션과 `voice.use` 권한을 확인한다. 다른 수신자·만료·없는 ID에는 404를 반환한다.
  Android는 401에서 단말 자격으로 세션을 갱신한 뒤 한 번 재요청한다.
- 서버는 메모리에 최대 500건을 2시간 보관한다. 첫 요청에서 합성하고 동시 요청은 같은 작업을 기다린다.
  한 단말의 연결 종료로 다른 단말의 합성을 취소하지 않는다. 실패한 작업은 캐시에서 제거하고 다음 명시적 요청에서 다시 합성한다.
- 웹은 탭 간 재생을 조율한다. Android 서비스는 서버에 연결된 동안 최근 500개 ID를 기억해 전경에서 처리한 이벤트나 재수신한 이벤트의 중복을 억제한다.
- 웹 회귀는 `PLAYWRIGHT_TEST_MATCH=voice-assistant.e2e.mjs npm run test:e2e -w client`와
  `VOICE_TEST_WAV=/절대경로/발화와무음.wav PLAYWRIGHT_TEST_MATCH=voice-notification.e2e.mjs npm run test:e2e -w client`로 실행한다.
  알림 테스트는 마이크 입력용 WAV를 지정하지 않으면 건너뛴다. Chromium에서 재생과 음성 감지는 실제로 동작하며 외부 공급자는 모의 응답을 사용한다.
- Android 회귀는 폐기 가능한 Android 36 에뮬레이터에 디버그 APK를 설치하고 저장소 루트에서
  `AWB_ANDROID_TEST_SERIAL=emulator-5576 node --import tsx apps/android/app/src/androidTest/voice.e2e.mjs`로 실행한다.
  `ANDROID_HOME`과 대상 에뮬레이터의 일련번호를 지정한다. **대상 앱의 데이터가 초기화된다.** 가상 Wi-Fi(`AndroidWifi`)와 이동통신을
  지원하는 이미지를 쓴다. 호스트의 모의 SSE와 시험 MP3로 전경 위임, 백그라운드·잠금 재생, 인증 갱신, Wi-Fi에서 이동통신으로
  전환한 뒤 재연결, 중복과 장애를 확인한다. 통신사 망에서의 전환과 스피커 출력은 실기기로 확인한다.

## 앱 (Android)

- `apps/android` — 네이티브 앱(Java). WebView 가 배포된 AWB 화면을 그대로 띄우고(UI 변경은 서버 배포로 따라온다),
  상시 음성 · 끊기지 않는 로그인 · 구글 로그인 왕복만 네이티브로 한다. 상세: `docs/android-app.md`.
- 화면이 꺼져 있거나 다른 앱이 앞에 있어도 `VoiceService`(포그라운드 서비스)가 이름을 듣고, operator 와 대화하고, 답과
  operator 의 답 알림을 읽는다 — 웹 화면과 같은 엔드포인트 · 같은 규칙이다. 화면이 보이면 웹 화면이 맡는다.
- 남은 것: FCM(서비스가 죽어 있을 때의 알림), iOS.

## 단계

| 단계 | 산출물 | 끝났다고 보는 기준 |
|---|---|---|
| P1 음성 게이트웨이 + 웹 대화 | `modules/voice`(공급자 · 설정 · 전사 · 합성 · `toSpeakable`), Agent Session 컴포저 마이크 + 응답 낭독, Voice lab | 세션 화면에서 말로 묻고 답을 듣는다. Voice lab 으로 엔진을 확정한다 |
| P2 음성 알림 (웹 · Telegram) | announcer, `voice_announcement`, 클립 캐시, 사용자 설정, 아래 공백 메우기 | 다른 화면에 있을 때 세션 종료 · 미션 종료를 말로 듣는다 |
| P3 operator | 이름 붙은 operator 여러 개(☆ Operator) · 사이드바 진입점 · 지침 · 사이트 전체 권한 · 음성 지원/잠들기. 남은 것: `notify_user`(턴 도중 먼저 말 걸기) | 웹·앱 어디서든 operator 를 불러 사이트 작업을 시킨다 |
| P4 Android 앱 | `apps/android`, 단말 자격(`UserDevice`), 상시 음성 서비스. 남은 것: FCM | 폰이 잠겨 있어도 작업 종료를 말로 듣고, 앱에서 operator 와 대화한다 |
| P5 (선택) | iOS, 실시간 음성 프런트(GPT-Live client delegation) | — |

## P1 구현 — 음성 게이트웨이 + 세션 음성 대화

| 층 | 무엇 | 위치 |
|---|---|---|
| 설정 | SystemSettings `voice.*` — 활성 공급자(`voice.stt.provider` / `voice.tts.provider`), 모델·목소리·언어·용어집, 공급자별 키(암호화). 정의는 voice 모듈이 갖고 Admin Settings 가 펼친다. 저장하면 설정 캐시를 즉시 버린다 | `modules/voice/voice-config.ts` |
| 공급자 | STT: soniox(실시간 WebSocket 에 발화 하나를 흘린다) · elevenlabs(Scribe) · openai(호환 서버 포함) · local. TTS: elevenlabs · typecast · azure · google · openai · openai-realtime · local | `modules/voice/providers/*` |
| 낭독 정리 | `toSpeakable()`(코드·표·URL·식별자 제거, 경로는 마지막 조각) + `splitSpeakable()`(문장 경계 조각, 첫 조각은 짧게) | `modules/voice/speakable.ts` |
| REST (`voice.use`, 기본 admin) | `GET /api/voice/config` · `POST /api/voice/transcribe`(raw 오디오 본문) · `POST /api/voice/speakable` · `POST /api/voice/speech` | `modules/voice/voice.controller.ts` |
| REST (admin) | Voice lab — `POST /api/voice/lab/transcribe?provider=` · `POST /api/voice/lab/speech`. 엔진 카드 — `GET /api/voice/engines` · `GET /api/voice/engines/:provider/voices?refresh=1&model=` · `POST /api/voice/engines/:provider/preview`. 실시간 대화 연결 확인 — `POST /api/voice/engines/live/:provider/check`. 전화 에이전트 목소리와 KAT 발신 번호 — `GET /api/voice/engines/phone/agents` | 같은 파일 |
| 화면 — 세션 | 컴포저 🎙 = **대화 모드**(아래), 헤더 ☰ 메뉴의 "Read replies aloud"(턴이 끝나면 최종 답 낭독). **말로 물은 답은 Read aloud 가 꺼져 있어도 읽는다**(voice in → voice out). 보고 있는(visible) 화면에서만 읽고, 세션 화면을 떠나면 멈춘다 | `components/sessions/*`, `voice/*` |
| 화면 — Admin → Voice | 엔진 설정 + STT 비교(같은 발화를 모든 공급자에, 정답을 적으면 CER) + TTS 블라인드 테스트(문장마다 다시 섞은 A/B/C, 평점 뒤 공개, "Use this voice") | `components/admin/VoicePage.tsx` |

- 한 턴의 "읽을 답" 은 마지막 도구·권한·질문·plan 뒤의 텍스트 덩어리다(`voice/turnAnswer.logic.ts`). 답 뒤에
  정리용 도구로 끝난 턴은 비어 있지 않은 마지막 덩어리를 읽고, 사용자가 멈춘(cancelled) 턴은 읽지 않는다.
- 공급자가 꺼져 있거나 이름이 틀렸거나 키가 없으면 409 + 사유다. 다른 공급자로 넘어가지 않는다. 공급자의
  401/403 도 409(운영자가 고칠 설정), 그 밖의 실패는 502, 시간 초과는 504.
- Soniox 는 발화 하나를 실시간 WebSocket 에 `audio_format: "auto"` 로 흘린다. auto 형식 목록에 webm(Chrome ·
  Android WebView 녹음)은 있지만 **mp4 컨테이너(iOS Safari 녹음)는 없다** — iOS 단계에서 확인하고, 안 되면 그때 변환이나
  비동기 API 를 붙인다. ElevenLabs Scribe · OpenAI 는 mp4/m4a 를 받는다.
- 회귀: `apps/server/test/voice-{speakable,gateway,http}.test.mjs`, `apps/client/test/voice-{turn-answer,lab}.test.mjs`.

## 대화 모드 (2026-10-04)

처음의 "🎙 탭 → 말 → 다시 탭" 은 버튼으로 녹음을 끊어야 전사가 돌았다. 지금은 🎙 를 **한 번 켜 두면** 브라우저가
말의 시작과 끝을 스스로 알아채고, 말을 멈출 때마다(약 1.1초 정적) 그 발화를 글자로 바꿔 곧바로 보낸다.

- 판정: **Silero VAD v6**(`@ricky0123/vad-web`, onnxruntime-web)를 브라우저 안에서 돌린다 — 오디오를 서버로 계속
  흘리지 않고, 끝난 발화 구간(16 kHz WAV)만 `/api/voice/transcribe` 로 보낸다. 모델·런타임(약 16MB)은 AWB 가 직접
  내려준다: 빌드 때 `apps/client/scripts/copy-vad-assets.mjs` 가 `public/vad/` 로 복사(gitignore), dev 서버는
  `vite.config.ts` 의 `serveVadAssetsRaw` 가 원본 그대로 준다(Vite 는 public 의 .mjs 를 모듈로 import 하면 500 을 낸다).
- **CSP**: 운영 서버의 CSP(`apps/server/src/common/security-headers.ts`)가 `script-src` 에 `'wasm-unsafe-eval'` 을 가져야
  VAD(onnxruntime-web, WASM)가 뜬다 — 없으면 `WebAssembly.instantiate()` 가 막혀 "no available backend found" 로 대화 모드·이름
  부르기·불러 보기가 전부 죽는다(2026-10-04, 배포 뒤 사용자가 발견). `'unsafe-eval'` 이 아니라 WASM 컴파일만 여는 키워드다.
  **브라우저 검증은 CSP 가 붙는 서버 빌드로 한다** — Vite 개발 서버에는 CSP 가 없어 거기서는 멀쩡하다(이 사고가 그렇게 지나갔다).
- 실시간 자막: 말하는 동안 1.5초마다 지금까지의 구간을 받아써 보여 준다 — 엔진을 그만큼 더 부르므로 **무료인
  셀프호스팅(`local`) 엔진일 때만** 켠다.
- 답을 읽는 동안에는 듣기를 멈춘다(마이크 트랙을 닫는다) — 스피커 소리를 다시 듣고 자기 답을 프롬프트로 보내지 않게.
  읽기가 끝나면 저절로 다시 듣는다. 탭이 숨으면 멈췄다가 돌아오면 다시 듣고, 화면을 떠나면 마이크를 닫는다.
- 검증: 헤드리스 Chromium 의 가짜 마이크(`--use-file-for-fake-audio-capture`)에 정적 1.5초 + 한국어 5.1초 + 정적을 넣고
  ragnar 엔진으로 받아쓴 결과 — 켠 지 0.8초에 듣기 시작, 자막 4번 갱신, 말이 끝나고 약 2.3초(정적 대기 1.1초 포함) 만에
  프롬프트가 자동 전송됐다.
- 남은 것: 말을 끊고 들어오기(barge-in — 읽는 동안에도 듣기)는 에코 제거가 확실한 환경에서만 의미가 있어 아직 없다.
  읽기를 멈추려면 헤더의 "■ Stop reading".

## P2 구현 — 음성 알림 (웹)

| 층 | 무엇 | 위치 |
|---|---|---|
| 감지 | `VoiceAnnouncerService` 가 activity 이벤트를 듣는다 — `agent_session_update`(turn_finished · turn_failed · 권한/질문 대기), `agent_session_event`(답의 첫머리를 모은다), `orchestration_update` 의 `last_event.type`(mission_completed · mission_failed · mission_cancelled · confirm_notified) | `modules/voice/voice-announcer.service.ts` |
| 문장 | 템플릿(ko/en — `voice.stt.languages` 첫 언어). 답·요약이 있으면 `toSpeakable` 로 160자까지 덧붙인다. 조사는 고정 명사 뒤에만 단다(제목 받침과 무관하게 맞게) | `modules/voice/announcement-text.ts` |
| 대상 | 세션 → driver. 미션 → 사람이 만들었으면 그 사람, 에이전트가 만들었으면 소유 계정 owner(소리는 member 전원까지 넓히지 않는다) | 같은 서비스 |
| 발행 | SSE `voice_announcement`(user-only, 받는 사용자만 — agent-manager 무관). 작업 소식은 TTS 없이도 전달, `operator_reply`만 TTS 필요 | `event-registry.ts` |
| 소리 | 작업 소식은 브라우저에서 짧은 WAV 알림음 생성. `operator_reply`는 `GET /api/voice/announcements/:id/audio`로 받는 사람만 요청하며 한 번 합성 | `voice/notificationSound.ts`, `voice.controller.ts` |
| 화면 | `VoiceAnnouncer`(AppLayout): 토스트 + 알림음, 상세를 요청한 operator 답변은 TTS. VOICE 또는 알림 옵션에서 Chime/Bell/Soft 선택·미리듣기(단말별). 한 탭만 재생하고 보고 있는 세션은 억제하며, 대화 낭독과 같은 큐를 사용한다 | `voice/VoiceAnnouncer.tsx`, `voice/announcements.ts`, `voice/speechPlayer.ts` |

- 기준: 턴이 **30초 이상** 걸렸을 때만 알린다(시작을 못 봤으면 긴 것으로 친다). 사용자가 멈춘 턴은 알리지 않고, 오류는 길이와
  무관하게 알린다. 같은 세션의 "확인 필요" 는 1분에 한 번.
- "읽을 답" 규칙의 서버 사본(`modules/voice/turn-answer.ts`)은 화면 규칙과 같아야 한다 —
  `apps/client/test/voice-turn-answer.test.mjs` 가 두 구현을 같은 입력으로 돌린다.
- 회귀: `apps/server/test/voice-announcer.test.mjs`, `voice-http.test.mjs`(SSE 전달 · 소리 소유권),
  `apps/client/test/voice-announcements.test.mjs`.
- 남은 것: 서비스가 종료된 단말의 푸시와 Telegram 음성 전달은 미구현이다.

## 셀프호스팅 엔진 (ragnar, 2026-10-04)

유료 API 대신 ragnar(DGX Spark 계열: aarch64 · GB10 · 통합 메모리)에서 오픈소스 엔진을 돌린다. AWB 쪽은
**`local` 어댑터**(`modules/voice/providers/local.ts`) 하나이고, 설정은 `voice.local.base_url` · `voice.local.api_key`
— OpenAI 클라우드 어댑터와 주소·키가 달라 둘을 동시에 설정해 Voice lab 에서 비교할 수 있다.

| | 고른 것 | 근거 |
|---|---|---|
| STT | **Qwen3-ASR-1.7B**(Apache-2.0) · vLLM | 한국어 자유발화 CER 최상위 오픈 모델(OpenKoASR: Kspon-other 14.3 vs Whisper-large-v3 16.6). vLLM 0.16+ 내장 — 공식 프롬프트(문맥 = system, 언어 고정 = assistant 접두)를 `/v1/audio/transcriptions` 의 `prompt`·`language` 로 그대로 만든다. 측정: 5초 발화 0.54초, 15초 1.06초(GPU 여유 시) |
| TTS | **Qwen3-TTS-12Hz-1.7B-CustomVoice**(Apache-2.0) · vLLM-Omni 0.30, 목소리 `sohee` | 상업 사용 가능 후보 중 한국어 기본 목소리가 있는 유일한 것. 공개 한국어 CER 은 후보끼리 1점 안쪽(HF Open TTS: Qwen 4.24 · CosyVoice3 3.88 · VoxCPM2 4.75) — 자연스러움은 Voice lab 블라인드 테스트로 확인한다 |

- 구성: `services/voice-server/` — 모델 서버는 localhost 만(ASR: systemd user 유닛 + venv, TTS: Docker
  `vllm/vllm-omni:v0.30.0`), LAN 에는 **게이트웨이 하나**(`awb_voice_server.py`, :8410)만 연다. 게이트웨이가 Bearer 키를
  본문 파싱 전에 검사하고, 브라우저 녹음(webm/opus · mp4/aac)을 16 kHz WAV 로 풀고(PyAV — 시스템 ffmpeg 불필요),
  TTS 의 WAV 를 MP3 로 바꾸고, 목소리 목록(`voices.json`)을 준다.
- GPU 는 ragnar 의 LLM(메모리 0.48)과 나눠 쓴다 — ASR 0.08, TTS 0.06+0.04 로 작게 잡았다. LLM 이 생성 중일 때는 지연이
  늘어난다(TTS 는 실시간보다 느려질 수 있다 — 첫 조각을 짧게 자르는 `splitSpeakable` 이 그래서 중요하다).
- 함정: NGC vLLM 컨테이너 26.04+ 는 드라이버 580 을 거부한다(upstream 이미지는 CUDA 13.0.2 라 그대로 돈다). Qwen3-TTS 는
  `language` 를 `Korean` 같은 이름으로 받는다(`ko` 는 400). 마지막 음절이 잘리는 이슈(QwenLM/Qwen3-TTS#55)가 있어 게이트웨이가
  입력 끝을 문장부호로 맞춘다.

## 메워야 할 공백 (2026-10-04 코드 기준)

- ~~작업 종료가 어떤 알림으로도 나가지 않는다~~ — P2 의 음성 알림이 세션·미션 종료를 다룬다(토스트 포함). 외부 채널(Telegram 등)로는 아직 안 나간다.
- `agent_session_update` 는 driver 가 있을 때만 발행된다(`agent-sessions.service.ts` `emitUpdate`) — 서버 재시작 뒤
  세션을 다시 열기 전에는 종료를 놓친다.
- `orchestration_update` 에 소유자 필드가 없다 — announcer 는 `OrchestrationMission.created_by` 를 직접 읽는다.
- QA · Security · Action 런은 완료 SSE 가 없다.
- 디바이스 푸시와 PWA 가 없다.
- 세션 턴의 최종 텍스트가 조립돼 있지 않다 — `text` 델타를 `turn_id` 로 잇는다(`sessionTranscript.logic.ts` 와 같은 규칙).

## 계약 · 규칙

- `voice_announcement` 는 user-only UI 이벤트다(`orchestration_update` 와 같은 패턴) → agent-manager contract 무관.
- operator 지침은 `agent_session_request.operator_instructions`(`{ version, text } | null`, 없으면 "말하지 않았다")로
  매니저에 간다 → server(`stream-events.ts` · `event-registry.ts`) · agent-manager(`AgentSessionRequest`) 같은 변경. 전사의
  `system` 이벤트 `code: 'operator_instructions'` 는 manager · client 계약이다(`operatorInstructionsEventPayload` ·
  `operatorInstructionsNote`).
- operator 의 사이트 전체 권한은 서버 쪽 판정이다 — agent-manager contract 무관. (전용 키를 open RPC 로 넘기는 방식으로 바꾸면 그때는 `agent_session_request` contract 가 바뀐다 → server · agent-manager 같은 PR.)
- 새 엔티티는 배럴 export + `MIGRATION_ENTITY_ORDER` 한 쌍. 새 테스트는 등록(client `package.json`, server 는 CI 가 도는 `test/suites/` 매니페스트 — 새 파일은 보통 `test.txt` · `test-qa.txt` · `test-qa-pg.txt` 에 넣는다. 사람용 `test-qa-fast.txt` 와 단독 npm 스크립트는 등록이 아니다).

## 비용 감 (2026-10-04 정가)

하루 1시간 말하고 1시간 듣는 경우: STT Soniox 약 $4/월, TTS ElevenLabs v4 Turbo 약 $30/월(한국어 분당 ~400자 가정)
또는 Azure HD 약 $16/월. 알림 클립은 무시할 수준이다.

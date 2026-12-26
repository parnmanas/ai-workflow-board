# 메모리

에이전트가 일하면서 알게 된 것을 AWB가 보관하고, 각 호스트의 Claude auto memory로 복사한다. CLI가 그곳에 새로
쓰거나 고친 것도 AWB로 돌아와 해당하는 다른 호스트로 퍼진다. **AWB의 항목이 원본이고 호스트의 파일은 사본이다.**

항목 하나는 주제 하나다: 이름, 한 줄 설명, 본문. 이름이 호스트의 파일 이름(`<이름>.md`)이 된다.

| 범위 | 적용되는 곳 | 예 |
| --- | --- | --- |
| `shared` 공용 | 모든 호스트의 모든 폴더 | 일하는 방식, 선호, 도구 사용법 |
| `project` 프로젝트 | 모든 호스트의 그 프로젝트 폴더 | 배포 절차, 설계 결정, 함정 |
| `host` 호스트 | 그 컴퓨터의 모든 폴더 | 설치 상태, 디스크, 그 컴퓨터의 설정 |
| `local` 한 폴더 | 한 컴퓨터의 한 폴더 | 그 컴퓨터의 체크아웃에만 맞는 것 |

같은 이름이 여러 범위에 있으면 폴더마다 가장 좁은 것 하나만 놓인다.

메모리 항목은 목차 한 줄만 매번 읽히고 본문은 필요할 때 읽힌다. 모든 실행이 반드시 지켜야 하는 짧은 규칙은
메모리가 아니라 **지침**이다: `Account.knowledge_memory`(모든 프롬프트)와 `Project.instructions`(그 프로젝트의
프롬프트)는 전문이 실린다. 두 곳에 같은 내용을 적지 않는다.

## 폴더

사본을 받는 폴더는 세 가지다.

- 프로젝트의 호스트 폴더(`project_host_folders`)
- operator 세션의 작업 폴더(음성 비서 설정의 `cwd`)
- 소유자가 Memory → Hosts에서 더한 폴더(`memory_folders`). 저장소를 모아 둔 폴더처럼 프로젝트가 아닌 곳에 쓴다.

프로젝트가 아닌 폴더에는 공용, 그 호스트, 그 폴더의 항목이 들어간다.

## 자동 복사 켜기

**계정마다 꺼진 채로 시작한다.** 켜면 호스트의 파일이 바뀌기 때문이다. Memory → Hosts의 "Copy to hosts" 또는 MCP
`set_memory_sync`로 정한다(`SystemSetting` `memory_sync:<account_id>`).

- `off` — 호스트를 읽지도 쓰지도 않는다. AWB가 시작한 에이전트는 항목을 읽는다.
- `projects` — 고른 프로젝트의 폴더와, `other_folders`에 고른 프로젝트가 아닌 폴더(operator 작업 폴더, 더한 폴더)만.
- `all` — 위의 모든 폴더.

`paused_hosts`에 든 호스트는 어느 쪽이든 읽지도 쓰지도 않는다. 새로 연결하거나 업데이트한 호스트를 바로 맞추지 않고
백업과 확인을 먼저 할 때 쓴다. 화면에서는 호스트 카드의 "Pause copying on this host"다. 보내지 않은 값은 그대로 남는다.

나중에 꺼도 이미 바뀐 파일은 원래대로 돌아가지 않는다. 바뀌기 전 파일은 그 호스트의 백업에 있다
([CLI memory](cli-memory.md)의 쓰기 규칙).

## 동기화

`MemorySyncService`가 호스트 하나씩 맞춘다. 항목이나 폴더가 바뀌면 2초 뒤, 매니저가 다시 붙으면 8초 뒤, 그 밖에는
2분마다 확인한다. 꺼져 있던 호스트는 붙는 순간 따라잡으므로 따로 할 일이 없다.

1. **읽기** — 매니저에 `inventory`를 보낸다. 먼저 `fingerprint`만 비교해 양쪽이 그대로면 거기서 끝난다. 다르면
   파일 목록과, 서버가 모르는 파일의 내용만 받는다.
2. **판정** — 항목마다 AWB의 지금 글, 마지막으로 놓은 사본(`memory_host_state.copies`), 호스트의 파일을 비교한다.
3. **쓰기** — `batch`로 바꾼다. 모든 쓰기에 `base_hash`가 붙어 그 사이 CLI가 고친 파일은 덮어쓰지 않는다. 돌아온
   해시로 내용이 온전히 놓였는지 확인한다.
4. **색인** — `MEMORY.md` 맨 위의 AWB 구역(`<!-- awb-memory:begin index -->` … `end`)만 다시 쓴다. CLI가 쓴 다른
   줄은 글자와 순서를 그대로 둔다. 관리 파일을 가리키던 CLI의 줄은 구역으로 옮기고 그 문구를 항목의 색인 줄
   (`hook`)로 삼는다.

호스트의 파일이 달라졌을 때:

| 상황 | 하는 일 |
| --- | --- |
| CLI가 새 파일을 썼다 | 범위를 정해 항목으로 만들고, 원래 파일을 관리 파일로 바꾼다 |
| CLI가 사본의 본문·설명·`scope`·이름이나 색인 줄을 고쳤다 | 항목이 따라 바뀌고 다른 호스트로 퍼진다 |
| 같은 이름의 다른 글이 있다 | 더 새로운 글을 쓴다. 다른 글은 기록에 남는다 |
| AWB와 호스트가 서로 다르게 고쳤다 | 둘 다 그대로 두고 묻는다 |
| 호스트에서 사본을 지웠다 | 다시 쓰지 않고 묻는다 |
| AWB에서 지웠다 | 사본을 지운다. 호스트에서 고친 사본이면 남기고 묻는다 |

**Claude는 `MEMORY.md`의 앞 200줄 또는 25KB 중 먼저 닿는 데까지만 읽는다.** 구역은 전체가 약 21KB를 넘지 않게 긴
줄부터 줄인다(원문은 항목에 그대로 있다). 화면은 170줄 또는 23KB부터 알린다.

매니저가 `cli_memory_inventory`를 광고하지 않으면(구버전) 아무 요청도 보내지 않고, 화면이 업데이트가 필요하다고
표시한다. 서버를 먼저 배포해도 된다.

## 자동 분류

사람이 고르지 않는다. 판정 기준은 **"다른 컴퓨터의 세션이 읽어도 맞고 쓸모 있는가"**다. 경로나 호스트 이름이
나온다는 이유로 호스트로 좁히지 않는다.

1. **쓰는 CLI가 표시한다.** `metadata.scope`(필요하면 `metadata.project`). 내용을 이해하는 모델이 그 자리에 있으므로
   이것이 가장 정확하다. 방법은 색인의 AWB 구역에 적혀 있다.
2. **표시가 없으면** 프로젝트 폴더에서 쓴 것은 그 프로젝트다. 애매해도 그렇다.
3. 프로젝트가 아닌 폴더에서 쓴 것은 이름이나 설명이 프로젝트 하나를 가리키면 그 프로젝트, 아니고 종류가
   `feedback`·`user`면 공용, 나머지는 그 폴더다. 다른 범위로 간 글도 쓴 폴더에는 사본이 남는다(`origin_folder`).

규칙을 낱말 검사로 더 늘리지 않는다. 직접 분류한 기존 파일 436개로 시험했을 때 낱말로 호스트·공용을 가르는
규칙은 맞힌 것보다 놓친 것이 많았고, 이름이 다른 같은 주제의 글은 유사도로 구분되지 않았다. 표시가 없을 때는
틀려도 해가 적은 쪽을 고르고 나머지는 표시에 맡긴다.

이유는 `scope_reason`에 남아 항목 화면에 나온다: `marked` · `project_folder` · `names_project` · `work_habit` ·
`folder_only` · `chosen`(사람이나 MCP가 정함).

다른 컴퓨터로 가는 글에 "이 컴퓨터"나 호스트 이름 없는 절대 경로가 있으면, 첫 줄에 어느 호스트에서 썼는지 적는
줄을 붙인다(`withOriginNote`). 한 파일에 범위가 다른 내용이 섞이지 않게 나누는 일과, 이름이 다른 같은 주제를 합치는
일은 CLI가 한다. 합칠 때는 `delete_memory`의 `replaced_by`를 쓴다.

## 기록과 되돌리기

항목이 바뀔 때마다 바뀐 뒤의 상태가 `memory_versions`에 남는다(항목마다 최근 80개). 항목을 지워도 기록은 남고,
되돌리면 같은 id로 돌아온다. 화면은 항목의 "Show history"와 Review의 "Recent changes"다.

동기화도 기록을 읽는다. 호스트의 파일이 기록에 있는 글이면 AWB가 이미 가진 것이므로 묻지 않고 지금 글로 바꾼다.
이름을 바꾸거나 합치면 다른 항목의 `[[링크]]`도 고쳐지고, 옛 이름으로 `get_memory`를 불러도 새 항목이 나온다.

## 사람이 정하는 것

내용을 잃을 수 있는 때만 Review에 올라온다.

- `both_changed` — 어느 글을 쓸지. 고르지 않은 글은 기록에 남는다.
- `deleted_on_host` — 다시 쓸지, 모든 곳에서 지울지.
- `kept_after_removal` — 지운 항목의 고친 사본을 지울지, 새 항목으로 남길지.
- `secret`, `unreadable` — AWB로 가져오지 않은 파일. 위치만 안다.
- 티켓 실행이 낸 제안(`propose_memory_change`).

## 비밀값

비밀번호, 토큰, 키는 메모리에 두지 않고 Credentials에 둔다. 메모리는 사람이 보지 않는 사이 모든 호스트로 퍼지고
프롬프트에 들어간다.

매니저가 **파일을 서버로 보내기 전에** 검사한다. 걸린 파일은 내용 없이 위치와 종류만 보고하고, 호스트의 파일은
건드리지 않는다. 화면·MCP·제안으로 들어온 글은 서버가 같은 규칙으로 저장 직전에 막는다. 호스트에서 온 글도 서버가
받자마자 다시 검사한다. 매니저의 규칙이 서버보다 오래될 수 있기 때문이다. 걸리면 내용을 버리고 매니저가 거른 것과 똑같이
위치와 종류만 남긴다. 그래도 전송은 일어난 뒤이므로 호스트의 매니저를 최신으로 두는 것이 먼저다.

규칙은 지어낸 예가 아니라 실제 메모리 파일로 확인한다. 첫 규칙은 콜론 없이 따옴표로 적은 비밀번호, 낱말 하나짜리
비밀번호가 든 접속 주소, `DB_PASSWORD=` 같은 이름을 놓쳤다. 새로 놓친 모양은 값을 바꿔 매니저 테스트의
`SECRET_SHAPES`에 더한다. 두
`memory-secrets.ts`의 `<secret-patterns>` 구간은 글자까지 같아야 하며 매니저 테스트가 비교한다.

## 권한

- 화면과 REST(`/api/accounts/:id/memory`)의 쓰기는 계정 소유자만 한다.
- MCP 쓰기는 소유자가 연 네이티브 세션만 한다. 티켓 실행은 제안만 하고 소유자가 승인한다.
- 자동 분류 경로에는 승인이 없다. **호스트의 auto memory 폴더에 쓸 수 있는 것은 공용 메모리도 쓸 수 있다.**
  호스트를 연결하는 것은 그만큼 믿는다는 뜻이다. 무엇이 들어왔는지는 Recent changes에서 본다.

## 프롬프트

티켓과 미션 단계의 `## Knowledge`에는 그 실행에 맞는 항목의 이름과 한 줄 설명이 실리고, 본문은 `get_memory`로
읽는다. MCP `get_knowledge`도 같은 목차를 준다(호출한 호스트의 `host` 항목 포함). Claude 밖의 CLI와 AWB가 관리하지
않는 폴더의 세션은 이 길로 읽는다. 저장소의 `AGENTS.md`·`CLAUDE.md`는 자동으로 고치지 않는다.

## MCP

| 도구 | 하는 일 |
| --- | --- |
| `list_memory` · `get_memory` | 목차, 본문(범위와 그 이유 포함) |
| `save_memory` · `delete_memory` | 만들기·고치기·옮기기, 지우기·합치기(`replaced_by`) |
| `get_memory_history` · `restore_memory_version` | 기록과 되돌리기 |
| `get_memory_status` · `sync_memory` | 호스트 상태와 정할 것, 지금 맞추기 |
| `set_memory_sync` · `set_memory_folder` | 자동 복사 범위, 프로젝트가 아닌 폴더 |
| `resolve_memory_issue` · `review_memory_proposal` | 정할 것과 제안 처리 |
| `propose_memory_change` | 티켓 실행의 제안 |

## 코드

| 부분 | 위치 |
| --- | --- |
| 파일 형식 · 분류 · 색인 구역 | `apps/server/src/modules/memory/memory-format.ts` |
| 항목 · 기록 · 폴더 · 제안 | `apps/server/src/modules/memory/memory.service.ts` |
| 호스트와 맞추기 | `apps/server/src/modules/memory/memory-sync.service.ts` |
| 매니저의 읽기 쪽 | `apps/agent-manager/src/lib/cli-memory-runner.ts` (`inventory`) |
| 화면 | `apps/client/src/components/memory/AwbMemoryPanels.tsx` |

테스트: server `test/memory-format.test.mjs`(형식·분류·색인), `test/memory-sync.test.mjs`(가짜 호스트 둘로 전체
흐름), agent-manager `test/memory-inventory.test.mjs`(읽기·비밀값), client `test/awb-memory-logic.test.mjs`.
`inventory`·`batch`의 형식은 서버와 매니저의 공동 계약이라 같은 변경으로 고친다.

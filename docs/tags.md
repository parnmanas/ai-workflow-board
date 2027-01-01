# 태그 (Tags)

여러 종류의 항목에 붙이는 자유로운 낱말이다. 목록을 태그로 좁혀 보고, 나중에 같은 낱말끼리 묶을 수 있다. 태그를 미리 등록하는 곳은
없다. 어디에 붙이든 같은 낱말은 같은 태그다.

## 붙일 수 있는 것

| 종류 | 화면 | 쓰는 REST | MCP |
| --- | --- | --- | --- |
| 프로젝트 | `/projects` 목록 · 상세 | `POST` · `PATCH /api/projects` | `save_project` |
| 호스트 | Hosts 목록 · 상세 | `PATCH /api/admin/agent-manager/hosts/:id` | `set_host_tags`, 읽기 `list_session_hosts` |
| 티켓 | 티켓 목록 · 상세 | `POST` · `PATCH /api/tickets` | `create_ticket`, `update_ticket` |
| 액션 | `/actions` 목록 · 상세 | `POST` · `PATCH /api/actions` | `save_action`, 찾기 `search_actions` |
| 스케줄 | `/schedules` 목록 · 양식 | `POST` · `PATCH /api/automation-schedules` | `create_automation_schedule`, `update_automation_schedule` |
| 리소스 | `/resources` 목록 · 상세 | `POST` · `PATCH /api/resources` | `save_resource` |
| QA 시나리오, 보안 프로파일 | 양식 | `/api/qa/scenarios`, `/api/security/profiles` | `update_qa_scenario`, `update_security_profile` |
| 메모 | `/memo` 카드 · 편집 창 | `POST` · `PATCH /api/memos` (`labels`) | `save_memo` (`labels`) |
| 연락처 | `/contacts` 목록의 고르기 · 한 사람 · 양식 | `POST` · `PATCH /api/contacts` | `save_contact`(operator 만), 찾기 `list_contacts` |

읽기와 쓰기의 권한은 그 항목의 권한과 같다. 호스트의 태그는 Hosts 화면처럼 관리자 권한이 필요하고, MCP 에서는 그 계정의 소유자에게
같은 권한을 확인한다. 세션 · 자료실 · 함수 · 레포트 주제 · 팀 · 미션에는 태그가 없다.

## 저장하는 모양

- 항목의 `tags` 열에 JSON 배열로 저장한다. 없으면 `[]` 이다. 메모만 열 이름이 `labels` 다.
- 규칙은 `apps/server/src/common/tags.ts` 하나다. 앞뒤 공백을 없애고, 낱말 사이 공백은 하나로 줄이고, 대소문자만 다른 것은 먼저 적은 것
  하나만 남긴다. 한 항목에 30개, 한 태그에 60자까지다.
- 맨 앞의 `#` 은 화면이 붙이는 표시라서 저장할 때 뗀다. 티켓만 예외로 그대로 둔다. `Action.trigger_label` 이 티켓 태그와 글자 그대로
  비교하기 때문이다.
- 보낸 목록이 그 항목의 태그 전부가 된다(더하기가 아니라 바꾸기). `tags` 를 보내지 않으면 그대로 둔다.

## 이미 쓰는 태그

`GET /api/tags` 는 호출한 사람이 볼 수 있는 모든 종류에서 쓰는 태그를 많이 쓰는 순서로 준다.

```json
{ "tags": [{ "tag": "game", "count": 7, "kinds": { "project": 5, "host": 2 } }] }
```

- 화면의 태그 입력칸은 이 목록으로 낱말을 권한다. 같은 종류에서 쓰는 태그가 먼저 나온다.
- 메모와 연락처의 태그는 그 계정의 소유자에게만 센다. 꺼 둔 호스트, 보관한 티켓, 휴지통의 메모와 연락처는 세지 않는다.
- 티켓 화면은 전부터 있던 `GET /api/ticket-tags` 를 쓴다.

## 화면

`apps/client/src/components/common/Tags.tsx` 에 모두 있다.

| 부품 | 쓰는 곳 |
| --- | --- |
| `TagChips` | 카드와 줄에 태그를 보여 준다 |
| `useTagFilter` | 목록 위의 고르기 줄. 고른 태그는 주소의 `?tag=` 에 남아 새로 고쳐도 그대로다. 아무도 쓰지 않는 태그가 주소에 있으면 전체를 보여 준다 |
| `TagField` | 양식 안의 입력칸 |
| `TagEditor` | 열어 놓은 항목의 태그를 그 자리에서 고친다. 바꿀 때마다 저장한다 |

Enter 나 쉼표로 하나를 넣는다. 공백은 태그의 일부다. 비어 있는 칸에서 Backspace 를 누르면 마지막 태그를 뺀다.

## 다른 종류에 태그를 넣을 때

1. 엔티티에 `@Column({ type: 'text', default: '[]' }) tags: string` 을 넣는다.
2. 만들기와 고치기에서 `storedTags(input.tags)` 로 저장하고, 응답에 `parseTags(row.tags)` 를 싣는다.
3. `modules/tags/tags.controller.ts` 의 `TAGGED` 에 한 줄을 더한다. 화면의 `TagKind` 도 함께 고친다.
4. 목록에 `useTagFilter` 와 `TagChips`, 양식에 `TagField`, 상세에 `TagEditor` 를 쓴다.
5. MCP 도구에 `tags` 인수를 넣고 위 표에 적는다.

검사: 서버 `test/tags.test.mjs`, 화면 `test/tags-ui.test.mjs`, 실제 브라우저와 서버 `test/tags.e2e.mjs`.

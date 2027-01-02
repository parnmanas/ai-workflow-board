# Account ownership

Account is the default ownership and execution boundary. Only catalog objects
explicitly created as Global are shared. A missing owner on a Runtime Host or
API key is invalid; it does not mean Global.

Runtime Hosts, manager keys, runtime keys, native sessions, tickets, projects,
teams and missions belong to an Account. A key must match its active Host's
owner. A manager cannot provision a runtime key, fetch credentials, or execute
work for another Account. Global credentials may be consumed by account-owned
work; creating a Global credential still runs its login process on a host the
caller can access.

User-facing lists and SSE use the caller's accessible accounts. Detail and
write routes resolve the object's owner, rather than trusting a browser's
account hint. Administrator and Global-authoring permissions do not bypass
host ownership. Error-log lists and counts use the same account boundary;
uploads are stamped with the authenticated owner. New independent work uses the caller's default Account;
referenced projects and teams determine ownership of their work. See
[catalog scopes](catalog-scopes.md) for Global authoring.

Deployment reports also default to the authenticated Account. Global reports
require an explicit `scope: 'global'` on the administrator REST endpoint; the
MCP reporter can only report for its own Account. Ticket acknowledgements,
output liveness and tool telemetry must match the assigned runtime's Account
and Host.

Work pages retain `/sessions`, `/tickets`, `/projects`, and `/missions` without
the old workspace/account picker. Account defaults are at `/settings/defaults`;
login-user administration is at `/settings/users`. Old workspace membership,
account CRUD and membership-assignment APIs are not restored by this change.

## Login identity and ownership

A User is a login identity; an Account owns work. Signup/setup creates one
personal Account per User. `accounts.owner_user_id` identifies its owner and
`kind = 'personal'` has a unique owner index. Concurrent first requests reuse
the same account. Inactive users have no access. An administrator manages
instance users and explicit Global configuration; that role does not grant
access to someone else's work. Account defaults are editable by their owner.
Organization membership is reserved for a future implementation, without
reviving workspace selectors or legacy role tuples.

Lists, raw attachments, activity feeds, artifact references and SSE check the
same account boundary. The common MCP registration gate validates supplied
account IDs and stored ticket, comment, attachment and linked-object ownership
before any handler runs, independently of API-key capability. MCP event polling
and notification channels also default to the caller account. Operator registrations and report routing are account
bound. MCP runtime keys cannot create, alter or delete login users; the human
user-administration UI manages those identities. Disabling a user preserves
its work; deleting a user that owns an Account is rejected.

Memos are read and written only by the owner of their Account and by agents
that use that Account's keys. A locked memo asks for a second password on the
screen, not over MCP. See [Memos](memos.md).

Contacts are read and written only by the owner of their Account. The owner
chooses whether every session on their Runtime Hosts may look at them, only the
operator and the voice assistant, or nobody. Only an operator session may change
them, in a turn the owner started. Apps connected over OAuth and administrator
keys are refused. See [Contacts](contacts.md).

[Session MCP servers](session-mcp-servers.md) belong to one Account and reach
only its own Runtime Hosts. There is no Global server: a command in one would
run on other people's computers.

## 비밀번호 관리자

**설정 → 비밀번호 관리자**(`/settings/password-manager`)는 AWB 서버에 로그인 정보를 암호화해 저장합니다. 같은 개인 계정의 소유자는 다른 브라우저에서도 항목을 관리할 수 있습니다. 소유권은 로그인 사용자와 `accounts.owner_user_id`로 확인합니다.

새 항목은 소유자만 사용합니다. 항목의 **에이전트 접근**에서 Runtime Host를 하나 이상 선택하면 선택한 각 호스트에서 새로 시작한 에이전트가 로그인 정보를 환경 변수로 받습니다. 소유자 브라우저를 닫아도 작동합니다. 에이전트는 `site_action(mode="logins")`에서 허용된 대상과 환경 변수 이름을 확인합니다. 기기에만 남은 로그인은 원본을 보관한 채 **브라우저 보관함 또는 암호화 백업에서 가져오기**에서 이전 암호문구로 옮길 수 있습니다. Runtime Host의 sudo 비밀번호도 호스트마다 하나씩 저장하며, 소유자가 허용한 호스트의 에이전트는 비밀번호를 받지 않고 root 명령을 실행할 수 있습니다. 결제 카드와 은행 계좌는 호스트를 허용해도 바로 나가지 않고, 에이전트가 요청한 결제 한 건마다 소유자가 이 화면에서 승인해야 한 번 전달됩니다. [사용 방법과 권한 범위](site-access-security.md)

## Existing data migration

Migration `1760000000094-SingleInstanceWork` consolidated old ownership into
`00000000-0000-4000-8000-000000000001`. Migration
`1760000000095-PersonalAccountOwnership` assigns that unchanged UUID to the
active User explicitly named by `AWB_LEGACY_OWNER_USER_ID`. Other users receive
empty personal Accounts. For this installation the confirmed legacy owner is
Parn; kent.k starts empty. Historical NULL catalog owners were an automatic
Global default, so existing credentials and custom catalog rows become private.
Builtin Skills/Functions remain Global. Empty/stale ownership in work and
history is repaired without changing contents, IDs, timestamps or ciphertext.
An upgrade with existing data and no explicit owner fails instead of guessing.
Fresh installations create their first Account at signup/setup.

Back up the database before applying the forward migration and verify that
business contents and credential ciphertext remain intact. Keep existing
native homes, transcripts and credential/MCP paths. Deploy the server's SSE
ownership stamps together with the manager update; a new manager rejects
work from an older server that omits them.

Runtime REST/MCP/SSE uses `account_id`. Historical workspace owner conversion
belongs only to database migration code. Filesystem `workspace_folder`,
RunWorkspace, CLI workspace trust and Codex `workspace-write` retain their
working-directory meanings.

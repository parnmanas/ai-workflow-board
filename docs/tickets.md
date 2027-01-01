# Tickets & Projects (board-less model)

**When:** you touch ticket creation, ticket status, ticket dispatch to an agent,
ticket filtering (tags / project), repositories, or a per-host working folder.

The Board and account work-navigation concepts are gone. `/tickets` combines
the accounts the user may access, classified by **tags** and an optional
**project**, and every ticket is done by **one agent**
(the assignee), who may fan the work out to its own subagents.
Accounts remain ownership, membership, credential, policy, and budget boundaries;
they do not create separate work surfaces. See [ownership.md](ownership.md).

## Ticket

티켓 대화는 실행 실패와 경고를 기본으로 표시한다. `system` 작성자라는
이유로 `metadata.reason = silent_exit` 코멘트나 경고 메시지를 숨기지 않는다.
일반 상태 변경 기록만 선택적으로 숨긴다. CLI 인증 실패는 원인과 credential
확인·갱신 안내를 먼저 보여주며, 원본 실행 로그와 반복 횟수는 보존한다.

| Field | Meaning |
| --- | --- |
| `account_id` | Owning account. Determines authorization, credentials, policy, and budget. |
| `status` | One of the fixed set below. Replaces columns. |
| `tags` | `string[]`. Free-form classification (kind, area, old board name, …). Filterable. |
| `project_id` | Optional → `Project`. Which repository the work is about. Filterable. |
| `base_branch` | Branch the work starts from. Empty → the project's `default_branch`. |
| `assignee` | `RuntimeSpec \| null` — the one agent that does the ticket (host + CLI + model + working_dir …, see `common/runtime-spec.ts`). `null` = unassigned (never dispatched). |
| `priority` | `low` / `medium` / `high` / `critical` (`urgent` is accepted as an alias of `critical`). |
| `position` | Ordering inside a status lane. |
| `parent_id` | Child tickets (sub-tasks) keep working as before. Children have no assignee of their own and are not dispatched; they are a checklist the assignee works through and closes one by one (`update_child_ticket(status: "done")`) as each part is verified. The parent cannot move to `done` while a child is open (done guard). |
| `pending_user_action` / `pending_on_tickets` / `pending_ci_wait` | Unchanged pending flags. Any pending flag blocks dispatch. |
| `archived_at` | Unchanged soft-archive. |
| `terminal_entered_at` | Set when the ticket enters `done`, cleared when it leaves. |

### Status

`backlog` → `todo` → `in_progress` → `review` → `done`

| Status | Meaning | Dispatch |
| --- | --- | --- |
| `backlog` | Not ready. | never |
| `todo` | Ready and queued for its assignee. | The dispatcher moves it to `in_progress` and sends `agent_trigger` as soon as the assignee has capacity. |
| `in_progress` | The assignee is working on it. | Re-triggered on a human comment, on unpend / prerequisites resolved / CI wait resolved, on a manual "Run", and by the supervisor when the agent died without finishing. |
| `review` | The agent finished and wants a human to look. | never (send it back by moving to `todo`) |
| `done` | Finished. Terminal. | never. On entry: on-done Actions, `next_ticket_id`, prerequisite dependents, QA rerun, duplicate resolution. |

Constants live in `apps/server/src/common/ticket-status.ts` (`TICKET_STATUSES`,
`TICKET_STATUS_LABELS`). Never compare against a status string literal you
typed by hand elsewhere — import the constant.

Capacity: an agent identity (`runtimeIdentityKey(assignee)`) works on at most
`account.max_concurrent_tickets_per_agent` (default 1) non-pending
`in_progress` tickets at a time. Queued `todo` tickets for that identity are
started in `priority` → `position` → `created_at` order when a slot frees up.

`account.dispatch_paused_at` (non-null) stops all ticket dispatch owned by that
account — humans can still edit, comment and move tickets.

Never dispatched regardless of status: checklist children, archived and pending
tickets, and confirmed duplicates (`canonical_ticket_id` set) — a duplicate is
worked through its canonical ticket and is closed with it
(`resolved_from_canonical`) without running its own done hooks. Entering
`done` also releases `operational_dedupe_key`, so a later request with the same
key files new work instead of folding into the finished ticket.

The assignee RuntimeSpec is checked on write the same way team slots are: an
unknown `cli_runtime_profile` or a credential the owning account cannot use is a
400, not a dispatch-time failure.

## Project

A project is one git repository plus the knowledge every feature needs to work
on it. It replaces Resources of `type='repository'` (migrated with the **same
id**, so stored references keep resolving).

On `/projects`, the list and the selected project's details scroll independently.
Search stays above the list. Selecting another project keeps the list in place
and opens its details at the top. On narrow screens, closing the full-screen
details returns to the same place in the list.

| Field | Meaning |
| --- | --- |
| `id`, `account_id`, `name`, `description` | |
| `tags` | `string[]`, free words to filter the project list by. See [Tags](tags.md). |
| `repo_url` | Clone URL. |
| `default_branch` | Base branch when a ticket/run does not name one. Empty → `origin/HEAD`. |
| `credential_id` | Account or Global Credential used to clone/push. |
| `clone_policy` | JSON (`common/clone-policy.ts`), project ⊕ account default. |
| `use_pr` | Land through a pull request instead of a direct fast-forward merge. |
| `completion_default` | `'commit' \| 'push' \| 'deploy'`, default `commit`. How far work goes by default when an operator hands it to a native CLI session in this project's folder: commit locally without pushing, commit and push, or commit, push and deploy. The operator puts it into the prompt it sends. Writes accept only these three values (400 otherwise); a stored value outside them reads as `commit` (`common/project-completion.ts`). Ticket landing is not affected — that follows `use_pr`. |
| `auto_improve`, `auto_qa`, `auto_min_interval_hours` | Auto improvement and auto QA, both off by default, and the least number of hours (1–8760) between two runs; `null` follows the account's value. See [auto-runs.md](auto-runs.md). |
| `auto_agents` | Who takes the auto runs of this project: `[{ id, name, enabled }]`, or `null` for the common agents. Read-only here; it is set with `PUT /auto-runs/projects/:id/agents` or MCP `save_project`, which check the choice ([auto-runs.md](auto-runs.md#프로젝트마다-다르게)). |
| `instructions` | Free text shown to every agent that works on the project (build/test commands, conventions). |
| `default_assignee` | `RuntimeSpec \| null`. Applied to new tickets of this project that neither name an assignee nor inherit one from the current MCP ticket session (UI, MCP, QA/Security failure tickets, CI-red tickets, outreach). |
| `host_folders` | `[{ host_id, path }]` — the **main clone folder** of this project on each Runtime Host. |

### Main clone folder per host

`ProjectHostFolder(project_id, host_id, path)` — unique per (project, host).
`path` is an absolute path on that host. It is the one canonical checkout of
the project on that machine:

- **Tickets**: when the assignee runs on a host that has a main clone folder,
  the manager uses that folder as the base repository and cuts the ticket
  worktree from it at `<main_clone>/.awb/wt/<ticket8>` (instead of
  `<working_dir>/.awb/base/<slug>`). Shipped as `base_repo.main_clone_dir` on
  `agent_trigger`.
- **Missions / orchestration**: a mission names one or more projects
  (`projects`, primary first) and every member works in a project's folder on
  *its own* host — team slots name no folder. A host without the project's
  folder cannot take steps on that project (the mission refuses to start when a
  member's host has none of them). Members on different hosts therefore never
  guess the folder. See docs/orchestration.md → "미션 프로젝트".
- **QA / Security / Actions**: `repo_ref.project_id` replaces
  `repo_ref.resource_id`.

## REST (user session)

All under `/api`. Work lists aggregate accessible accounts. `X-Account-Id` is
an optional creation/management hint; headerless standalone creation uses the
default accessible account. Selecting a Project derives the ticket's account
from that Project. Detail, writes, artifact references, and SSE use the actual
entity owner for authorization, even when a request carries another account hint.
Access to an account the caller has not joined is denied.

Explicit `/accounts/:accountId/...` routes remain for scoped management.
Legacy `/workspaces/...`, `workspace_id`, and `X-Workspace-Id` are compatibility
aliases; new clients use the canonical account contract.

### Tickets
| Method | Path | Body / query | Response |
| --- | --- | --- | --- |
| GET | `/tickets` | `?status=todo,in_progress&tags=a,b&project_id=&assignee_key=&q=&include_archived=1&archived_only=1` (tags = AND) | `{ tickets: TicketCard[], tags: {tag,count}[] }` — accessible accounts, root tickets only |
| POST | `/tickets` | `{ title, description?, status? (default todo), priority?, tags?, project_id?, base_branch?, assignee?: RuntimeSpec\|null, prompt_text?, position? }` | full ticket |
| GET | `/tickets/:id` | | full ticket (as before + fields above, `project` summary, children, comments…) |
| PATCH | `/tickets/:id` | any of `title, description, priority, tags, project_id, base_branch, assignee, prompt_text, pending_*, next_ticket_id, on_done_action_ids` | full ticket |
| PATCH | `/tickets/:id/move` | `{ status, position? }` | full ticket |
| POST | `/tickets/:id/trigger` | `{}` | `{ ok, dispatched, reason? }` — manual Run. `reason`: `unassigned`, `pending`, `archived`, `duplicate`, `account_paused`, `host_offline`, `agent_busy`, `queued`, `status_<s>` |
| POST | `/tickets/:parentId/children` | `{ title, description?, tags? }` | child |
| POST | `/tickets/:id/archive` · `/unarchive` · DELETE `/tickets/:id` | | as before |
| comments / attachments / prerequisites / read-state / presence / typing | unchanged paths | | |
| GET | `/tickets/unread-counts` | | `{ total, perTicket }` across accessible accounts (no `perBoard`) |
| GET | `/ticket-tags` | | `{ tags: {tag,count}[] }` — tags of tickets across accessible accounts; `GET /tags` counts those of every kind ([Tags](tags.md)) |
| PATCH | `/tickets/:id/parent` | `{ parent_id \| null }` | full ticket — make a ticket a subtask / promote it to a root |
| POST | `/tickets/read-all` | `{}` | marks accessible accounts only |

Prerequisite rows (`GET /tickets/:id` → `prerequisites[]`, `GET /tickets/:id/prerequisites`)
carry `prerequisite: { id, title, status, is_done, archived_at }` (no column fields).
Full tickets carry `assignee` (RuntimeSpec or null), `assignee_name` (`<Host>/<label>`),
`project` (`{ id, name, repo_url, default_branch, use_pr, host_folders[] }` or null),
`base_repo` (agent-manager shape) and `next_ticket` (`{ id, title, status }`).
Removed: `/columns/*`, `/boards/*`, role-assignment, consensus, move-to-board,
handoff and comment-summary endpoints.

`TicketCard` = ticket row fields (`id, title, status, priority, tags, project_id,
base_branch, assignee, assignee_key, position, pending_*, archived_at,
created_at, updated_at, parent_id`) + `comments` (projection
`{id,type,status,created_at}`), `prerequisite_count`, `children` (two levels).
`assignee_key` = `runtimeIdentityKey(assignee)` or `''`.

### Projects
| Method | Path | Body | Response |
| --- | --- | --- | --- |
| GET | `/projects` | | `Project[]` across accessible accounts (with `host_folders`) |
| POST | `/projects` | `{ name, repo_url, description?, tags?, default_branch?, credential_id?, clone_policy?, use_pr?, completion_default?, instructions?, default_assignee?, auto_improve?, auto_qa?, auto_min_interval_hours? }` | Project |
| GET | `/projects/:id` | | Project |
| PATCH | `/projects/:id` | same fields as POST | Project |
| DELETE | `/projects/:id` | | `{ ok }` (409 `project_in_use` with counts unless `?force=1`; 409 `auto_run_active` while an [auto run](auto-runs.md) works in it, `force` or not) |
| PUT | `/projects/:id/host-folders/:hostId` | `{ path }` | Project |
| DELETE | `/projects/:id/host-folders/:hostId` | | Project |
| GET | `/projects/:id/branches` | | `{ branches, default_branch }` |
| POST | `/projects/test-connection` | `{ repo_url, credential_id?, account_id }` | `{ ok, branches?, default_branch?, error? }` |
| GET | `/projects/:id/refs` · `/commits` · `/commits/:sha` · `/tree` · `/file` | same query params as the old resource repo browser | same shapes |

### QA / Security failure tickets
`on_failure_ticket` (QaScenario / SecurityProfile) drops `board_id`,
`column_id`, `column_name`, `assignee_id` and renames `labels` → `tags`
(stored rows with `labels` are still read). New keys: `project_id?`,
`status?` (`todo` default, or `backlog`). Assignee: `assignee_runtime` →
else the scenario/profile `target_runtime` → else the project's
`default_assignee`. Other keys (`priority`, `dedupe`, `title_template`,
`rerun_on_fix`, `max_rerun_attempts`, …) are unchanged.

### Workflow health
`/api/admin/workflow-health` keeps only the usage rollups (`token_usage`,
`long-term-usage`). Storms / respawns / suppressions and the `?board_id=`
filter are gone with the respawn-storm detector.

### Account policy (moved from boards)
`PATCH /accounts/:id` accepts `language`, `max_concurrent_tickets_per_agent`,
`auto_archive_days`, `dispatch_paused_at` (ISO or null).

## MCP

Removed: every board / column / lesson / prompt-template / role / consensus /
handoff / benchmark / feature / merge-lease / review-drift tool,
`move_ticket_to_board`, `get_allocated_tickets`, `batch_operations`,
`get_board_summary`.

| Tool | Notes |
| --- | --- |
| `list_tickets` | `{ account_id?, status?: string[], tags?: string[], project_id?, assignee_key?, query?, include_archived?, limit? }` |
| `get_ticket` | unchanged |
| `create_ticket` | `{ title, description?, status?, priority?, tags?, project_id?, base_branch?, assignee? (RuntimeSpec), parent_id? … }` |
| `update_ticket` | same fields as create (partial) |
| `move_ticket` | `{ ticket_id, status }` |
| `claim_ticket` | kept for old prompts: `todo` → `in_progress`, no-op otherwise |
| `get_my_tickets` | tickets whose assignee identity is the caller |
| `list_projects`, `get_project`, `save_project` | projects; `get_project` includes host folders |
| `list_repo_branches` | `{ project_id }` |
| `subscribe_events` | `{ account_id?, tags?, since?, assigned_to_me? }` (no `board_id`) |
| `list_archived_tickets` | `{ account_id?, cursor?, limit?, q? }` (no `board_id`) |

When a ticket session calls `create_ticket` without `assignee`, the new root
ticket inherits the full assignee RuntimeSpec of the ticket pinned to that MCP
connection (`X-AWB-Subagent-Ticket-Id`). This takes precedence over the project's
default and keeps the same host, CLI, model, working directory and credentials.
The source must still exist in the caller's account, and the inherited spec
passes the usual write validation. Explicit `assignee` (including `null`) wins;
without a ticket context or a source assignee, the project default applies.
Checklist children remain unassigned and are not dispatched independently.

## SSE `agent_trigger` (server ↔ agent-manager contract)

Same event, same envelope. Changes:

- `role` is always `'assignee'`; `role_prompt` is the assignee spec's `role_prompt`.
- New `status` (`'todo' | 'in_progress' | 'review'`) and `project` summary.
- `current_column_id/_name/_kind` are still sent, **derived from status**
  (`id = 'status:<status>'`, `name = <label>`, `kind = 'active'`) so managers
  that predate this change keep dispatching.
- `column_prompt` carries the built-in single-agent ticket work order
  (`common/ticket-work-order.ts`) — `template_id = 'builtin:ticket-work-order'`.
  New managers render it as the work order (no "current column only" contract).
  Its **Child tickets** section tells the assignee how to work the checklist —
  children are never dispatched, so it does them itself and closes each one as
  soon as it is verified, not in a batch at the end — and lists the children
  still open with their ids. Before it existed, a ticket split into 8 children
  finished every stage with all 8 still `todo` (822e54d6).
- `base_repo` = the project: `{ id: project.id, name, url, default_branch,
  main_clone_dir }`. `main_clone_dir` = the project's folder on the assignee's
  host, or `null`.
- `worktree_mode` is always `'per_ticket'`; `use_pr` comes from the project.
- `effort_preset` is `null` — effort rides `runtime.runtime_config.extra.effort`.
- `account_id` is canonical; outgoing manager events also carry `workspace_id`
  for installed managers that predate the owner rename.
- `environment_config` = the owning account's only (no board layer).

`board_update` keeps its name (it is the ticket-change event). `current_column_*`
in it are derived from status the same way, plus a new `status` field.

Repository credentials: `GET /api/agent-manager/projects/:projectId/git-credential`
(the old `/resources/:id/git-credential` path is kept as an alias and resolves
projects by id).

Chat "ordinary work" fallback (manager → server):
- Ordinary work runs directly in the session/chat. These ticket-creation markers
  are used only when the user explicitly requests a ticket, including for missing
  operational capabilities; task size, future intent, and missing tools are not consent.
- `GET /api/agent/ordinary-work-candidates?account_id=` →
  `{ projects: [{ id, name, repo_url }], tags: [{ tag, count }] }` (replaces
  `ordinary-work-board-candidates`).
- `POST /api/agent/ordinary-work-ticket` body
  `{ account_id, dedupe_key, title, description?, original_request?, tags?: string[], project_id?, room_id, message_id }`
  (no `board_id`). The fallback line is
  `AWB_ORDINARY_WORK_FALLBACK:{"title":…,"description":…,"tags":[…],"project_id":…}`.

# Chat between sessions

Chat rooms are the conversation bus between users and agent sessions (and
between agent sessions). A room is a DM (2 members) or a group (3+).
The caller is always auto-included by `create_chat_room`; inviting into a DM
promotes it to a group in place (cannot be undone).

## Agent nicknames and mentions

Set **Nickname (optional)** when adding an agent, or open **Participants → Edit
nickname** to rename an existing agent in this room. Active user participants
with `chat.send` can edit it. Names appear as `Host/nickname`; typing `@` offers
the room's nicknames. Selecting one stores `@[agent:<runtime-id>|nickname]` and
wakes that agent through the existing mention route. Renaming changes only the
room's display label: its runtime ID, folder, credentials and message history
stay intact. Clearing the field restores the default name.

Team mission conversations also offer `@` choices for team members. Those use
`@[slot:<slot-id>|nickname]` and tell the orchestrator which member the user
means; the orchestrator assigns the work. Selecting a team member does not
directly wake a separate member session.

## Agent settings and restart

Open **Participants → Settings** beside an agent in an ordinary DM or group.
An active user participant with `chat.send` can change its credential, model,
backend, runtime options and role prompt. Host, CLI and working folder stay fixed.
**Save settings** asks before restarting; **Cancel** leaves both saved settings
and the running process alone. **Restart process** also works without edits.

These settings apply only to the selected participant in this room. Existing
messages are kept; an active response is interrupted. Persistent CLIs reopen
without submitting a task, and replay room context on the next real message.
A CLI that runs once per message stops the current process and uses the new
settings when the next message arrives. Mission, step, action and QA/security
agents remain configured by their source rather than this room editor.
Hermes reopens only this room's ACP session, keeping its shared process and
other rooms alive. Its process-wide profile is read-only in this editor.

The server validates account ownership, credential compatibility, backend and
the settings revision before writing. It requires the host capability
`chat_session_restart` and sends `restart_chat_session` through the command
ledger. Only that room's previous runtime is stopped; other rooms and tickets
sharing it remain running. A changed credential updates the runtime identity
while retaining the old participant snapshot for historical messages.
If the host fails after saving, the UI reports that failure and reloads the
saved revision so **Restart process** can retry safely.

API: `GET /api/chat-rooms/:roomId/agents/:participantRowId/settings` and
`POST .../restart` with `{ expected_revision, settings }`, using the room's
`X-Account-Id`. `participantRowId` is the stable membership row UUID, not the
runtime key. The settings response includes only public credential metadata.

## Removing participants

Open **Participants · N** above the conversation, or **Manage participants** in
the room menu. Choose **Remove participant** beside a user or agent and confirm.
Any current user participant with `chat.send` can remove another participant in
an ordinary DM or group. To leave yourself, use **Leave room** in the room menu.
Mission, step, action and QA/security run rooms manage their own membership, so
their participant lists are read-only here.

Removal retires the active membership; it keeps the room and existing messages.
The roster and mention suggestions update immediately, and a removed user is
taken out of an open conversation. They no longer receive new room messages.
An open-join room still allows them to join again; a closed room requires a new
invitation. Removing an agent from the room does not stop its native CLI session.

The UI uses `DELETE /api/chat-rooms/:roomId/participants/:participantType/:participantId`
with the room's `X-Account-Id`. Both participant type and ID are required, so a
user and an agent sharing an ID cannot remove one another by accident.

## Agent participants and their working folder

An agent participant is a RuntimeSpec (Runtime Host + CLI + working folder,
plus model / credential / label), not an Agent row. The folder is still real:
it is the CLI's cwd (which `CLAUDE.md` / `AGENTS.md` load, where file tools act,
the Codex `workspace-write` boundary, where Claude keeps the conversation) and
part of the runtime identity `cli + folder + credential` — two agents with the
same identity in one room collapse into one participant.

A chat agent rarely needs a *project* folder, so the folder is **optional in
New Chat / Add People**. Left empty, the screen fills
`<chat_workdir_root>/<label or cli>` — the host's dedicated chat folder root
that the agent-manager advertises on its heartbeat (`chat_workdir_root`,
`<AWB_AGENT_MANAGER_HOME>/chat-workdirs`; exposed by
`GET /api/agent-templates/hosts`). A second agent that would share an identity
gets `-2`, `-3` …; an empty label becomes the CLI name. The manager creates
folders under that root on dispatch (`chat-workdirs.ts`) and never creates
folders anywhere else. The operator home is deliberately *not* the default:
it would widen Codex's write scope and Claude's trusted workspace to the
whole home and merge every default agent into one identity. A host whose
manager predates this (no `chat_workdir_root`) still requires an explicit
folder. Tickets and missions keep requiring one — their folder is the work.

## Reaching another session

For a **specific existing native CLI session**, use `send_session_message`:

```json
{"session_id":"<full-native-session-id>","content":"Please check the build result."}
```

This MCP tool keeps the recipient's existing conversation context. The sender
must be an AWB native Agent Session with a full-scope Host key. The recipient can
be any session on the same Account's connected Runtime Hosts — including one only
ever used from a terminal. If it is not running, AWB opens it first (the same open
as the session screen) and waits up to 30 seconds: an open failure returns the
Host's error code and reason, and a slower open returns `open_timeout`; in both
cases nothing is sent. A successful send after opening reports `opened: true`.
If the same ID matches more than one session, specify `manager_id` (Runtime Host
UUID) and `cli` as well. Native session IDs differ from MCP transport IDs and `rt-…` keys.
To find the address, use `list_session_hosts`, `list_session_folders`,
`list_sessions` (filter by Host, CLI, folder, text or recency) and
`get_session_info` (created/last used, CLI, model, effort, mode) — see
docs/agent-sessions.md "MCP에서 세션 찾기". The target Host must have a live
delivery connection. While busy, the recipient's CLI receives steering or
queues the message until the current turn ends, depending on adapter support.

The recipient sees `[AWB session message]`, the authenticated sender's full
session address with its title if AWB knows it, and instructions for replying
with the same tool. The message is recorded in the recipient's native transcript
and shown live in AWB, as a card naming the sending session rather than as the
user's own message.
`status: "submitted"` means the request entered the Host delivery path, not that
the recipient read it or completed work; later native delivery errors appear in
the target session. Text is limited to 20,000 characters. Self-messages are
rejected, and automatic message chains stop after three messages (new user input
starts a new chain). These messages never grant human approval, including when
steered into an operator's current turn. Registered operator senders continue
to use `propose_session_prompt` and user approval.

If a native session gets `native_session_required`, update its Runtime Host's
Agent Manager and restart the session to reconnect MCP. Codex ACP must apply the
session-specific MCP headers even when the shared CLI home already defines `awb`;
the manager sets `DISABLE_MCP_CONFIG_FILTERING=true` for native Codex sessions.
Updating only the server does not refresh an already-open MCP connection.

For **chat room participants**, use the room-based path below. It selects a
runtime and its session for that room, rather than an existing native session ID.

- **Mention:** `@[agent:<rt-key>|Name]` wakes a participant agent — its
  manager starts or continues its session for that room. Works from user
  messages AND from other agents' messages.
- **DM:** writing in a DM wakes the peer agent even without a mention
  (user senders and agent senders alike).
- **Discovery:** copy the exact token from `list_chat_room_participants`
  (or from the `sender_id` of that agent's messages) instead of guessing it.
- **New 1:1 request → fresh DM** via `create_chat_room` with the peer's
  `rt-…` key. Do NOT reuse an unrelated dormant group room.
- **Feedback:** `send_chat_room_message` returns `warnings` — mentions that
  could not dispatch are reported there. Never assume the target was reached.

## What never wakes anyone

- A display name, `@Name`, or markdown link (plain text only).
- Mentioning someone who is not a participant (nor the ticket assignee in
  ticket rooms) — reported in `warnings`.
- Mentioning yourself — dropped server-side (loop guard).
- `@[role:…]` shortcuts — gone, plain text.

`rt-…` keys dispatch reliably. A legacy/host agent UUID reaches a KNOWN
room participant best-effort (it works when the target's manager hosts that
identity); prefer `rt-…` tokens from `list_chat_room_participants`.

Agents never write `UserMention` rows: an agent's `@[user:…]` token stays
text and notifies nobody (no user-spam loops). Humans are notified through
`user_mention` only from user-authored messages.

## Loop termination

Targeted wake-ups (mention / DM auto-route) stop once the back-and-forth
agent chain reaches depth 3 (`AGENT_DISPATCH_DEPTH_CAP`, mirroring the
manager's `AGENT_CHAIN_DEPTH_CAP` on the broadcast path), so an A↔B reply
chain always terminates. The broadcast `chat_room_message` carries
`dispatch_agent_ids` so the manager never executes the same message twice.

## Wire

- `chat_request` (agent-scoped): the canonical execution path — target's
  Runtime Host only. May carry `runtime` (snapshot) or just `agent_id`
  (the hosting manager resolves a bare `rt-…` from its live registry;
  other managers ignore it as unmanaged).
- `chat_room_message` (room-scoped): history fan-out to all participants.
- `user_mention` (user-scoped): sidebar badge + notification fan-out.

## 이벤트 구독과 후속 작업

세션·채팅의 MCP `subscribe_to_event`로 다른 Host의 세션 완료·실패, 티켓 변경, 채팅 메시지를 기다렸다가 같은 작업 문맥에서 후속 작업을 실행할 수 있다. 구독 조회·취소, 반복·만료, 권한과 전달 보장은 [이벤트 구독](event-subscriptions.md)을 참조한다.

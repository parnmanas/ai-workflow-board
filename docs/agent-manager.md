# Runtime Host (`awb-agent-manager`)

`awb-agent-manager` is AWB's host-side execution service. The package, binary,
configuration directory, and HTTP routes keep their existing names for
compatibility, but the architectural role is **Runtime Host**, not an
independent Agent and not an agent hierarchy.

## AWB entity references

User-visible Ticket, Agent, Action, Function, and Schedule references use
`#[type:<full-uuid>|Human-readable name]`, never a shortened ID alone. MCP
results expose the canonical token as `_ref`; use that value in chat, comments,
and Run results. See [entity-references.md](entity-references.md) for resolution,
context, and fallback rules.

The Runtime Host owns the resources that must live on an execution machine:

- the authenticated SSE/REST connection to AWB;
- isolated working environments and credentials per runtime identity, plus native CLI sessions;
- runtime process lifecycle, cancellation, recovery, and health reporting;
- delivery of immutable skill snapshots;
- protocol adapters, including Hermes over ACP stdio;
- bounded ChildRun telemetry for runtime-native collaboration.

AWB remains the control plane. It owns account authorization, work state,
audit history, runtime selection, collaboration policy, and governed skills.
Agent Session transcripts remain native to the CLI; AWB persists their account
ownership and execution settings separately.

See [Hermes runtime](hermes-runtime.md) for Hermes installation and policy
examples.

## Identity model

| Concept | Lifetime | Purpose |
|---|---|---|
| Runtime Host | machine/process | Executes configured runtimes and reports capabilities |
| Runtime identity | derived from RuntimeSpec | Addresses ticket, chat, mission, and automation execution |
| Agent Session | native CLI session id | Carries a pinned account/credential/config/backend binding |
| Hermes ChildRun | bounded child of one parent run | Performs temporary delegated or swarm work |

A ChildRun stays within its parent run. New executable selections use
RuntimeSpec; there is no Agent create/edit surface or Agent database row.

Every executable RuntimeSpec must have:

1. a `manager_agent_id` identifying its Runtime Host;
2. an explicit `cli` and an absolute `working_dir` on that host;
3. a `runtime_config` with explicit strategy and permission mode.

The execution payload derives `runtime.type` from the spec's `cli`. Runtime
identity keys are computed from CLI, working directory, and credential; they
are not Agent-template IDs. See [Tickets](tickets.md) and the shared
`common/runtime-spec.ts` contract.

There is no default runtime, default strategy, or fallback to an editor/plugin
session. A missing, unknown, unavailable, or invalid runtime fails with a
typed error instead of silently changing execution semantics.

### One routine prepares a runtime identity — and applies its credential

`AgentManagerCommandHandler.materializeRuntimeIdentity()` is the only place a
runtime identity is prepared on a host: registry entry, on-disk config (boot
rehydrate reads it), AWB apiKey + MCP config, per-identity cli-home, and the
CLI credential the spec selected, fetched from
`GET /api/agent-manager/managed-agents/:id/credential` (resolved through the
slot holding that identity — a started mission's runtime roster, a ticket
assignee, or a chat participant spec — never through an Agent row) and applied
into that cli-home by the CLI adapter. Calls for one identity run one at a time.

Runtime credentials remain an account/key/MCP-path tuple across restart. Boot
skips disk configs outside the saved manager account, and authenticated
`server_meta` discards foreign contexts instead of relabeling their keys. The
next dispatch materializes the runtime in its owning account. Unscoped legacy
keys are never copied into account-scoped files. Before dispatch and before
reusing a disk key, `GET /api/agent-manager/runtime-keys/validate` checks the
key's authenticated account, host, and runtime identity. A 401/403 or identity mismatch
causes provisioning and regeneration of full/compact MCP configs and the CLI
home. Persistent ticket/chat sessions with the old key restart on their next
dispatch. Transport errors and HTTP 5xx stop dispatch without rotating keys;
ticket dispatch reports a nack for retry. Deploy the server validation endpoint
before updating managers.

The materializer runs for `spawn_agent` / `restart_agent`, and the dispatcher calls it
whenever a ticket trigger, chat request, mention or mission step names a
runtime the host has no context for yet. Before 2026-10-22 the dispatcher
built a credential-less context of its own in that case while the server's
`spawn_agent` was still on its way, so the ticket CLI usually started with no
credential ("Not logged in", `is_error` ~1s into the first turn) even though
the same credential worked in Agent Sessions and missions.

Credentials are accepted by one rule shared with Agent Sessions
(`runtime-credential.ts` → `acceptRuntimeCredential`): provider must match the
CLI, whitespace inside single-line secrets is repaired, required fields must be
present. A selected credential that cannot be applied is **refused** — the
event does not run on the operator's login or the manager's identity instead.
A ticket gets one comment and a `runtime_credential_unavailable` nack (the
server retries with backoff, so fixing the credential is enough); a chat room
gets a message. A runtime that selects no credential runs on the operator
login as before.

Chat room broadcasts include all participants' runtime specs. Each manager
selects only specs whose `manager_agent_id` matches its paired Host, before
consulting its context cache or fetching credentials. Runtime identity hashes
omit the host, so a cached key alone is not a host-ownership check. A broadcast
with no eligible local participant only updates history. Cached contexts that
name a credential but have no applied provider are prepared again through the
same materializer before dispatch, including group Chat.

What the server does on its side:

- A team slot names no folder, so it is not an identity until a mission places
  it in a project folder. Mission start resolves every (slot, project) runtime,
  stores it in `orchestration_missions.runtime_roster`, and `spawn_agent`s each
  distinct identity, waiting for the host's ack before it briefs anyone; a
  reopen `restart_agent`s them. Editing a team slot sends nothing to any host.
- Ticket dispatch prepares its assignee the same way and waits for the host's
  ack before emitting `agent_trigger`. A host error (it refused the runtime)
  stops the dispatch with a `dispatch_failed` activity; offline or a timeout
  emits anyway, since the manager runs the same routine itself.
- Steady state stays silent: identities the host already reports as prepared
  the way the slot asks (`subscription` / `api_key` for a credential slot,
  `operator_home` for one without) are not re-provisioned.

## Account ownership

Work pages use `/sessions`, `/tickets`, `/projects`, and `/missions` without an
owner switch. The manager receives canonical `account_id` on work and session
requests. The Host, manager key and runtime keys must share the same nonempty
account. A manager cannot execute work or fetch account secrets for another
owner. An unowned Host is not a Global Host.

SSE starts with `server_meta.account_id`, resolved from the authenticated key.
The manager binds that owner before reconnect callbacks and work dispatch,
including when its saved config contains an obsolete account hint. Every work
frame carries `account_id`; conflicting or absent ownership is rejected before
logging or executing the payload. Durable retries re-check the same boundary.
Server and manager must be released together for this contract.

The owner UUID stays the same. Existing `apikey.<UUID>`,
`mcp-config.<UUID>[.compact].json`, managed runtime homes, credential session
homes, and native CLI history retain their paths. A local account hint cannot
override key ownership. Pairing and normal work use the authenticated Account.
Filesystem `workspace_folder`, RunWorkspace, CLI workspace trust, and Codex `workspace-write` retain their
working-directory meanings.

## Host topology

```text
AWB server (control plane)
  ├─ Account policy and RuntimeSpec
  ├─ events, permissions, audit, skills
  └─ Runtime Host API + SSE
             │
             ▼
awb-agent-manager (execution plane)
  ├─ capability heartbeat
  ├─ runtime identity isolation
  ├─ classic CLI adapters
  └─ Hermes ACP process owner
       ├─ one process per active runtime identity
       ├─ resumable session per AWB run
       └─ bounded ChildRuns
```

The historical package/API label `agent-manager` is therefore a compatibility
alias. New UI and documentation should say **Runtime Host**.

## Installation and pairing

```bash
npm i -g --ignore-scripts awb-agent-manager
awb-agent-manager setup
awb-agent-manager service install
```

`--ignore-scripts` 는 self-update 가 쓰는 것과 같은 플래그다. provenance 게이트는
**우리 tarball** 의 출처만 보증하고, 그 아래 전이 의존성은 설치 시점 레지스트리에서
새로 해석되므로 그중 하나가 postinstall 을 달고 있으면 CVE 없이도 이 호스트에서
임의 코드가 돈다. 발행 트리의 install-script 패키지는 0개이고
(`scripts/audit-published-deps.mjs` 가 매일 재확인), bin 링크는 lifecycle script 가
아니라 npm 코어 동작이라 이 플래그로 잃는 것이 없다.

The setup flow redeems a one-time pairing token created in **Hosts → Runtime
Hosts** (`/hosts`) and writes host configuration under `$AWB_AGENT_MANAGER_HOME` (or the
platform configuration directory).

Useful commands:

```bash
awb-agent-manager --version
awb-agent-manager --dry-run
awb-agent-manager service install --dry-run
awb-agent-manager service uninstall
```

## Runtime selection contract

Runtime ids currently registered by the host are `claude`, `deepseek`,
`codex`, `antigravity`, `pi`, `opencode`, and `hermes`. Only Hermes is owned through the
ACP process supervisor; the others keep their explicit CLI adapter path.

```json
{
  "strategy": "single",
  "permission_mode": "strict",
  "profile": "optional-runtime-profile",
  "max_children": 3,
  "max_iterations": 3,
  "extra": {}
}
```

- `strategy`: `single`, `delegated`, or `swarm`. Non-Hermes runtimes currently
  support only `single`.
- `permission_mode`: `strict`, `approve`, or `trusted`.
- `profile`: optional runtime-native model/profile name.
- `max_children` and `max_iterations`: bounded collaboration budgets.
- `extra`: runtime-specific policy such as child depth, concurrency, tools,
  and skills.

The server validates the same contract as the host. This prevents invalid
configurations from being stored and protects execution if old or manually
edited data reaches the host.

### Permission tier → CLI flags (ticket 5851e435)

`runtime_config.permission_mode` (Agent trust) is the **source of truth** for
execution privilege on every runtime, not just Hermes. The account
harness `permission_mode` is a second, older layer; the two are folded into one
effective policy by `resolveEffectivePermissionPolicy()`
(`apps/agent-manager/src/lib/permission-policy.ts`), which every dispatch entry
point shares — ticket, chat, mention, Action/QA run and orchestration all reach
the CLI through `SubagentManager.spawn` or `BaseSessionManager`, and both
resolve the policy the same way.

**Precedence**: Agent trust > harness > manager default (`trusted`).

- Agent trust set → it decides the tier. The harness can no longer lower it, so
  a `trusted` agent never loses its max-privilege flag (and therefore never
  falls back onto Claude's interactive account-trust dialog). Within the same
  tier the harness still picks the exact CLI mode string.
- Agent trust unset (legacy agent) → the harness string decides, exactly as
  before this ticket: unset/unrecognised/`bypassPermissions` → `trusted`,
  `plan` → `strict`, `acceptEdits`/`auto`/`default`/`dontAsk`/`manual` →
  `approve`.
- Agent trust **present but unrecognised** (corrupt config, hand-edited row, a
  newer server sending a tier this manager does not know) → fails **closed** to
  `strict` with `source: invalid_trust`, never to the harness or the `trusted`
  default. The server validates this field on write, so a value reaching the
  manager unrecognised already means a contract violation; raising privilege on
  it would be exactly backwards. The spawn itself is not refused — `strict` is
  already the defined minimum-privilege/deny path, so a one-character typo
  degrades the run instead of wedging the ticket.

| runtime | `trusted` | `approve` | `strict` |
| --- | --- | --- | --- |
| `claude`, `deepseek` | `--dangerously-skip-permissions` | `--permission-mode acceptEdits` | `--permission-mode plan` |
| `codex` | `--dangerously-bypass-approvals-and-sandbox` | `--sandbox workspace-write -c approval_policy="never"` | `--sandbox read-only -c approval_policy="never"` |
| `antigravity` | `--dangerously-skip-permissions` | flag omitted (approximated) | flag omitted (approximated) |
| `pi` | `--approve` | flag omitted (approximated) | flag omitted (approximated) |
| `opencode` | `--auto` (`run --auto`) | flag omitted (approximated) | flag omitted (approximated) |
| `hermes` | ACP permission requests auto-allowed | ACP request bridged to the AWB approval path in mission rooms (cancelled elsewhere) | ACP request cancelled |

Each runtime declares how faithfully it expresses a tier via
`permissionCapabilities()` (adapter side) and `RuntimeCapabilities.permission_tiers`
(reported to AWB on the instance heartbeat, so the gap is visible to an operator
and not only in a log line). The two come from the same constants and a
regression test enforces that they agree.

**`approve` is `native` only on Hermes, and is BLOCKED elsewhere.** The
requested meaning of `approve` is "raise an approval request to AWB", which is
implemented by `RuntimeSupervisor.#requestApproval` over ACP
`session/request_permission`. `claude --print` and `codex exec` expose no
equivalent hook, so they cannot raise any approval at all — a tool call needing
permission is simply denied without asking.

Labelling that honestly (`approve: 'approximated'`) is necessary but not
sufficient: running anyway would still silently turn the operator's "a human
approves" into "denied without asking". So `decideApproveDispatch()` **refuses
the spawn** whenever the effective tier is `approve` and the runtime reports
`native_approvals: false`. On the ticket path the dispatcher posts one
de-duplicated operator comment and pends the ticket
(`approve_requires_approval_bridge` is a durable blocker); on ticket-less paths
(chat, mention, Action/QA runs) `SubagentManager.spawn` and
`BaseSessionManager` refuse with the same reason.

This does not contradict "Pending only for a real human-approval gate" — it
*is* one: the runtime cannot ask, so a person must decide. The comment names the
three exits: set trust to `trusted` (grant), to `strict` (deny), or move the
agent to a `native_approvals` runtime. The admin runtime-config form warns about
the same combination before it is saved, using the reported
`permission_tiers`.

This is deliberately a loud stop rather than a quiet downgrade, including for
agents whose `approve` came from the `BackfillAgentRuntimeConfig` migration
default: each affected agent gets one explicit operator decision instead of a
silent change in what its trust level means.

**Mission rooms are the exception that has someone to ask** (docs/orchestration.md
→ "실행 승인"). The server stamps `approval_route: 'orchestration'` on
`chat_room_message` for mission and step rooms only. There the manager builds an
approval bridge (`orchestration-approval-bridge.ts`) and the spawn gate counts it
as an approval path for adapters that can relay prompts over stdio
(`supportsStdioPermissionPrompt()` — claude): the session gets
`--permission-prompt-tool stdio`, every `control_request` `can_use_tool` is posted
to `POST /api/agent/orchestration/approvals` and long-polled, and the answer goes
back as a `control_response` (allow with the tool input, optionally the CLI's
suggested rules pinned to `destination: 'session'`; or deny with the decider's
reason). Hermes takes the same bridge through a per-dispatch `requestApproval`.
While a prompt is pending the idle / maxTurns / unhealthy reapers leave the
session alone. Codex and the flag-less CLIs still have no prompt protocol, so an
`approve` slot on them is refused in missions too. Everywhere else (tickets,
plain chat, Action/QA runs) nothing changed.

`antigravity`/`pi`/`opencode` have no per-tier option at all, so `approve`/`strict` are
approximated by dropping their auto-approve flag (all run non-interactively, so
this restricts rather than hangs). `opencode` additionally has no per-dispatch
MCP attribution (no `-c`-style spawn override exists) — its per-agent
`opencode.json` carries static `awb`/`host` servers only, same posture as
pi's bridge.

A partially reported or unknown-valued `permission_tiers` is dropped whole by the
server rather than partially accepted — otherwise a missing tier is
indistinguishable from "unsupported". A manager that does not report the field
at all leaves it `undefined`; the server never invents a default, and the admin
UI shows no warning for a runtime it has no report for.

`permission_tiers` is carried end to end: agent-manager `RuntimeCapabilities` →
instance heartbeat → server `RuntimeCapabilityDescriptor` → the
`agent_manager_instance` stream payload → the client `RuntimeHealth` type → the
managed-agent runtime-config form.

Pending is never created for a CLI-internal permission/trust dialog. Claude's
account-trust preflight (ticket 48aeab6e) now blocks only when the
account harness explicitly asked for a non-bypass mode **and** Agent trust did
not override it to `trusted` — an agent whose trust alone is `approve`/`strict`
under an account that never configured a harness is not gated.

The effective policy and the spawned argv are written to the manager log on
every spawn. Argv redaction decides by **position, then schema** — never by the
shape of the token:

- A token immediately after a value-taking flag is a *value*, even if it starts
  with `-`. Deciding "starts with `-` ⇒ flag" is bypassed the moment a prompt
  begins with `--`, and `antigravity`/`pi` put the prompt straight into argv.
- In value position only a closed enum passes: `--permission-mode`,
  `--sandbox`, `--output-format`, `--input-format`, `--effort`, and
  `-c approval_policy="…"`. Anything not in the enum is reduced to `<Nch>`.
  `--model` is deliberately *not* loggable — a model id is free text a CLI
  validates itself, so it cannot be told apart from `sk-…` by format; the model
  is already carried by the separate Agent-context / model-chain log lines.
- Outside value position, only known flag names and an explicit literal
  allowlist (`exec`) render verbatim. An unrecognised `-…` token is treated as a
  value and masked.
- Secret-shaped tokens are replaced with `<redacted>` anywhere and do not even
  leak a length.

The effective-policy line is subject to the same rule. A rejected Agent trust
value is arbitrary input that may itself be a token, so it is never quoted back:
the log carries `len=<N> sha256=<8hex>` (correlation only, not a secrecy
guarantee) and the raw string is not kept on the policy object at all.

## Harness config

`harness_config` is an **account** setting (schema:
`apps/server/src/common/harness-config.ts`; set via `PATCH /api/accounts/:id`
or the MCP `update_account` tool). There is no board layer any more — the
account value is the whole harness. Ticket dispatch ships it on every
`agent_trigger`, with the account `language` instruction appended to
`system_prompt_append`. A null harness means "spawn exactly as before".

| key | how the manager applies it |
| --- | --- |
| `system_prompt_append` | Appended after the role prompt, never replacing it (`--append-system-prompt` on claude; folded into the prompt by codex/opencode, which have no such flag) |
| `allowed_tools` | Extra `--allowedTools` entries on top of the adapter's baseline allowlist (claude) |
| `disallowed_tools` | `--disallowedTools` (claude) |
| `model` | Model override; beats the spec's model at the spawn site, so every adapter with a model flag gets it |
| `fallback_models` | Manager-side retry chain (`[primary, ...fallback_models]`), not a CLI flag |
| `permission_mode` | The older permission layer under Agent trust — see "Permission tier → CLI flags" above |

Each adapter declares the keys it can express in `harnessKeys()`
(`apps/agent-manager/src/lib/cli-adapters/`); the rest are logged and skipped,
never a reason to refuse the spawn. Adding or renaming a key is a server ↔
agent-manager contract change — same PR on both sides.

## Credential env for agent runs

An operator can hand a stored secret to agents as process env — the case it
was built for is a Google OAuth client (`google_oauth` provider: `client_id`,
`client_secret`, optional `refresh_token`; the form fills them from the
Cloud Console JSON or an authorized-user JSON). Any non-CLI credential
(`github`, `gitlab`, `cloudflare`, `openai`, `google_oauth`, `git_http`, `npm`, `custom` with its own
key/value rows) can opt in with **Expose to agents as environment
variables** (`Credential.agent_env` + `env_prefix`).

Cloudflare stores an `api_token`; enabling exposure suggests the `CLOUDFLARE`
prefix, producing `CLOUDFLARE_API_TOKEN` for
[Wrangler](https://developers.cloudflare.com/workers/wrangler/system-environment-variables/).

- **Naming**: `<env_prefix>_<FIELD>` upper-cased — `GOOGLE` + `client_id` →
  `GOOGLE_CLIENT_ID`. An empty prefix uses the key as-is (Custom keys that are
  already env names). Rule: `apps/server/src/common/credential-agent-env.ts`;
  the client preview copies it and both tests pin the same examples.
- **Who gets it**: every run whose execution account can read the credential —
  its own account, or every account for a global one. Account credentials
  shadow globals for the same variable; a same-scope collision is reported,
  not resolved silently.
- **Refused at save** (400 with the reason): CLI login providers (those go
  through CLI settings into a cli-home), names starting `AWB_`, the CLI
  login/endpoint families (`ANTHROPIC_`, `CLAUDE_`, `CODEX_`, `OPENAI_`,
  `OPENCODE_`, `GEMINI_`, `GOOGLE_API_KEY`, …), process-loading names
  (`PATH`, `NODE_OPTIONS`, `LD_PRELOAD`, …), login identity (`USER`,
  `USERNAME`, `LOGNAME`) and git re-pointing (`GIT_CONFIG_*`, `GIT_DIR`, …).
- **Delivery**: values never ride an SSE payload. Every spawn site — one-shot
  subagent, persistent ticket/chat session, Agent Session — calls
  `GET /api/agent-manager/agent-env?account_id=` with the Host key
  (`agent-env-credentials.ts`). Auth matches the project git-credential route:
  both Host and runtime keys only get their owning account's values plus
  explicit Global values. Response: `{ env, sources, skipped }`,
  `Cache-Control: no-store`. The same answer carries the account's
  [session MCP servers](session-mcp-servers.md) for the calling host in
  `mcp_servers`.
- **Merge order**: right after the base env (next to the account
  `environment_config.env_vars`), below `AWB_API_KEY`, cli-home, the per-agent
  CLI credential and harness env — so it cannot shadow them. The manager also
  drops `AWB_*` and the adapter's own `authEnvKeys()`, which covers a CLI the
  server-side list has not caught up with.
- **Failure**: a lookup that fails for a passing reason (no answer within 5 s,
  a broken connection, 5xx, 408, 429) is tried three times in all, pausing 0.5 s
  and 1.5 s. A ticket run asks twice, for its folder and for its process; within
  5 s of such a failure the next lookup tries once. What still fails, and a refusal (401, 403), is logged with its kind
  only, never with the answer. Tickets, chat and missions then start without the
  env, and the agent sees the variable missing. An Agent Session says so on its
  page, and an auto run does not start
  ([로그인을 받지 못한 세션](agent-sessions.md#로그인을-받지-못한-세션)). An older
  server answers 404: nothing to add, not a failure. A credential that cannot be
  decrypted is listed in `skipped` and logged on both sides.
- **Timing**: a process keeps the env it started with. An edited credential
  reaches a persistent ticket/chat session or an Agent Session the next time
  that process starts. Hermes (one long-lived process per agent) is not
  covered.
- Note that client_id/client_secret alone cannot call a Google API — the agent
  has no browser for the consent screen. Store a `refresh_token` obtained once
  (or an authorized-user JSON) for headless use.

### npm registries (`npm`)

Same shape as git hosts: an exposed `npm` credential (`token`, optional
`registry`, default `https://registry.npmjs.org/`) comes back as
`npm_registries` and the manager sets npm's own per-registry auth for the
agent process — one env var, `npm_config_//<registry host+path>/:_authToken`,
which @npmcli/config reads without normalizing the `//…` key and ranks above
the user's `~/.npmrc` (`npm-registry-env.ts`). `npm_config_registry` is never
set. With a prefix it also exports `<PREFIX>_TOKEN` / `<PREFIX>_REGISTRY` for a
project `.npmrc` that reads `${NPM_TOKEN}`. Real-npm regression:
`apps/agent-manager/test/npm-registry-env.test.mjs`. (Publishing
awb-agent-manager itself does not use this — CI publishes through npm Trusted
Publishing, see `docs/runbooks/agent-manager-release.md`.)

### Git hosts (`git_http`)

git and git-lfs never read a token from env — they ask credential helpers. A
`git_http` credential (`url`, `username`, `token`; e.g. a self-hosted Forgejo
that a repo's `.lfsconfig` names as its LFS store) is therefore delivered as
`git_credentials` (origin + username + token) and turned into command-scope git
config by `git-host-env.ts`:

```
GIT_CONFIG_KEY_n   = credential.https://lfs.example.com.helper   GIT_CONFIG_VALUE_n   = ""
GIT_CONFIG_KEY_n+1 = credential.https://lfs.example.com.helper   GIT_CONFIG_VALUE_n+1 = !f() { … }; f
```

The empty entry resets the helper list **for that host only** — command scope
is read last, so without it the host's own helpers (Windows GCM would pop a
login, a stale `store`) answer first. The helper prints the username/token from
`AWB_GIT_CRED_<i>_*` vars, so the secret is never in config text. Indexes start
after any `GIT_CONFIG_COUNT` already inherited.

It reaches two places: the agent's process env (all spawn sites above) and the
manager's own provisioning git — clone, fetch, `worktree add` and the push
probe all run LFS smudge/pre-push. The dispatcher wraps those calls in
`withGitHostEnv()` and every provisioning git runner (`worktree-manager`,
`run-provisioner`, `repo-credential`) asks `gitProcessEnv()`, an
AsyncLocalStorage scope, so concurrent dispatches of different accounts never
see each other's hosts. Env vars (`<PREFIX>_URL/_USERNAME/_TOKEN`) are added
only when a prefix is set. Real-git regression: `apps/agent-manager/test/git-host-env.test.mjs`.

## Capability and health reporting

The Runtime Host heartbeat advertises each runtime's protocol, session mode,
MCP support, approval support, cancellation/steering support, usage reporting,
collaboration strategies, and skill-delivery modes. Scheduling must use this
live capability report; it must not infer availability from a runtime name.

For Hermes, a successful ACP `initialize` handshake is the health probe. A
`swarm` run is rejected if the probe is not healthy and is never downgraded.

## CLI versions and `update_cli`

The heartbeat carries three related fields:

| field | shape | what it is |
| --- | --- | --- |
| `cli_versions` | cliType → `--version` | the **active** install of each CLI (what a bare spawn would run) |
| `cli_latest_versions` | cliType → npm `latest` | what the registry publishes, so the UI knows whether an update exists |
| `cli_installs` | array of rows | **every** install of every adapter CLI on this host |

A CLI whose version could not be read has no key at all — "not installed / probe
failed" must not be confusable with "installed, version unknown". Managers
predating a field omit it, and the UI degrades.

### The unit is an install, not a CLI

One host can legitimately carry several installs of the same CLI. ragnar runs
claude twice for its vLLM backend: `~/.local` prefix and the nvm prefix, with a
claude-backend runtime profile's `claude_executable` selecting which one an agent
uses. So "update claude on this host" is ambiguous — `update_cli` takes
`args.bin` (an absolute path) and updates exactly that install. Omitting `bin`
targets the currently-resolved one.

`args.bin` arrives over SSE, so the manager **never spawns it directly**: it is
matched against the manager's own enumeration (`listCliInstalls`) first, and a
path that is not a known install of that CLI is rejected. Without that check the
command would be an arbitrary-execution channel onto the host.

### How an install gets updated

The CLI's own updater is *not* the primary path, because it does not update
itself — it updates whatever npm prefix is first on PATH. Measured on ragnar:
running `claude update` through `~/.local/bin/claude` (2.1.273) installed 2.1.281
into the **nvm** prefix and exited 0. AWB reported success three times in a row
while every agent kept running the old build, and an install the operator had
deliberately pinned got moved.

So `cli-install-method.ts` reads the method off the install layout (via the
binary's realpath) and drives that method directly:

| layout evidence | method | command |
| --- | --- | --- |
| `<prefix>/lib/node_modules/<pkg>` (POSIX) or `<prefix>/node_modules/<pkg>` (Windows) | `npm-prefix` | `npm --prefix <prefix> install -g <pkg>@latest` |
| `…/.bun/install/global/node_modules/<pkg>` | `bun` | `bun add -g <pkg>@latest` |
| `…/.volta/…` | `volta` | `volta install <pkg>@latest` |
| `…/pnpm/global/…` | `pnpm` | `pnpm add -g <pkg>@latest` |
| `/snap/…` | `snap` | *not run* — reports `sudo snap refresh <name>` |
| `…/Cellar/…`, `…/linuxbrew/…` | `homebrew` | *not run* — reports `brew upgrade <name>` |
| prefix found but not writable | `npm-prefix` + `needsElevation` | *not run* — reports `sudo npm --prefix … install -g …` |
| single executable outside any `node_modules` (native installer, curl script) | `native` | the adapter's `cliUpdate()` |
| anything else | `unknown` | the adapter's `cliUpdate()` |

The package name comes from the path (`…/node_modules/@scope/name/…`), not from
`CliAdapter.updatePackage()`. The path is ground truth *for this install*, and it
makes CLIs whose adapter declares no package (gemini, pi) updatable anyway.
`updatePackage()` remains the source for the npm-registry `latest` lookup.

Order of attempts:

1. If the layout proves a method, run it. It targets one install and cannot
   disturb another.
2. If that command fails (network, unexpected EACCES), fall back to the
   adapter's `cliUpdate()`. If it *succeeds* there is no fallback — an
   `npm install -g <pkg>@latest` that left the version alone means already
   current.
3. If the layout proves nothing, run `cliUpdate()`.
4. **snap / Homebrew / write-protected prefixes run nothing at all.** A
   self-updater there does not replace the binary in place; it creates a *new*
   install in the PATH npm prefix — the ragnar failure mode, plus collateral
   damage. The ack carries the exact command the operator should run instead,
   and it is an `error` ack, not a cheerful `ok`.

### Telling "already current" apart from "could not update"

An unchanged version means one of two things. `cli_latest_versions` is what
separates them, so the manager passes the CLI's latest into `runCliUpdate`:

- version moved → ok
- unchanged **and** installed ≥ latest → ok, "already current (npm latest X)"
- unchanged **and** installed < latest → **error**, naming the attempts and the
  manual command
- unchanged and latest unknown → ok if the updater exited 0, but the ack says so
  ("latest version unknown, so this is the updater's word"). Trusting that exit
  code unconditionally is exactly what hid the ragnar regression.

Other installs of the same CLI are reported in the ack as **information, not
failure** — several installs is a supported configuration, and only the operator
knows whether the other one is meant to stay where it is.

### Why the Update button can be disabled

Pairing `cli_versions` with `cli_latest_versions` lets the UI lock the Update
button per install. The judgement is **ternary**, not boolean
(`utils/cliVersions.ts` → `cliUpdateState`):

| state | condition | button |
| --- | --- | --- |
| `up-to-date` | installed ≥ latest | disabled, labelled `최신` |
| `outdated` | installed < latest | enabled, shows `→ <latest>` |
| `unknown` | either side missing or not semver | **enabled** |

A CLI whose latest could not be read has **no key** — and a missing key means
"unknown", never "up to date". Locking on unknown would strand a host whose npm
lookup failed with no way to upgrade at all.

### The latest version belongs to the install, not the CLI

`cli_latest_versions` comes from the npm registry, so it is only a valid
baseline for installs that *came from* npm (`npm-prefix` / `bun` / `volta` /
`pnpm` — the package name was read out of their `node_modules` path). Each row
in `cli_installs` therefore carries its own `latest_version`, and it is `null`
for any other channel.

Measured on rolf: `/snap/bin/codex` is published by a third party (`jcat`), not
OpenAI, and that channel's newest build is 0.114.0 from 2026-03-14. The npm
`@openai/codex` on the same host is 0.156.1 — a number from a completely
different distribution channel. Comparing the snap against it made
`sudo snap refresh codex` — which correctly succeeded with nothing to do — get
reported as a failure, and pinned "→ 0.156.1" on that row forever.

`null` here means **unknown**, never "up to date": the button stays enabled and
`runCliUpdate` falls back to trusting the updater's exit code (and says so in
the ack). `undefined` is different again — it means the manager predates the
field, and the UI falls back to the per-CLI value.

Latest versions are refreshed shortly after boot (never blocking boot — it is a
registry round trip), every `CLI_LATEST_REFRESH_MS` (3h), and once more right
after `update_cli` so the button collapses immediately.

The manager process is not restarted; already-running CLIs keep their old binary
until they are respawned.

`cli_versions`, `cli_latest_versions` and `cli_installs` are all part of the
server ↔ agent-manager heartbeat contract (`instance-registry.service.ts`,
`agent-manager.controller.ts`) — change them in one PR on both sides.

## Privilege escalation (sudo)

Two surfaces need root on a Runtime Host: a CLI install under a root-owned npm
prefix or snap (`update_cli`), and the occasional package install an agent asks
for during a session or chat. Both use the same primitive: a one-shot ticket made
from a password the operator types, or from the one the owner saved for that host in
the password manager ([host admin passwords](site-access-security.md#호스트-관리자-비밀번호-sudo)).
A typed password is never stored.

### The one-shot sudo ticket

```
browser ──(HTTPS, admin session)──▶ server   password → ticket (memory, TTL 120s, single use)
  or the saved password ──────────▶ server   same ticket; the use is logged first
server  ──(SSE: ticket id only)───▶ manager
manager ──(HTTPS, X-Agent-Key)────▶ GET /api/agent/sudo-ticket/:id
                                   ◀── password once, then deleted server-side
manager: sudo -S -k -p <mark> -- <argv>      password on stdin, when sudo asks
```

Same shape as `GET /api/agent/sessions/credential/:id`, and for the same reason:
a secret must not ride an SSE payload that flows through the event registry, the
command ledger, and the activity log. The SSE carries a ticket id, which is
worthless on its own.

`SudoTicketService` invariants: memory only (the encrypted password manager is the
only place that keeps a password), single use, TTL 120s, bound to the minting
instance/agent/scope, and a consume attempt by the wrong manager **burns** the
ticket — at that point the id has leaked, so keeping it alive for the legitimate
manager is the worse option.

`GET /api/agent/sudo-ticket/:id` refuses callers without an identity. Other
manager endpoints (`/command/ack`) skip their ownership check when
`AGENT_DEV_MODE` leaves the guard without one; this endpoint hands out a root
password, so "we don't know who is collecting this, but here you go" does not
apply. The cost is that sudo tickets don't work under `AGENT_DEV_MODE=true`.

### What may be run as root

**Never a command string from the wire.** Two independent paths supply argv, and
both are server- or manager-authored:

- `update_cli` → `cli-install-method.ts`'s `elevatedArgv`, built by the manager
  from the install's own layout. Homebrew deliberately has none: brew refuses to
  run as root and doing it anyway wrecks the install tree's ownership.
- `run_privileged_command` → the manager re-fetches the **canonical approved
  argv** from `GET /api/agent/privileged-command/:id`. The dispatch payload
  carries `request_id` and `sudo_ticket` and no command at all, so what the
  operator read and approved cannot drift from what runs.

`sudo-runner.ts` passes the password on **stdin only** (argv and env are readable
from `/proc` by any process on the host) and zeroes the buffer after writing.
`-k` is not negotiable: a live sudo timestamp cache lets a *wrong* password
succeed, which would make "is this password correct?" unanswerable. Failures are
classified four ways — `bad_password` / `not_permitted` / `no_sudo` /
`command_failed` — because the operator's next move differs for each.

The password is written only when sudo asks for it. `-p` carries a random mark, and
the runner waits for that mark on stderr. Under a NOPASSWD rule sudo asks nothing, so
a password written ahead of time lands on the command's own stdin, where `cat` prints
it and `tee` saves it (measured with sudo 1.9.15 and sudo-rs 0.2.13). If nothing asks
within 45 s the runner closes stdin. The mark also tells a refusal apart from the
command's own output: a **second** prompt means the password was wrong, whatever
language sudo speaks. sudo-rs (Ubuntu 25.10 and later) words its refusal differently
from sudo 1.9, so managers up to 1.6.402 report it as `command_failed`; the server
still recognises it (`sudoStateOf`).

### Session / chat: the owner decides, per host or per command

An agent holding a sudo password or a NOPASSWD entry is root, and one prompt injection
becomes a root compromise. So a command waits for approval by default, and the
password itself never reaches the agent on this path:

1. The agent calls `request_privileged_command({ command, args, cwd?, reason })`. The
   command runs on the host its API key is bound to, where the session runs
   (`resolveLiveManagerInstance`).
2. **When the owner has allowed agents on that host to use its saved password**
   (password manager → Agent access), the request is approved at once. The whole
   command line is logged before the password leaves. The call waits up to 20 s and
   returns the result, so a quick command needs no second call. `HostSudoService`
   checks the caller's key and the permission in the database every time.
3. **Otherwise** the call returns `pending` and says why: nothing is saved, agents are
   not allowed, or sudo refused the saved password. An operator reads the exact argv
   and the stated reason on the Runtime Hosts page, then denies it, or approves it with
   the saved password or a typed one. A request from a native session shows that
   session's title and links to it (`SessionDirectoryService.callingSession`).
4. Approval mints a ticket scoped to that request and dispatches
   `run_privileged_command`.
5. The manager claims the canonical argv, pulls the password once, runs it, and
   posts the result back.
6. The agent collects it with `get_privileged_command_result` (short long-poll;
   call again while `pending` or `running`).

**Denial is the default** — an undecided request expires unexecuted. Each agent
is capped at `MAX_PENDING_PER_AGENT` outstanding requests so one agent cannot
bury the operator in approvals until a habitual click gets through. The
approval service never sees the password; it lives only in the sudo ticket. A saved
password that sudo refused is not used again until the owner changes it.

The cheaper fix is usually not sudo at all: hand the operator's account
ownership of the prefix (`chown -R you /usr/local/lib/node_modules`) and the
password stops crossing the network entirely.

## Process and session ownership

- Hermes has exactly one isolated ACP process per durable AWB Agent.
- Each AWB run maps to one Hermes session with an Agent id and lease id.
- Restore requires the same Agent and lease.
- Cancel interrupts work but retains the recovery mapping.
- Close removes the mapping. ACP implementations without the optional
  `session/close` extension are supported.
- Stop/restart removes the process owner and on-disk ownership marker.
- Startup cleanup terminates orphaned processes owned by a dead Runtime Host.

## Terminals (PTY)

`terminal-runner.ts` owns this host's PTY table — one `@lydell/node-pty` process per
terminal, driven by `terminal_request` SSE and relayed back as base64 output chunks.
It is independent of every session manager above: a terminal has **no AWB Agent
identity, no prompt wrapping and no record** — the process is the terminal, and when
it exits the terminal is gone. `terminal-shells.ts` reports the shells this machine
can actually launch; an empty list is how a host without PTY support tells the server
"do not offer terminals here" (the module is an optional dependency, so a failed
install degrades to that instead of breaking the manager). Details: `docs/terminals.md`.

## Chat working folders

`chat-workdirs.ts` owns `<AWB_AGENT_MANAGER_HOME>/chat-workdirs`, advertised on
every heartbeat as `chat_workdir_root` (server ↔ manager contract — change both
in the same PR). New Chat fills `<root>/<label or cli>` when a chat agent is
declared without a folder, and `#resolveRuntimeContext` creates that folder on
dispatch — only paths strictly inside the root, never a user-chosen folder.
Details: `docs/chat.md` → "Agent participants and their working folder".

## CLI Memory

`cli-memory-runner.ts` reads and writes the memory files of the LLM CLIs on this host
(`CLAUDE.md`, rules, Claude auto memory, Codex `AGENTS.md`/`memories/`, Hermes
`MEMORY.md`/`USER.md` …), driven by `cli_memory_request` SSE RPCs. Where each CLI keeps
its memory is declared by the CLI module's `memory` slice (`clis/<id>/memory.ts`); the
runner only writes declared files or new `.md` files directly inside declared
directories, checks `base_hash` against concurrent CLI edits, backs every change up
under `memory-backups/`, and replaces files atomically (through symlinks, never
replacing the link). It scans the operator home plus credential session homes, because
those homes do not share global instructions. Support is advertised with the
`cli_memory` manager capability. Details: `docs/cli-memory.md`.

The same runner answers `inventory` for memory AWB owns (`docs/memory.md`): the files in the
auto-memory directories of the folders the server names, with files that hold a password,
token or key reported by path only — their text never leaves the host. It is advertised
separately as `cli_memory_inventory`; the server sends nothing to a manager without it.

## Security boundaries

- API keys and credentials remain scoped to the managed Agent.
- A terminal runs as the Runtime Host's own user and does **not** receive the
  manager API key — it is the operator's shell, not an agent's. `terminals.use` is
  admin-only by default for the same reason.
- Hermes stdout is reserved for ACP JSON-RPC; diagnostics use stderr.
- MCP requests include Agent id, AWB run id, client type, and strategy.
- Skill files are materialized privately after digest verification.
- ChildRun metadata and summaries are bounded and secret-sanitized.
- ChildRuns cannot perform terminal ticket transitions (`move_ticket` and the
  other status-changing tools) or skill publication.

## Durable send outbox

Chat replies, silent-exit audit comments, and dispatch/command acknowledgements
that fail while AWB is temporarily unreachable are persisted to
`$AWB_AGENT_MANAGER_HOME/outbox.json`. The Runtime Host rehydrates this FIFO
queue at startup and retries it when SSE reconnects, with a 60-second periodic
backstop for isolated REST failures.

Only retryable transport failures and HTTP 5xx, 408, or 429 responses enter the
queue. Other 4xx responses are permanent failures. Time-sensitive progress,
output-liveness, and filesystem-response traffic is never buffered.

| Kind | Source | TTL |
|---|---|---|
| `chat_message` | Real `postChatRoomMessage` replies; progress heartbeats excluded | 24h |
| `silent_exit_comment` | `postSilentExitSystemComment` | 24h |
| `dispatch_ack` | `postDispatchAck`, deduplicated by `trigger_id` server-side | 15min |
| `command_ack` | `postCommandAck` | 1h |

Delivery is at-least-once and FIFO. A flush stops at the first retryable
failure, entries are persisted after every queue mutation, and the queue is
capped at 500 entries by dropping the oldest. A corrupt outbox is discarded
without blocking Runtime Host startup. Replay calls transport-only `*Raw`
senders so a failed replay cannot enqueue a duplicate copy of itself.

## Self-update policy

self-update 는 npm-global 설치 모드에서만 동작한다. 아래는 현재 구현된 동작과, 그
위에서 확정된 운영 정책이다. 정책의 근거와 위험 분석 전문은 티켓
`c9a06971-ac78-4332-95d1-fddd30b14c2d` 의 decision 코멘트에 있다.

### 현행 동작 (구현됨)

| 단계 | 동작 | 근거 |
|---|---|---|
| 감지 | `UpdateChecker` 가 5분마다 `npm view awb-agent-manager@<channel> version` 을 읽어 `update_available` 을 **광고만** 한다. npm 의 전역 폴더(`npm root -g`)는 첫 확인이 비동기로 묻고, 답을 얻을 때까지 **매 주기 다시 묻는다** — 부팅 때 한 번 늦었다고 확인이 꺼진 채로 남지 않는다. 그동안 하트비트의 `install_mode` 는 `null`(아직 모름)이고, `unknown` 은 npm 이 정말 없을 때만 쓴다 | `self-update.ts` → `#ensureNpm()`, `#tickNpmGlobal()` |
| npm 이 늦을 때 | 답을 60초 기다리고, 늦으면 180초로 **한 번 더** 묻는다. "없다"(`ENOENT` · PATH 에 없음)와 "늦다"와 "오류로 답했다"를 구분하며, 없으면 다시 묻지 않는다. 새 빌드를 띄워 보는 검사도 같은 방식(60초 → 180초)이라, 바쁜 장비에서 멀쩡한 빌드를 되돌리지 않는다. 설치 뒤에 볼 폴더는 설치 **전에** 확보한다. 설치 상한은 10분 | `npm-call.ts` → `callNpm()`, `npmGlobalRoot()`, `probeInstalledEntrypoint()` |
| 결과 알림 | 끝나지 못한 이유를 ack 의 `code`(`npm_slow` · `npm_missing` · `npm_failed` · `in_flight` · `rolled_back` · `up_to_date` · `restarting`)와 문장(`detail`)으로 보낸다. 서버는 `update_manager` 의 결과를 45분 기억하고(다른 명령은 10분), 화면은 결과가 나올 때까지 따라가 그 호스트 칸에 이유와 할 일을 남긴다. 재시작한 호스트가 **새 버전으로 돌아와야** 성공으로 본다. 최신 버전을 확인하지 못한 호스트에서도 버튼("업데이트 시도")은 누를 수 있다 — 매니저가 그때 npm 을 다시 확인한다. 코드를 보내지 않는 예전 매니저의 문장도 읽는다 | `SelfUpdateCode`, `command-ledger.service.ts`, 클라이언트 `managerUpdateRun.ts` |
| 개시 | **설치를 스스로 시작하지 않는다.** 외부 트리거(관리자 UI 의 `update_manager` 명령 또는 `SIGUSR1`)가 있어야 한다. 신호는 매니저 프로세스에만 보낸다 — systemd 에서는 `systemctl --user kill --kill-whom=main -s SIGUSR1 awb-agent-manager`. `--kill-whom=main` 이 없으면 유닛의 모든 프로세스가 신호를 받아 세션의 Claude Code·셸·빌드가 죽고, 매니저가 띄운 `npm` 도 맞아 업데이트가 건너뛰어진다(rolf 2026-12-10) | `agent-manager-commands.ts`, `main.ts`, `supervisor.ts` → `restartHint()` |
| 공급망 검증 | 대상 버전의 SLSA provenance 를 확인하고 증명이 없으면 **설치를 거부한다**(fail-closed) | `self-update.ts` → `parseProvenanceView()` |
| 진행 중 작업 | **기다리지 않는다.** 계획된 재시작(업데이트·재기동·`restart_manager`)은 떠나기 직전에 끊길 작업을 `restart-resume.json` 에 저장하고 바로 재시작한다. 새 프로세스가 SSE 에 붙으면 AWB 에 넘기고(`POST /api/agent-manager/restart-resume`) 지운다 — 아래 "재시작으로 끊긴 작업" | `self-update.ts` → `setPlannedRestartHook()`, `restart-resume.ts` |
| 재기동 | Windows: 분리된 임시 헬퍼가 매니저 종료를 기다렸다가 `npm i -g` 후 재기동한다. 재기동은 **이 홈의 서비스**(예약 작업 · launchd 작업)가 있으면 그 서비스로(`schtasks /Run` · `launchctl kickstart`), 없을 때만 분리 자식(`--force`)으로 띄운다. systemd 는 exit 1 → `Restart=on-failure`. 아래 "한 장비의 여러 매니저" | `NPM_GLOBAL_UPDATER_SOURCE`, `reExecManager()`, `service-supervision.ts` |
| 실행본 ≠ 설치본 | "현재 버전" 은 **부팅 때 잡은 실행 버전**(`setRunningVersion`)이다. 프로세스 밖에서 `npm i -g` 가 돌아 디스크(`dist/package.json`)만 새 버전이면 하트비트가 `installed_version` + `restart_required` 를 광고하고, `update_manager` 는 설치를 건너뛰고 **재기동만** 한다(디스크 빌드 기동 probe → 부팅 검증 arm → 끊길 작업 저장 → re-exec). 레지스트리가 실행 버전보다 새 것이 없으면 `upToDate` 로 ok ack | `self-update.ts` → `runNpmGlobalSelfUpdate()`, `UpdateChecker.status()` |
| 직접 실행 보호 | 락 소유자가 systemd 감독 아래 있거나 contender 가 AWB 세션(`AWB_SESSION_ID`) 안이면 `--force` 는 소유자를 죽이지 않는다: 이 빌드가 더 새로우면 SIGUSR2 로 재기동을 **넘기고** exit 0(`EAGENTHANDOFF`), 아니면 거부 exit 2(`EAGENTSUPERVISED`). 단 handoff 는 **SIGUSR2 가 있는 플랫폼 전용**이다 — win32 에는 그 시그널이 없어 `process.kill` 이 던지므로, 그 플랫폼에서는 더 새 빌드여도 handoff 를 내지 않고 거부한다(거부 사유가 관리자 UI Restart / `restart_manager` 를 안내한다). 예전에는 시그널 실패를 삼킨 채 `EAGENTHANDOFF` → exit 0 을 내서 일어나지 않은 재기동을 성공으로 보고했다. 판정이 보는 플랫폼의 테스트 seam 은 `AWB_AGENT_MANAGER_PLATFORM` 이다. `AWB_AGENT_MANAGER_TAKEOVER=1` 일 때만 예전 takeover. 감독 판정은 **부모 프로세스**(`systemd --user`)로 한다 — INVOCATION_ID 는 데스크톱 앱의 자식 셸까지 물려받아 근거가 못 된다(테스트 seam `AWB_AGENT_MANAGER_SUPERVISOR`) | `agent-lockfile.ts` → `decideForceTakeover()`, `supervisor.ts` |

### 한 장비의 여러 매니저 (2026-11-09)

한 장비에 매니저를 여러 개(홈마다 하나, 서로 다른 AWB) 띄울 수 있다. 이들은 `npm i -g` 로 깔린
**패키지 디렉터리 하나**를 나눠 쓰므로, 업데이트 상태도 그 설치본 하나에 묶는다
(`host-shared.ts`). PC.VX(Windows, kakaovx + parnmanas) 실측에서 고친 것들이다.

| 무엇 | 동작 | 근거 |
|---|---|---|
| 공유 디렉터리 | 매니저 홈들의 부모에 `awb-agent-manager-host/`. 홈 이름이 `awb-agent-manager[-<이름>]` 일 때만 생긴다(테스트 임시 홈끼리 핀을 나누지 않게). 관례 밖이면 `AWB_AGENT_MANAGER_HOST_DIR` 로 지정. 부팅 로그 첫머리에 공유 여부가 찍힌다 | `hostDirForHome()`, `describeHostSharing()` |
| 설치는 한 번에 하나 | 같은 설치본에 대한 `npm install -g`·프로브·되돌리기를 장비 잠금(`locks/manager-install-*.lock`) 안에서 한다. Windows 는 매니저가 내려가기 **전에** 헬퍼 pid 이름으로 잠금을 잡아 둔다 — 그 틈에 예약 작업이 반쯤 바뀐 빌드로 매니저를 띄워 부팅 검증이 "부팅 2회" 로 세어지고 멀쩡한 v1.6.338 이 되돌려졌다(11-05). 잠금이 살아 있는 동안 부팅하는 매니저는 exit 75 로 물러나고 서비스가 다시 띄운다 | `lockSharedInstall()`, 헬퍼 `acquireLock`, `main.ts` |
| 따라가기 | 다른 매니저가 **설치하고 부팅 검증까지 끝낸** 빌드가 디스크에 있으면 재시작해 싣는다(30초 주기, 디스크 진입점 probe 뒤, 버전당 2회까지). 설치 중·검증 중이면 기다리고, 사람이 셸에서 깐 빌드·`off`·다른 버전 고정 채널은 따라가지 않는다(예전처럼 "Restart to apply"). 따라간 재시작은 부팅 검증을 걸지 않는다 — 따라간 쪽 사정으로 공유 디스크를 되돌리면 멀쩡한 쪽까지 끌어내린다 | `shared-install-follow.ts`, `UpdateChecker.followSharedInstallNow()` |
| 검증 표시 · 핀 공유 | 설치한 쪽이 `installs/<패키지 해시>/boot-verify.json` 에 `verifying` 을 남기고, 그 빌드로 하트비트를 성공한 매니저가 `verified` 로 바꾼다. 되돌린 버전의 핀은 자기 홈과 `installs/<해시>/self-update-pin.json` 양쪽에 쓰고, 핀 판정은 둘 중 최근 것을 본다. 이미 다른 매니저가 검증한 빌드로 `update_manager` 가 재기동만 할 때는 검증을 다시 걸지 않는다 | `writeHostVerify()`, `readEffectiveUpdatePin()` |
| 서비스 이름 | 기본 홈은 예전 이름(`awb-agent-manager` · `com.awb.agent-manager`) 그대로, 다른 홈은 홈 이름에서 딴 접미사(`awb-agent-manager-parnmanas`). 예전엔 이름이 하나라 두 번째 `service install` 이 첫 작업을 덮었고, 재기동이 **다른 홈의 작업**을 깨워 정작 자기는 돌아오지 못했다(10-31 약 50시간 다운). Windows launcher 도 이제 `AWB_AGENT_MANAGER_HOME` 을 싣는다. 재기동 전에 작업 정의가 이 홈의 launcher 를 띄우는지 확인한다 | `serviceNameForHome()`, `taskXmlBelongsToHome()` |
| 서비스로 재기동 | 업데이트·`restart_manager`·되돌리기 모두 이 홈의 서비스가 있으면 헬퍼가 이 pid 종료를 기다렸다가 서비스 명령으로 띄운다. Windows 의 자기 종료는 `process.emit('SIGTERM')` 으로 정리 처리기를 태워 exit 0 — `process.kill(self)` 는 처리기 없는 TerminateProcess(exit 1)라 RestartOnFailure 가 설치 도중 매니저를 띄웠다 | `reExecManager()`, `terminateSelfGracefully()` |
| 서비스 밖 프로세스 | 예전 빌드의 재기동이 분리 자식으로 띄운 매니저는 서비스 밖이라, 서비스가 따로 띄운 프로세스가 락에 막혀 exit 2 를 반복했다(MacBook 10초마다 · PC.VX 1분마다, 하루 수천 건의 서버 오류 로그). 부팅 2분 뒤 "이 홈의 서비스가 있고 그 프로세스가 내가 아님" 이 **확인되면** 서비스로 한 번 넘긴다(6시간에 한 번) | `service-handback.ts` |
| 셸 인용 | Windows 에서 절대 경로 실행 파일은 셸을 거치지 않는다 — `C:\Program Files\nodejs\node.exe` 가 cmd.exe 에서 끊겨 디스크 빌드 probe 가 늘 "배치 파일이 아닙니다" 로 실패했다(PC.VX 10-31) | `useShellFor()` |
| CLI · ACP | CLI 설치본 업데이트와 ACP 어댑터 설치를 같은 장비 잠금으로 직렬화하고, 끝나면 `stamps/` 에 알린다 — 다른 매니저는 30초 안에 설치본·모델·어댑터를 다시 읽는다(예전엔 3시간). 운영자가 올리는 ACP 어댑터는 이제 `awb-agent-manager-host/acp-adapters` 하나에 설치하고, 예전 홈별 설치본도 후보로 본다(더 새 것) | `main.ts` `withCliUpdateLock`, `HostStampWatcher`, `bundled-acp.ts` |

고친 빌드로 처음 올라가는 업데이트는 **옛 빌드의** 경로로 설치·재기동한다. 그래서 그 한 번은
예전과 같이 서비스 밖에서 뜰 수 있다 — 위 "서비스 밖 프로세스" 가 2분 뒤 서비스로 넘긴다. 같은
이유로 옛 빌드를 돌리는 매니저는 따라가기를 하지 않는다(디스크가 바뀌면 "Restart to apply").

### 재시작으로 끊긴 작업 (2026-10-22)

예전에는 진행 중인 chat/action/QA/ticket/Agent Session 이 있으면 설치를 최대 10분 미뤘다
(drain). 카운터가 트리거를 건 세션 자신까지 세서 바쁜 호스트는 매번 10분을 기다렸고, 결국
남은 작업을 죽이고 강행했다 — 기다림은 아무것도 지키지 못했다. 이제는 바로 재시작하고, 끊긴
작업을 재시작 뒤에 잇는다.

| 단계 | 동작 | 근거 |
|---|---|---|
| 저장 | 재시작 경로가 떠나기 직전 **동기로** 저장한다: 턴 중이거나 그 안에서 승인·답을 기다리는 Agent Session(`interruptedTurns()`), 턴 중인 persistent 티켓 세션과 실행 중인 one-shot 티켓(`inFlightTickets()`). 턴 사이에 쉬는 세션은 넣지 않는다(다시 깨우면 턴이 겹친다). SIGTERM 핸들러가 아니라 재시작 경로에서 쓰는 이유: Windows 에서 자기 자신에게 보낸 SIGTERM 은 핸들러 없이 프로세스를 끝낸다 | `self-update.ts` → `runPlannedRestartHook()`, `main.ts` |
| 보존 | 아직 넘기지 못한 기록은 **합친다**(덮지 않는다) — 새 빌드가 연결 전에 부팅 검증에 실패해 다시 재시작해도 이전 프로세스가 저장한 작업이 남는다. 6시간이 지난 기록은 버린다 | `restart-resume.ts` → `writeRestartResume()`/`readRestartResume()` |
| 전달 | 첫 SSE 연결에서 보낸다. 2xx·4xx(다시 보내도 소용없다)면 지우고, 닿지 못하거나 5xx 면 다음 연결에 다시 보낸다 | `deliverRestartResume()`, `rest.ts` → `postRestartResume()` |
| 티켓 | 서버가 **이 호스트의** 티켓만 `resumeTicket(id, 'manager_restart')` 로 다시 보낸다(다른 호스트·없는 티켓은 건너뛴다) | `TicketDispatchService.resumeAfterHostRestart()` |
| 세션 | 그 호스트의 operator(없으면 가장 최근에 대화한 operator)에게 `중단됨` 보고 → operator 가 `resume_interrupted_session` 으로 고정 재개 문구를 보낸다 | `docs/voice-operator.md` → "재시작으로 끊긴 작업" |

`restart_agent` 의 재전송(`POST /api/agent-manager/managed-agents/:id/resume-triggers`)도 같은
`resumeAfterHostRestart()` 를 탄다. 이 라우트는 P4c-4 에서 Agent 테이블과 함께 지워진 뒤 매니저만
계속 불러 404 였다(재시작한 런타임의 티켓이 supervisor 를 기다렸다).

채팅방의 끊긴 답(미션 step 포함)은 아직 잇지 않는다 — 그 방에 다시 말을 걸어야 한다.

### 확정된 정책

- **기본 정책은 당분간 `manual` 유지, 목표는 `scheduled`(예약 승인형).** 완전 자동을
  지금 켜지 않는 근거는 취향이 아니라 아래 "알려진 사각지대" 3건이다. 셋이 모두 닫힌
  뒤에 기본값 전환을 별도로 판단한다.
- **`scheduled` 는 창이 오면 설치하는 것이 아니라, 창이 오면 승인을 요청하는 것이다.**
  유지보수 창은 *언제 물어볼지*를 정하지 *언제 무인 실행할지*를 정하지 않는다. 승인 없이
  창 안에서 개시하는 방식은 `auto` 이며, 그쪽이 티켓이 말한 "완전 자동"이다. 상세는 아래
  "승인 게이트" 참조.
- **진행 중 작업은 갱신을 미루지 않는다(2026-10-22).** 예전 10분 drain 상한은 바쁜 호스트를
  매번 10분 기다리게 한 뒤 결국 작업을 죽였다. 끊긴 작업은 위 "재시작으로 끊긴 작업" 으로 잇는다.
- **롤백은 "다운그레이드"가 아니라 "부팅 검증 후 이전 버전 재설치"로 정의한다.** 판정
  기준은 재기동 후 하트비트 1회 성공이며, 되돌린 버전에도 provenance 게이트를 그대로
  적용한다(이전 버전이라고 예외를 두지 않는다).
- **재시도는 bounded 여야 한다.** 무한 재시도와 "같은 불량 버전 재설치 루프"를 둘 다
  금지한다. 실패 지점별 상한은 아래 "재시도·핀 정책" 참조.
- **정책 스위치는 호스트 로컬 환경변수로 둔다.** 서버 푸시 방식은 SSE contract 변경을
  요구하는데 그만한 이득이 없다. `channel=off` 는 어떤 정책보다 우선하는 하드 핀이다.
- **provenance 는 fail-closed 를 유지한다.** 후속 작업에서도 완화하지 않는다.

### 승인 게이트 (`scheduled` 전용)

| 항목 | 결정 |
|---|---|
| 승인 주체 | 기존에 `update_manager` 명령을 낼 수 있는 account administrator. **새 권한 축을 만들지 않는다** |
| 승인 단위 | **(호스트 × 대상 버전) 1회성.** 한 호스트에서 v1.6.185 를 승인해도 v1.6.186 이나 다른 호스트에는 적용되지 않는다 |
| 요청 시점 | 유지보수 창에 진입했고, 실제로 새 버전이 있고, provenance 검증을 통과했을 때 |
| 미승인 시 | **아무 일도 일어나지 않는다.** 요청은 다음 창에 다시 표면화된다. 시간이 지난다고 무인 실행으로 승격되지 않는다 |
| 승인 후 | 기존 경로 그대로 — 설치 → 끊길 작업 저장 → 재기동 |

`auto` 는 이 게이트를 건너뛴다. 아래 사각지대 3건이 닫히기 전에는 어느 호스트에서도 켜지
않는다.

**요청 전달 경로는 아직 없다 — 만들지 않으면 `scheduled` 는 `manual` 과 동작이 같다.**
지금 매니저가 사람에게 "승인해 달라"고 알릴 수단이 없다. 매니저→서버 방향의 승인 요청
채널이 없고(하트비트에 `update_available` 을 싣는 것이 전부인데 그건 `manual` 도 이미 한다),
유일한 표면은 관리자 UI 의 Update 버튼이라 **누군가 그 페이지를 열어야** 보인다. 능동 알림도
없다 — `ManagerDriftMonitorService` 는 임계 초과 시 로그와 `activity_logs` 행만 남기고
의도적으로 Discord/SSE fan-out 을 하지 않는다. 따라서 전달 경로를 만들기 전까지 `scheduled`
는 "창 안에서만 배지가 뜨는 `manual`" 에 불과하다. **전달 경로 구현은 `scheduled` 도입과
같은 범위에 묶는다** — 동작하지 않는 정책값을 먼저 내보내지 않는다.

**채택된 설계의 알려진 비용**: 승인을 버전에 묶었으므로 **매 릴리스마다 사람의 행위가
필요하다.** 즉 "아무도 승인하지 않아 호스트가 조용히 뒤처지는" 실패 모드가 `scheduled`
에서도 남는다. 이것이 `auto` 를 영구히 배제하지 않는 이유이며, 사각지대 3건이 닫히면
호스트별 opt-in 으로 `auto` 를 여는 선택지가 계속 열려 있어야 하는 이유다.

### 재시도·핀 정책

| 실패 지점 | 자동 재시도 | 상한 | 소진 후 |
|---|---|---|---|
| 설치 실패 (`npm install -g` 가 비-0 종료) | 있음 | 같은 창 안에서 최대 2회 추가, 백오프 5분 → 15분 | 창을 벗어나면 중단. 한 버전에서 누적 3회 실패하면 그 버전을 실패로 표시하고 자동 시도를 멈춘다 |
| 부팅 실패 (설치는 성공했으나 새 빌드가 하트비트 1회 성공 전에 기록 없이 끝나거나, 하트비트 없이 누적 10분이 지남) | **없음** | — | 즉시 이전 버전으로 복귀하고 그 버전으로 핀한다. 같은 버전을 다시 설치하지 않는다 |
| 의도된 중단 (확인 중 재시작 명령·정지 신호·장비 재부팅) | 확인을 다시 건다 | 중단 3회, 하트비트 없는 실행 누적 10분 | 부팅 실패와 같이 복귀·핀 |

부팅 실패에 재시도를 두지 않는 이유는 단순하다 — 재시도가 곧 불량 버전 재설치 루프다.
같은 이유로 **핀 해제는 사람만 한다** — 예외는 하나, 핀이 가리키는 버전(또는 그보다 옛
버전)으로 매니저가 떠서 **하트비트를 한 번 성공**했을 때다(`clearRefutedUpdateFailures`). 그
관측이 "이 빌드는 부팅하지 못한다" 를 반증하고, 나쁜 빌드는 하트비트에 닿지 못하므로 루프를
만들지 않는다. 지금 돌고 있는 버전의 실패는 하트비트로도 보고하지 않는다(`runningFailureFree`).
어느 경로에서도 무한 재시도는 없다.

**의도된 중단은 부팅 실패가 아니다(2026-12-26).** "부팅 실패" 는 확인 중인 부팅이 하트비트 전에
**기록 없이 사라진** 경우다. Rolf 에서 v1.6.395 가 부팅 2초 뒤 첫 하트비트 전에 `restart_manager` 를
받았고, 다음 부팅이 그것을 "2 boot(s)" 로 세어 멀쩡한 빌드를 되돌리고 핀했다. 지금은 다음 중단을
상태 파일(`self-update-boot.json`)에 남기고, 다음 부팅은 실패로 세지 않고 확인을 다시 건다(`rearm`).

| 중단 | 기록하는 곳 |
|---|---|
| `restart_manager` · SIGUSR2 · 서비스 핸드백 · lockfile handoff | 재시작 경로의 `runPlannedRestartHook` → `markArmedBootInterrupted` (분리 자식을 띄우기 전에 쓴다) |
| `systemctl restart/stop`, 장비 종료가 보내는 SIGTERM, Ctrl-C | `main.ts` 가 확인을 건 직후 등록하는 `watchArmedBootStops` |
| 처리기 없이 끝나는 장비 재부팅(Windows) | 다음 부팅이 boot id(Linux) 또는 `now - uptime` 으로 장비 재부팅을 보고 그 부팅을 중단으로 센다 |

크래시·SIGKILL·하트비트를 못 내고 멈춘 빌드는 그대로 복귀한다. 재시작으로 확인을 끝없이 미루지
못하게 상한이 둘이다: 중단 3회(`MAX_INTERRUPTED_BOOTS`, 4번째 중단 뒤 부팅에서 복귀)와, 하트비트
없이 돈 시간의 **부팅 간 누적** 10분(`BOOT_VERIFY_TIMEOUT_MS`). 다시 건 부팅의 타이머는 남은
예산만큼이며 최소 2분(`REARM_MIN_WINDOW_MS`)을 준다. 기록은 이 프로세스가 건 그 부팅에만
쓴다 — 분리 자식 재기동에서 먼저 뜬 새 부팅을 내려가는 옛 프로세스가 중단으로 적지 않는다.
새 설치는 앞선 버전의 중단 기록을 물려받지 않는다.

**상한을 셀 곳이 지금은 없다 — 영속 상태가 정책의 전제다.** 설치는 분리된 헬퍼가 수행하고,
부모 프로세스는 헬퍼를 spawn 한 뒤 **설치가 시작되기도 전에 종료한다**(`detached` spawn +
`unref()`, 헬퍼는 부모 pid 가 사라지길 기다렸다가 설치). `runSelfUpdate` 의 반환값도
성공/실패가 아니라 "scheduled" 다. 결과를 아는 것은 헬퍼뿐인데 헬퍼는 결과와 무관하게
매니저를 재기동한 뒤 자신을 지운다. 되살아난 프로세스는 **이전 시도가 있었다는 사실 자체를
모른다.** 따라서 위 상한은 재-exec 을 넘어 보존되는 상태
(`{대상 버전, 누적 실패 횟수, 핀 사유}`, 예: `$AWB_AGENT_MANAGER_HOME` 아래 파일)를 요구한다.
이 상태가 없으면 상한은 코드에만 존재하고 실제 동작은 무한 재시도가 된다.

### 환경 변수

| 변수 | 상태 | 의미 |
|---|---|---|
| `AWB_AGENT_MANAGER_UPDATE_CHANNEL` | **구현됨** | 추적할 채널 — `latest`(기본) · dist-tag · 정확한 버전 · `off`(현재 빌드 핀). 값별 설명은 `apps/agent-manager/README.md` → "Update channel" 참조 |
| `AWB_AGENT_MANAGER_UPDATE_POLICY` | **구현됨** | `manual`(기본, 외부 트리거만) / `scheduled`(창에서 승인 요청 → 승인 시 개시) / `auto`(창 안에서 승인 없이 개시). 모르는 값은 `manual` 로 떨어진다 |
| `AWB_AGENT_MANAGER_UPDATE_WINDOW` | **구현됨** | `HH:MM-HH:MM` 호스트 로컬 유지보수 창(자정 넘김 지원). `scheduled` 와 `auto` 가 함께 쓴다 |

**기본값은 `manual` 이고, 두 변수를 설정하지 않으면 동작은 이 기능 도입 전과 동일하다.**
정책 전환(어느 호스트에 `auto` 를 켤지)은 운영자 판단이며, 아래 사각지대가 닫히기 전에는
무인 재시작을 켜지 않는 것이 전제다.

우선순위는 고정이다: `AWB_AGENT_MANAGER_UPDATE_CHANNEL=off` > `policy=manual` > 새 버전
없음 > 창 미설정 > 창 밖 > 창 안. 즉 **`off` 는 `auto` 여도 이기는 하드 핀**이고, 창을
설정하지 않은 `scheduled`·`auto` 는 보수적으로 `manual` 과 똑같이 동작한다.

창은 *언제 물어볼지*를 정하지 *언제 무인 실행할지*를 정하지 않는다 — `scheduled` 는 창
안에서 **승인을 요청만** 하고, 운영자가 `update_manager` 를 낼 때까지 아무것도 설치하지
않는다. 요청은 **대상 버전의 발행 provenance 를 통과한 뒤에만** 나가며(fail-closed),
요청하는 버전은 그 검증이 해석한 정확한 버전이다 — 검증 대상과 승인 대상이 어긋나면
승인이 의미를 잃는다. 같은 이유로 승인으로 개시하는 설치는 채널을 다시 해석하지 않고
**승인된 그 버전으로 고정**한다(복귀 핀이 걸려 있으면 그쪽이 우선). 승인은 **(호스트 × 대상 버전) 1회성**이라 다음 릴리스에는 다시 요청한다. 요청은
하트비트의 `update_approval_pending_version` 으로 서버에 실려 `activity_logs` 감사행
(`agent_manager_update_approval_requested`)으로 남으므로, 관리자가 대시보드를 열지 않아도
확인할 수 있다.

### 알려진 사각지대

1. **설치 성공 후 기동 실패에 대한 자동 복귀 경로가 없다.** 헬퍼는 `npm install -g` 가
   *실패*했을 때만 디스크에 남아 있는 이전 빌드로 되돌아간다. 설치가 성공한 뒤 새 빌드가
   부팅에서 죽는 경우를 되돌릴 장치는 없다.
2. **죽은 매니저가 대시보드에서 정상으로 보인다.** 하트비트가 끊기면 인스턴스가
   레지스트리에서 스윕되는데, `ManagerDriftMonitorService` 는 인스턴스 부재를 드리프트
   "해소"로 기록한다. 즉 나쁜 빌드로 fleet 이 죽는 순간 경보가 아니라 해소가 찍힌다.
3. **self-update 로 끊긴 세션은 즉시 재개되지 않는다.** 예전의 `DispatchReconcilerService`
   (컬럼 진입 이후 응답한 role holder 는 재시드하지 않던 경로)는 보드와 함께 제거됐다. 지금
   `in_progress` 티켓은 `TicketDispatchService` 의 supervisor 가 맡는다 — 살아 있는 strand 도
   활동도 없이 `account.supervisor_stale_ms`(기본 30분)가 지나면 force respawn 으로
   재전송하고, 진전 없이 3회(`MAX_SUPERVISOR_REDISPATCHES`) 재전송하면 사람에게 넘긴다(pend).
   따라서 끊긴 티켓 세션은 최대 그 시간만큼 멈춰 있다가 재개된다.

### 부팅 정리 실패와 감시 밖 재기동 (2026-10-03 ralf)

1.6.264 → 1.6.265 업데이트 직후 새 매니저가 부팅 단계의 orphan 정리에서 실패하고
exit 1 로 꺼졌고, 그 프로세스가 업데이터의 detached 자식이라 예약 작업의
RestartOnFailure 가 동작하지 않아 장시간 다운됐다. 원인 둘을 각각 막는다:

- **정리 실패는 더 이상 부팅을 죽이지 않는다.** 죽이지 못한 stale CLI 는
  `subagents/quarantine.json` 에 격리하고 부팅은 계속된다. 격리 pid 가 살아 있는
  동안 resume 은 fresh 세션으로 강제돼 a511b50b 의 세션 UUID 충돌도 막히고, 다음
  부팅이 새 예산으로 다시 정리한다(죽었으면 sidecar 와 함께 격리 해제).
  Windows 에서는 `taskkill /T /F` 트리 킬을 쓴다 — bare kill 은 `.cmd` shim 체인의
  자식을 남긴다. kill errno(EPERM 등)는 격리 사유에 남긴다.
- **복귀 핀은 실패 버전만 스킵하고 채널을 동결하지 않는다.** 핀은 `{version(복귀됨),
  badVersion(실패), reason}` 을 싣고, 체커·설치 게이트는 latest==badVersion 일 때만
  건너뛴다. 새 버전이 올라오면 핀과 무관하게 오퍼·설치된다. 실패 사유는 하트비트
  (`update_failed_version`/`update_failure_reason`, 스킵 중이면
  `update_skipped_version`)로 서버·UI·AI agent 에 보인다. 핀 해제는 여전히 사람만
  (핀 파일 삭제) — 자동 해제는 재설치 루프를 되살린다.
- **예약 작업이 있으면 업데이터 인계는 태스크를 경유한다.** `update-handoff.json`
  (버전·구 pid)을 쓰고 `schtasks /Run` 으로 깨운 뒤 스스로 종료한다. 새 매니저는
  태스크가 띄우므로 감시 안에서 태어나 — 죽으면 1분 간격으로 다시 뜬다. 구 pid 가
  죽을 때까지 최대 75초 기다렸다가 락을 정상 회수하고(강제 인수 없음), 안 죽으면
  표식을 버리고 정상 획득으로 간다(살아 있는 owner 면 빨리 실패 → 태스크가 재시도).
  `/Run` 실패·태스크 없음·Linux 는 기존 detached 경로 그대로다.

정정: 설치된 `launch-hidden.vbs` 는 이미 대기+종료코드 전파형이라(`Run(...,True)` +
`Quit rc`) 태스크가 띄운 죽음은 전부터 재시작됐다. 감시 밖이던 것은 업데이터가 직접
띄운 detached 재기동뿐이다.

## Troubleshooting

| Error | Meaning | Operator action |
|---|---|---|
| `runtime_not_configured` | Agent has no explicit runtime | Select a runtime and save its config |
| `runtime_unknown` | Runtime id is not registered | Correct the Agent type or deploy a supporting host |
| `runtime_unavailable` | Runtime cannot start/probe | Check heartbeat, executable, credentials, and PATH |
| `runtime_config_invalid` | Strategy/permission/bounds are invalid | Correct the runtime configuration |
| `runtime_collaboration_denied` | Child exceeded policy | Inspect depth/concurrency/tool/skill allowlists |
| `acp_timeout` | Hermes did not answer in time | Check Hermes stderr, provider health, and host load |
| `acp_process_exited` | Hermes terminated | Check Runtime Host logs and provider credentials |
| `acp_malformed_message` | stdout was not ACP JSON-RPC | Send wrapper diagnostics to stderr |

Protocol-level smoke check:

```bash
hermes acp --check
hermes acp --version
```

Use Hermes-native UIs only for runtime diagnostics. AWB is the authoritative
project UI because it owns the work graph, identities, permissions, skills,
and audit trail.


## Agent templates and runtime selections

Hosts → Agent 템플릿 → 템플릿 등록 stores reusable launch preferences: name, Host, CLI,
model, effort and execution strategy/permissions. A template has no working
folder, account ownership, lifecycle, API key or dispatch identity. Selecting
one copies its settings into the current form; edits and deletion never rewrite
existing executions. Sessions, chat participants, ticket assignees, team slots
and Action/QA/Security/Schedule editors share `RuntimeSelectionFields`. Model lists
still come exclusively from `useHostModels`.

[Auto runs](auto-runs.md#맡을-에이전트) are the exception: an agent chosen there
keeps following its template. An edit counts from that agent's next run, and
deleting the template removes the agent, so the panel marks these templates and
asks before it deletes one, naming the projects that would be left without an agent.

The optional **Agent 템플릿** selector starts at **사용 안 함**: execution settings
can always be edited directly. Selecting a template copies its preferences and
keeps its name visible as the starting point. Returning to **사용 안 함** preserves
the current settings, including local edits; templates are managed separately in Hosts.

Hosts separates **Runtime Hosts** (connection, manager/CLI/ACP versions, model
refresh and logs) from **Agent 템플릿** using tabs. Host details no longer display
the retired Agent directory/identity roster, Agent lifecycle status or restart-all
Agent controls. Execution folders and sessions are managed on their work surfaces.

Runtime Host details include **이름 변경** to edit the display name after pairing.
The admin-only `PATCH /api/admin/agent-manager/hosts/:id` accepts a `name` of
1–200 characters and/or `tags`, the complete list of the Host's [tags](tags.md).
It keeps the Host id, physical hostname, ownership and paired key intact; a later
heartbeat preserves the chosen name and the tags.

Execution folders belong to the session or inline RuntimeSpec. The old
`set_working_dir` manager command has been removed from both contracts. CLI
capabilities govern effort availability; explicit runtime effort reaches both
one-shot and persistent launches. Session effort uses the adapter's
`thought_level` config option.

Effort is always a dropdown. Host model snapshots include `effort_options`,
collected from ACP `thought_level` options and scoped to Host, CLI and the
reported current model. Live reports override persisted session configuration;
other models' choices are never reused. Opening the selector or switching models
reloads the snapshot; the refresh button also reloads persisted reports. No
temporary session is started to probe unknown models. Until that model has been
reported, the dropdown offers the CLI default and marks any saved value as
unverified. Changing the model clears the previous effort. Session creation uses
the reported configuration ID, and non-session execution respects the CLI
catalog's launch-effort capability. Ticket dispatch sends `effort_preset: null`;
a ticket's effort rides its assignee spec (`runtime.runtime_config.extra.effort`).

Migration `1760000000090` removes the legacy `agents` table (including
`working_dir`), `api_keys.agent_id`, `accounts.assistant_agent_id`, and duplicate
Agent target columns on Actions, QA, Security, Schedules and Features. Target
identifiers in existing response/event contracts are computed from inline specs;
run history, locks and in-flight runtime identifiers remain execution data.
Skill pins now address `runtime_skill_assignments.runtime_key`, and Outreach
classifiers store `classifier_runtime` instead of an Agent pointer. Old Agent-only
skill bindings are removed; existing runtime-key bindings are retained.

`preSyncAgentCleanup` runs before schema synchronization in both entry points so
Host pairing aliases can be translated before the old key column disappears.
The cleanup is idempotent on SQLite and PostgreSQL. Database backups are required
for rollback; retired Agent data is not reconstructed by `down()`.

### Suppressed supervisor replay and one-shot output liveness

Ticket-bearing one-shot runs report parsed model output to the same
`POST /api/agent-manager/output-liveness` endpoint as persistent ticket sessions,
using `OUTPUT_LIVENESS_MIN_INTERVAL_MS` and runtime-key → manager-key auth fallback.
Local stdout/TTL activity alone is not the server's liveness signal.

When a holder releases a suppressed `force_respawn`, the manager first calls
`POST /api/agent/tickets/:id/suppressed-replay` with the expected `agent_id`.
`TicketDispatchService` rereads the ticket and accepts only an unarchived,
non-pending `in_progress` root with the same assignee, Account and active Host.
A paused Account also prevents replay. The response carries a freshly built
trigger payload (including current child checklist and project work order), or
a skip reason. Lookup failures skip replay; no stored work order is executed.
The manager preserves the suppressed trigger's acknowledgement identity.

### What restarts the supervisor count

`supervisor_redispatches` counts supervisor re-sends since the assignee last
made progress; once it reaches `MAX_SUPERVISOR_REDISPATCHES`, the next due
re-send parks the ticket for a human instead. Progress is the agent writing:
a new comment on the ticket, a change to the ticket, or a change to one of its
checklist items. A merged repeat of the agent's last comment (`dedupe_key`)
and creating a checklist item do not count. Two kinds of comment do not
restart it either:

- the silent-exit warning (`author_type: 'system'`), which reports that the
  agent stopped without a trace;
- manager auto-notices — `add_comment` with `metadata.auto_notice: true`
  (duplicate dispatch suppressed, safety-valve release, preflight blocked,
  session-limit defer, …). They are stored as agent comments under the Host,
  but `comment-tools.ts` stamps their activity row actor `system`, and
  `TicketDispatchService.onComment` does not restart the count for that actor.
  Only the Host's manager key gets that stamp. A runtime key is bound to the
  same Host, but its `auto_notice` is ignored even when it names the Host as
  author. A caller-supplied `author_id: 'system'` is logged as the caller's
  runtime key or Host id (empty when the session has neither), so every other
  new agent comment on the ticket still counts. A comment on a checklist item
  never reaches the parent's count.

Before this rule, a notice that landed as a new comment restarted the count.
That happened once per hold, and again whenever a silent-exit warning broke
the merge, or a safety-valve notice (no `dedupe_key`) was posted. A dispatch
that kept going around that cycle (hold, notice, silent exit) was re-sent every
`supervisor_stale_ms` and never parked. Now it parks after the third re-send
without progress.

A quiet one-shot has a separate, bounded process-alive grace. The manager
checks the holder's OS PID when suppressing a duplicate dispatch and sends
`POST /api/agent-manager/dispatch/ack` with outcome `suppressed`, reason
`inflight_live_process`. A no-pid provisioning reservation still reports
`inflight_dispatch`; older managers also retain their existing behavior.
This applies to both persistent-session and one-shot fallback reservations.

The server accepts live-process evidence only from the owning manager for the
latest emitted trigger and current assignee of an active, non-pending ticket.
Duplicate, unmatched, stale (15 minutes), or superseded live ACKs do not refresh
it. `supervisor_live_since` and `supervisor_live_at` persist the quiet episode
and last confirmation on the ticket, surviving server restarts. ACKs are not
output and do not reset the supervisor count or extend the episode. While the
confirmation is fresh, the usual three-retry park is deferred; probes continue
at the account's resend cadence (capped at five minutes to renew the evidence).
The ticket retains its capacity slot during this grace.

After two hours without real progress from the first live confirmation, a fresh
confirmation causes a park that explicitly says the process is alive but quiet
and asks the operator to inspect a stuck tool or lingering background process.
Parsed output resets the retry count and advances the quiet deadline; genuine
agent progress clears the episode. Automatic notices do neither. Reassignment,
status resets, unpend, non-supervisor dispatches, and a matched `processed` ACK
for a replacement clear the old episode.
If confirmation expires, the normal retry/park policy takes over. A park still
frees capacity; the operator should stop or resolve the lingering process before
resuming. Process existence alone is deliberately not proof of useful work.

An agent that expects a long wait should record meaningful progress; a CI wait
should use `await_ci_run`, since a pending ticket is never supervised.

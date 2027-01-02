# Documentation

Start with the [main README](../README.md) for installation, host pairing, and
your first session, ticket, or mission. This index separates current feature
contracts from dated implementation plans and research.

## Current model

- Screens are grouped into workspaces — Assistant, Dev, Business, Inventory
  (hidden until released), Health and Automation & AI — plus common chat/voice
  and settings, on one login and domain. `/` opens the remembered workspace's home
  (the Assistant on a first visit); `/sessions`, `/tickets`, `/projects`,
  `/teams`, `/missions` and `/chat` keep their addresses. Accessible accounts
  are combined; there is no account selector. See [Workspaces](app-modes.md).
- Accounts own work and govern membership, credentials, execution policy, and
  budgets. New API integrations use `account_id` and `X-Account-Id`.
- Tickets use fixed statuses, tags, an optional Project, and one RuntimeSpec
  assignee. Projects represent repositories and their per-host main clone folders.
- Executions are declared by RuntimeSpec. Agent templates copy preferences;
  they are not execution identities. Only an agent of [auto runs](auto-runs.md)
  keeps following its template. The old Agent table and CRUD are removed.
- Native CLI transcripts remain on Runtime Hosts. AWB persists session ownership
  and execution settings separately. Terminals are live processes only.

The ownership and ticket references below are the starting point when an older
document uses boards, configurable columns, account navigation, or Agent rows.

## Work and ownership

| Guide | Use it for |
| --- | --- |
| [Ownership](ownership.md) | Accessible-account lists, actual-owner authorization, creation defaults, session bindings, and compatibility. |
| [Workspaces](app-modes.md) | Every screen, menu, alias and deep link mapped to Assistant/Dev/Business/Inventory/Automation, common or settings; recent-workspace memory, Settings → Security, the assistant intake and design tokens. |
| [Tickets & Projects](tickets.md) | Fixed statuses, queue/dispatch, prerequisites, repository worktrees, REST/MCP, and server/manager events. |
| [Tags](tags.md) | Free words on projects, hosts, tickets, actions, schedules, resources, memos and contacts: where they are stored, the shared rules, `GET /api/tags`, the filter in the lists, and how to add them to another kind. |
| [Password manager](site-access-security.md) | Saved logins, one-time codes, browser sign-ins and Runtime Host sudo passwords; which hosts' agents may use them; payment cards, bank accounts and the owner's approval of each payment; login activity. |
| [Connect ChatGPT and Claude](mcp-connections.md) | Connect MCP apps with Google login, choose an AWB account, and manage read access. |
| [Session MCP servers](session-mcp-servers.md) | MCP servers registered once per account and added to every session and run on its Runtime Hosts: what can be registered, which CLI takes what, the connection check by each host, servers that do not answer, and where the tokens go. |
| [Agent Sessions](agent-sessions.md) | Native history, live turns, credentials/config, interaction, images, 3D models, Claude artifacts, restart, and session recovery. |
| [Chat between sessions](chat.md) | Rooms/DMs, waking another session via mention or DM, token discovery, and loop guards. |
| [Orchestration](orchestration.md) | Team slots, missions, step plans, graph execution, confirmations, leases, and evidence. |
| [Business](business.md) | Company workflows, connectors, and the responsive header shared with marketing. |
| [Marketing](marketing.md) | Campaigns, consent, approvals for external sends, and spending limits. |
| [Inventory](inventory.md) | Account-owned parts and equipment: stock ledger, project reservations and loans, permissions, REST/MCP, and Sheets/XLSX export. |
| [Health](wellness.md) | Records gathered from health and fitness apps (Garmin, Health Connect, Apple Health, files): owner-only access, encrypted keys, merge rules, read-only MCP with per-connection agent access, and the Strava policy. Plan: [wellness-plan.md](wellness-plan.md). |
| [Play analytics](play-analytics.md) | How people play an account's games: the public ingest route and its dedicated hostname, event format v1, ingest keys, owner-only app registration over MCP, section drop-off, return cohorts, the `/play` screens, aggregate tools and [record deletion](play-analytics-privacy.md). |
| [Memos](memos.md) | Notes a person keeps: cards, check lists, pictures, films, PDFs and other files, memos locked behind a second password, and the MCP tools agents use to read and write them. |
| [Contacts](contacts.md) | People from Google, a phone, Remember, business cards and files on one card each: what is joined by itself and what is asked, past contact, the days to think of somebody, cards read from a photo, calls by AI, imports with preview and undo, the Google client, saving changes at Google as well, backups, which agents may look, and the contract for the phone app. |
| [Reports](reports.md) | Assistant › Reports: per-user report topics on a schedule written by an agent, stored in the DB, shared per topic (view/edit), with notifications, REST and MCP. |
| [Catalog scopes](catalog-scopes.md) | Global/Account definitions, shadowing, scope changes, and credential visibility. |
| [Entity references](entity-references.md) | Canonical `#[type:id|name]` references in comments/chat and MCP results. |

## Runtime Hosts

| Guide | Use it for |
| --- | --- |
| [Manager quickstart](../apps/agent-manager/README.md) | Installation, pairing, background services, config, and local builds. |
| [Runtime Host reference](agent-manager.md) | Runtime policy, permissions, capabilities, CLI updates, process ownership, and self-update. |
| [CLI modules](cli-modules.md) | The CLI descriptor contract and the shared source of model/effort options. |
| [Memory](memory.md) | Entries AWB owns and copies into each host's Claude memory: scopes, automatic filing, sync, history, and what needs a person. |
| [CLI memory](cli-memory.md) | Viewing and editing the memory and instruction files on a host directly: conflict detection and backups. |
| [CLI runtime profiles](cli-runtime-profiles.md) | Backend/profile selection and pinned session settings. |
| [Hermes runtime](hermes-runtime.md) | ACP execution, delegated/swarm budgets, and runtime skill enforcement. |
| [Credential relogin](managed-agent-relogin.md) | Credential preparation and reauthentication for existing runtime homes. |
| [Worktree cleanup](worktree-orphan-cleanup.md) | Recovery and reclamation of ticket/run folders. |
| [Project check](project-check.md) | Unfinished git state per host (uncommitted, unpushed, stash, worktrees): scope, the read-only contract, `check_host_projects`, and the operator's scheduled report. |
| [Terminals](terminals.md) | Browser shells, PTY support, permissions, and process lifetime. |
| [Voice operator](voice-operator.md) | Speech engines, reports/questions, notifications, hands-free input, and implemented/future voice work. |
| [Self-hosted speech service](../services/voice-server/README.md) | The optional voice engine service. |

## Automation and quality

| Guide | Use it for |
| --- | --- |
| [Functions](functions.md) | Typed operations, their implementations, and run contracts. |
| [Automation schedules](automation-schedules.md) | Scheduled prompts/Actions, inline RuntimeSpec targets, UTC cadence, and cron migration. |
| [Auto improvement and auto QA](auto-runs.md) | Projects that designated agents improve and test in turn: turning it on, which agent takes a project, how many run at once on one host, why a project is skipped, restarts, usage limits, reports, REST and MCP. |
| [On-done Actions](on-ticket-done-action-hook.md) | Completion hooks, tag filters, prompt variables, and idempotency. |
| [QA scenarios](qa-scenarios.md) | Starter scenario catalogue and seeding. |
| [QA driver guide](qa-driver-guide.md) | Browser/game/API drivers and evidence capture. |
| [Coordinated QA (roles)](qa-multi-role.md) | One scenario across several projects and Runtime Hosts — API, web, app, DB, native client/server. |
| [QA phases](qa-phases.md) | Per-phase timeout budgets. |
| [QA scheduler](qa-scheduler.md) | Scheduled scenario batches and overlap policy. |
| [Rerun on fix](qa-rerun-on-fix.md) | Failure tickets, bounded retries, and deployment-aware reruns. |
| [Security scheduler](security-scheduler.md) | Security batches, checklist refresh, schedules, and scan evidence. |
| [Skills](skills.md) | Immutable versions, runtime-key assignments, registry sync, quarantine, and proposals. |

## Development and operations

| Guide | Use it for |
| --- | --- |
| [Repository instructions](../AGENTS.md) | Constraints and conventions for implementation. |
| [Server modules](architecture/modules.md) | NestJS composition, shared services, and feature dependencies. |
| [Runtime plugin guide](agent-runtime-plugin-guide.md) | Adapter/plugin boundaries and CLI module registration. |
| [Runtime inventory](architecture/agent-runtime-inventory.md) | Runtime-refactor baseline and preserved execution paths; source counts are dated measurements. |
| [Account migration](runbooks/account-ownership-migration.md) | Pre-sync preparation, upgrade, preservation, and backup-based rollback. |
| [Verify and ship](runbooks/verify-and-ship.md) | The pre-push preflight, the per-commit CI verdict, and how deploys and publishes wait for it; scheduled security audit vs. commit failures. |
| [Manager release](runbooks/agent-manager-release.md) | Coordinated wire changes and automatically computed npm releases. |
| [CLI wiring](runbooks/cli-module-wiring.md) | Adding a CLI without duplicating runtime knowledge. |
| [MCP wiring](runbooks/mcp-tool-wiring.md) | Registration, authorization, ownership, and tool classification. |
| [Field wiring](runbooks/field-wiring.md) | Persisting/projecting ticket fields and SSE payloads. |
| [Display names](runbooks/agent-display-name.md) | Host/runtime labels and snapshot-carried names. |
| [Server QA tests](../apps/server/test/qa-flows/README.md) | QA suites and SQLite/PostgreSQL test execution. |
| [Client tests](../apps/client/test/README.md) | Client tests and browser smoke tests. |
| [Android app](android-app.md) | WebView, native bridge, background voice, Health Connect upload, and release checks. |
| [Google Play release](runbooks/android-play-release.md) | Play App Signing with the existing key, versions, policy declarations, Data safety answers and the internal test track. |
| [Public URL resolution](../apps/server/src/common/public-url.ts) | Use `publicBaseUrl()` for outbound links and `oauthCallbackBase(requestOrigin(req))` for browser sign-in callbacks. |
| [Interface languages](i18n.md) | English default, language selection, translated copy, and localization tests. |

See the [responsive UI audit](audit/2026-10-responsive-ui.md) for tested viewports, interaction checks, and browser test limits.

## Historical designs, research, and audits

These preserve decisions and observations **at their recorded date**. They may
include removed entities, menus, routes, or proposed work that never shipped.
Use the current contracts above and source code for present behavior; do not
apply an old plan as a new installation procedure.

- [Superpowers plans](superpowers/plans/) and [specifications](superpowers/specs/):
  implementation/design records from earlier versions.
- [Ticket hierarchy implementation plan](2026-04-07-ticket-hierarchy-and-comment-images.md)
  and [its design](2026-04-07-ticket-hierarchy-and-comment-images-design.md):
  April 2026 context; current ticket semantics are in [Tickets](tickets.md).
- [Runtime architecture ADR](adr/agent-runtime-plugin-architecture.md): decisions
  behind the runtime refactor, complemented by current CLI/plugin guides.
- [Ontology Graph design](ontology-graph/DESIGN.md), research, scouts, and review
  notes in [ontology-graph/](ontology-graph/): design evidence. The design's
  current-integration note explains Project IDs and Account ownership.
- [Audit records](audit/): findings and checks at a particular revision, including
  [the October documentation reconciliation](audit/2026-10-documentation-sync.md).

## Keeping documentation current

Update a feature's contract when its API, UI route, ownership, runtime selection,
or wire behavior changes. Check commands against account scripts and flags,
versions against manifests/lockfile, and URLs against controllers and `App.tsx`.
Keep old migration/index/wire names only when they are actual compatibility
contracts, and label them accordingly. Avoid fixed tool counts and duplicated
model lists; those are discovered from their registered sources.

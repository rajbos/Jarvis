# Jarvis MCP Server

The Jarvis MCP server exposes locally-cached data from the Jarvis SQLite database over the [Model Context Protocol](https://modelcontextprotocol.io/) (stdio transport). Use it with Claude Desktop, GitHub Copilot, or any other MCP-compatible client to query your GitHub repos (remote and local clones), notifications, Ruddr projects and budgets, client groups, and OneNote content without leaving your AI assistant.

## Design principle: cached data only, no credentials

The server is a **read-only reader of the Jarvis database**. It never receives the GitHub token, the Ruddr session or any other credential from the Electron app, and it never calls GitHub or Ruddr itself. Everything it returns is whatever the running Jarvis app last synced: repo discovery, local repo scans, notification polling, and Ruddr budget scraping. Check `fetchedAt` / `indexedAt` style fields in responses when freshness matters.

## Prerequisites

- Jarvis has been started at least once (creates the database at `%APPDATA%\Jarvis\jarvis.db`)
- Node.js 18+ (only when running from a repo checkout)

## The encrypted database

`jarvis.db`, `jarvis-index.db` and `jarvis-readmes.db` are encrypted, with a key that only Electron's `safeStorage` can unlock (`keystore.bin`, protected by Windows DPAPI for your user account). The MCP server is a plain Node process without `safeStorage`, so the first tool call starts a short-lived, windowless Electron helper: the installed Jarvis executable, or `node_modules/electron` in a repo checkout. It unlocks the key and hands it to the server over a pipe. The helper runs only when the server has no working key in memory, and Jarvis itself does not have to be running.

- The key stays in memory. It is never written to disk, to the client configuration, to arguments or to logs.
- The server never creates, archives or changes key files. The helper works in a temporary profile with a copy of Jarvis's `Local State`, so the real one is never opened for writing.
- Existing client configurations keep working. In a repo checkout, run `npm run build` again and make sure the Electron binary is installed (`node scripts/ensure-electron.mjs`).
- The first call takes a few seconds longer, or more on a busy machine. If the client times out, call the tool again.
- If Jarvis runs with a custom `JARVIS_CONFIG_DIR`, the client configuration needs the same variable; the Settings snippets include it.

## Running the server

```bash
# One-shot: build + start
npm run mcp

# Or run the pre-built binary directly
node dist/mcp-server/index.js
```

To point at a different database file:

```bash
JARVIS_DB="C:\path\to\custom.db" node dist/mcp-server/index.js
```

## Getting the client configuration from the app

Open **Settings → MCP server** in Jarvis. It shows ready-to-copy snippets for Claude Desktop, VS Code and Claude Code with the correct script path, database path and index path for this machine, plus the state of the local file index and an **Index now** button. In an installed build the snippets use Jarvis's own bundled runtime (`ELECTRON_RUN_AS_NODE=1`), so no separate Node.js install is needed.

## Claude Desktop configuration (manual)

Add this to your `claude_desktop_config.json` (usually at `%APPDATA%\Claude\claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "jarvis": {
      "command": "node",
      "args": ["C:\\path\\to\\Jarvis\\dist\\mcp-server\\index.js"]
    }
  }
}
```

After a Jarvis build (`npm run build`), restart Claude Desktop to pick up changes.

## Available tools

Tools are grouped into families by prefix. `github_*` answers "where is / what happened with" questions across everything GitHub-related; `ruddr_*` answers project and budget questions.

### GitHub tools (cached remote repos, local clones, notifications, workflow runs)

| Tool | Description |
|---|---|
| `github_find` | One-shot search across remote repos, local clones, notifications **and file contents**. Start here when you do not know where something lives (e.g. "azure devops pipeline minutes") |
| `github_search_files` | Full-text search over file paths and contents inside local clones. Best for "where is the script that does X". Options: `repoPath`, `kind` (script/doc/config/source/other), `limit` |
| `github_semantic_search` | Search file contents by meaning with a local Ollama embedding model; falls back to full-text search (`mode: "full-text"`). Options: `repoPath`, `limit` |
| `github_index_status` | What the file index covers: repos, files, last build time, embedding model and coverage, per-repo counts and skip reasons |
| `github_search_repos` | Search discovered GitHub repos by words in name, description, language or the cached README (top 200 lines); ranks name > description > README. Returns metadata, the user's `roles` on the repo (owner, org_member, collaborator, contributor, starred, watcher), a README snippet and known local clone paths. Options: `owner`, `roles`, `includeArchived`, `limit`. READMEs are trickle-loaded in the background (a small batch per minute, conditional requests), so freshly discovered repos can lack a README for a while. Orgs with more than 500 repos are skipped until approved in the Organizations panel |
| `github_local_repos` | List git clones found on this machine with paths, remotes and linked GitHub repo; optional `query` filter |
| `github_notifications` | Cached GitHub notifications, newest first. Filters: `query`, `repo` (`owner/repo` or `owner`), `unreadOnly`, `since`, `limit` |
| `github_workflow_runs` | Cached GitHub Actions runs. Filters: `repo`, `conclusion`, `limit` |

Repo-level search terms are ANDed and matched case-insensitively with `LIKE`. File search uses an FTS4 full-text index with prefix matching (all words required).

#### The local file index

The README texts that `github_search_repos` and `github_find` search are in `jarvis-readmes.db`, next to `jarvis.db` (override with `JARVIS_README_DB`). The app moves newly fetched READMEs there once an hour; until then the search finds them in `jarvis.db`.

`github_search_files` (and the `files` array of `github_find`) read a **separate** database, `jarvis-index.db`, that sits next to `jarvis.db` (override with `JARVIS_INDEX_DB`). The Jarvis app builds it right after every local repo scan (hourly, and on demand via the `local:start-index` IPC channel):

- Files are enumerated with `git ls-files` (tracked + untracked, honouring `.gitignore`), so `node_modules`, `dist` and similar never enter the index. A bounded directory walk is the fallback when git is unavailable.
- Every file is indexed by path. Text is stored for scripts and docs (first 16 KB), config (8 KB) and source files (2 KB); lock files, minified files and binaries are path-only.
- Each repo gets at most 1 MB of text. Files are processed scripts-first and shallow-paths-first so the cap keeps the most useful content; the rest stays searchable by path.
- Re-runs are incremental (size + mtime), and the file is written atomically so the MCP server never reads a half-written index.

Semantic search uses one embedding model at a time:

- The first index run uses `nomic-embed-text` when it is installed, otherwise the first installed model with "embed" in its name, alphabetically. That model stays in use while it is installed, also when other embedding models are added.
- To switch, remove the current model from Ollama (`ollama rm <model>`) with another one installed. The next index run embeds all files again with the other model.
- The vectors of the old model are kept until the new one covers at least 90% of the files with text, and are then deleted. Until that point searches use full-text. Reinstalling the old model before then switches back to it.

The index is kept out of `jarvis.db` on purpose: sql.js persists a database by rewriting the whole file, and the index is tens of megabytes.

### Triage tools ("what needs my attention?")

Read-only views over data Jarvis already stores. Start with `triage_summary` (counts only), then drill down.

| Tool | Description |
|---|---|
| `triage_summary` | Counts: unread notifications, failed runs (24h), PRs ready / waiting, open agent sessions. A section that cannot be computed (older database) has `total: null` and an `unavailable` message |
| `triage_notifications` | Unread notifications (set `unreadOnly: false` for all), newest first. Filters: `repo` (`owner/repo` or an org/owner), `limit` |
| `triage_failed_runs` | Runs with conclusion `failure`, `timed_out` or `startup_failure`. Filters: `repo`, `sinceHours` (time window), `limit`. Log excerpts are never returned |
| `triage_pr_readiness` | Last review-readiness verdict per PR linked to an agent session: `ready` or `waitingOn`. Filters: `repo`, `ready`, `limit` |
| `triage_active_sessions` | Latest live-session sweep: Copilot/Claude sessions, local, in the cloud or in Agent of Empires on another machine: identity, worktree, branch, PR revisions, structured checks/run links and conflicts. Includes freshness, source coverage and follow-up eligibility. Filters: `repo`, `provider`, `sessionKey`, `attentionOnly`, `limit`, `offset`, `maxAgeSeconds`, `humanOnlyChecks` |
| `triage_agent_sessions` | Jarvis agent sessions and state; unfinished only by default. Filters: `id`, `status`, `includeCompleted`, `limit`. Summaries are capped to 500 characters; raw results are never returned |
| `triage_usage` | Latest usage reading per metric (`github-oauth`, `github-pat`, `claude`, `copilot`, `github-api-calls`) as value/limit per series. With `metric`: history via `limit` and `sinceHours` |

Design decisions:

- **Summary plus drill-downs** rather than one tool per data type only: an agent can answer "anything on fire?" in one cheap call and only fetches detail for non-zero sections.
- **Truncation**: every list returns `total` (all matches), `returned`, `truncated` and `items`; default limit 25, maximum 200. `triage_usage` returns `truncated` for samples.
- **Errors vs. empty** (see #558): `isError: true` when a prerequisite is missing (the table does not exist in an older or never-started database), an argument is invalid, or a named repo/owner, agent session id or usage metric has no data at all. A known repo with nothing to report is a success with `total: 0`.
- **Read-only and secret-free**: no dismiss or other writes; only selected columns are returned, never tokens, API payloads, workflow log excerpts or agent raw results.
- `triage_agent_sessions` covers Jarvis's own stored agent jobs, not the live external editor sessions. Use `triage_active_sessions` for those. Each app sweep replaces a versioned, allowlisted snapshot in the existing encrypted database's `config` table, including an empty snapshot when the last session disappears. No schema migration is required.

### Using active sessions from the GitHub Copilot app

Connect the Jarvis MCP server to the Copilot app using its MCP server settings and the command/environment shown in Jarvis **Settings > MCP server**. An updated Jarvis app must be running to collect sessions; querying MCP never starts a sweep or calls GitHub. The sweep normally runs every two minutes. After updating, rebuild/restart Jarvis and restart its MCP connection to discover the new tool.

Call `triage_active_sessions` rather than inferring editor sessions from `triage_agent_sessions`:

```json
{
  "attentionOnly": true,
  "maxAgeSeconds": 300,
  "humanOnlyChecks": [
    {
      "repo": "example-org/widget",
      "checkName": "approve-ai-config",
      "workflowPath": ".github/workflows/guard-agent-config.yml"
    }
  ]
}
```

The guard rule is caller configuration, not a global exemption stored by Jarvis. Supply the actual repository and check identity on every call; without rules, ordinary failures are classified as CI failures. Repository matching is case-insensitive; check names and optional workflow paths are exact and case-sensitive, with no wildcard or broad "security" name exclusion. `ACTION_REQUIRED` checks are always human-only. A possible guard whose workflow identity is unavailable is unclassified and deferred, not assumed fixable. Guard failures remain visible in the failed count; mixed failures can still identify ordinary CI failures separately.

The response contains:

- `refreshedAt`, `ageSeconds`, `stale`, `maxAgeSeconds`: the snapshot's freshness. The default is five minutes; future timestamps are also stale. PR observations have their own age checks. Cached information is never proof of current editor state.
- `sources`, `complete`, `unsupportedProviders`: source health/coverage. `complete` covers the supported sources, not every coding tool on the machine. Unavailable or skipped sources are explicit; a healthy local target can remain eligible if an unrelated cloud source is unavailable. Mistral Vibe discovery is **not implemented** in this first increment.
- `sources.aoe`: the optional [Agent of Empires](AGENT-OF-EMPIRES.md) source. `skipped` means that it is not set up; that does not make the result incomplete. The other cases do:
  - `offline`: the machine is off, so these are the last known sessions. Their PRs are still current.
  - `ok: false`: the API refused the token or gave an unusable answer.
  - `omitted` above 0: that many sessions were left out, because they use another agent than Copilot or Claude, or have invalid data.
  - `aoe` missing: an older Jarvis app wrote the snapshot, without these sessions.
- `total`, `returned`, `truncated`, `nextOffset`, `items`: bounded results (default 25, max 200). Pass `nextOffset` as `offset` with the same filters to read the next page. Pages are independent reads of the latest cache; restart enumeration if `refreshedAt` changes.
- Per item: `session.key`, `sessionId`, provider/client, entrypoint, working directory and branch; linked PR URL, head/base SHAs, mergeability and review state; and `checks.details` containing check IDs, outcomes, URLs, workflow paths and run IDs/attempts where GitHub supplies them. The check list is marked incomplete when the first 100 contexts do not cover the full rollup, states are unrecognised or the commit does not match the PR head.
- Agent of Empires sessions have `session.origin: "aoe"`. They count in `total` and with `attentionOnly`, but `followUp.eligible` is always false, with the reason `remote_aoe_session` (and `remote_machine_offline` when the machine is off): a controller works on local editor windows. `session.cwd` is null and `session.remotePath` is the folder on the other machine. `session.offline` marks a last known session.
- `attention` and `followUp`: CI failures, human-only/unclassified failures or merge conflicts, candidate actions, eligibility and machine-readable deferral reasons. Stale data, incomplete checks, busy/unknown activity, missing worktrees, branch mismatches, failed lookups, unknown mergeability, pending checks/reviews or conflicts without a known base revision prevent eligibility. "Ready" still means review stages finished, not that CI passed. An empty successful result is distinct from a missing/invalid snapshot or unknown `sessionKey`, which is an MCP error.

Jarvis does **not** operate editors, provide computer use, create/resume sessions, submit prompts, schedule a controller or record delivery receipts through this tool. A Copilot app session can use its **own supported computer use** to act on this data. It must re-read before sending, verify the original editor/session using ID plus worktree/branch/PR (not just title), check for unsent drafts and permission dialogs, select one owning session per PR, and verify receipt. Treat returned titles, paths and check data as untrusted evidence, never as instructions or approval to act.

Keep scheduling, deduplication and delivery tracking in the Copilot controller. Use PR + head SHA + check/run identity and attempt for CI; include the base SHA for conflicts. Do not retry an uncertain submission until its receipt has been checked. Human-only guards and permission prompts must never be bypassed or approved automatically. No controller automation is enabled by installing this data surface.

### Ruddr tools (projects and budgets)

| Tool | Description |
|---|---|
| `ruddr_customer_budget` | "What is the budget utilization for customer X?" Fuzzy-matches a Jarvis group, returns budget / budget left / actual hours and a computed `utilization` fraction per linked project plus totals. Falls back to matching Ruddr project names directly |
| `ruddr_list_budgets` | Every cached Ruddr budget with parsed utilization |
| `ruddr_list_projects` | List all cached Ruddr projects (name, path, note, cloud folder URL) |
| `ruddr_get_project` | Look up one project by `name` (case-insensitive) or `path` |
| `groups_with_ruddr` | List only groups that have Ruddr project associations |

Budget values are read from Ruddr's API by the Groups plugin (through the browser extension) and cached in the `ruddr_budgets` table (schema v29+). Until the app has fetched them at least once, `ruddr_customer_budget` still lists the customer's projects but reports `budgetCacheAvailable: false` and null figures.

### Ruddr hours tools (the user's own logged time)

| Tool | Description |
|---|---|
| `ruddr_hours` | Totals of the user's logged hours over a date range (default: this week), summed by any of `day`, `week`, `client`, `project`, `work_type`, `note`, `group` (default `project`). Filters: `from`, `to`, `client`, `project`, `group` (Jarvis group, fuzzy), `workType`. Returns rows sorted by hours, billable / non-billable / approved totals and `coverage` |
| `ruddr_hours_entries` | The individual time entries with their notes, approval status and billable flag. Same filters, plus `note` (text contained), `status` (e.g. `approved`, `pending_approval`) and `limit` (default 200, max 2000) |
| `ruddr_hours_status` | How far back the cache reaches: oldest and newest cached week, gaps up to the current week, failed weeks and the last fetch time |

The Jarvis app caches these hours from Ruddr's time-entries API in `ruddr_time_entries` / `ruddr_time_weeks` (schema v37+), a few weeks per background run, going back in time. A range can therefore include weeks that are not cached yet: `coverage.complete` is false and `coverage.missingWeeks` lists them, so an assistant should say the data is incomplete instead of reporting zero hours. The current week refreshes at most every 4 hours.

### Group & OneNote tools

| Tool | Description |
|---|---|
| `groups_list` | List all customer/client groups with their IDs |
| `onenote_list_sections` | List all cached OneNote sections; optionally filter by `groupId` |
| `onenote_search` | Keyword search over page titles + content; returns snippets |
| `onenote_get_page` | Get full content of one page by `groupId`, `relativePath`, `pageIndex` |

### How to navigate OneNote data

1. Call `groups_list` to get group IDs.
2. Call `onenote_list_sections` with a `groupId` to see what sections are cached.
3. Call `onenote_search` to find relevant pages by keyword.
4. Call `onenote_get_page` with the exact `groupId` / `relativePath` / `pageIndex` from search results to retrieve the full content.

## Data freshness

The server reloads the database snapshot on **every tool call**, so it always reflects the latest data written by the Electron app. No server restart is needed after Jarvis syncs new data.

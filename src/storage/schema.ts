export function getSchema(): string {
  return `
    -- Agent configuration
    CREATE TABLE IF NOT EXISTS config (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );

    -- Onboarding state
    CREATE TABLE IF NOT EXISTS onboarding (
        step         TEXT PRIMARY KEY,
        status       TEXT DEFAULT 'pending',
        completed_at DATETIME
    );

    -- Initialize onboarding steps
    INSERT OR IGNORE INTO onboarding (step, status) VALUES ('ollama', 'pending');
    INSERT OR IGNORE INTO onboarding (step, status) VALUES ('local_repos', 'pending');
    INSERT OR IGNORE INTO onboarding (step, status) VALUES ('github_oauth', 'pending');

    -- GitHub OAuth session
    CREATE TABLE IF NOT EXISTS github_auth (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        login         TEXT NOT NULL UNIQUE,
        access_token  TEXT NOT NULL,
        refresh_token TEXT,
        scopes        TEXT,
        avatar_url    TEXT,
        pat           TEXT,
        created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
        expires_at    DATETIME
    );

    -- Which GitHub account (login) to use per owner or per repo.
    -- scope: 'owner' | 'repo'; key: lowercase owner or owner/repo
    -- (prefixed with the host on GHE.com, e.g. 'corp.ghe.com/acme');
    -- login: an account id (bare login on github.com, 'login@host' elsewhere);
    -- source: 'manual' (user choice, wins) | 'git-config' (imported)
    CREATE TABLE IF NOT EXISTS github_account_assignments (
        scope      TEXT NOT NULL,
        key        TEXT NOT NULL,
        login      TEXT NOT NULL,
        source     TEXT NOT NULL DEFAULT 'manual',
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (scope, key)
    );

    -- PAT accounts on hosts other than github.com (GHE.com has no Jarvis OAuth app)
    CREATE TABLE IF NOT EXISTS github_host_accounts (
        id         TEXT PRIMARY KEY,
        host       TEXT NOT NULL,
        login      TEXT NOT NULL,
        pat        TEXT,
        avatar_url TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Which accounts can see which discovered repo (repo_ref: owner/repo, or host/owner/repo off github.com)
    CREATE TABLE IF NOT EXISTS github_repo_accounts (
        repo_ref TEXT NOT NULL,
        account  TEXT NOT NULL,
        seen_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (repo_ref, account)
    );

    -- GitHub organizations being tracked
    CREATE TABLE IF NOT EXISTS github_orgs (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        login             TEXT NOT NULL UNIQUE,
        name              TEXT,
        discovery_enabled INTEGER DEFAULT 1,
        host              TEXT NOT NULL DEFAULT 'github.com',
        indexed_at        DATETIME,
        metadata          TEXT,
        large_org         INTEGER NOT NULL DEFAULT 0,
        large_org_approved INTEGER NOT NULL DEFAULT 0,
        -- Secrets scan: NULL = automatic (small orgs only), 1 = always, 0 = never
        secret_scan_enabled INTEGER
    );

    -- GitHub repositories index (remote)
    CREATE TABLE IF NOT EXISTS github_repos (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        org_id          INTEGER REFERENCES github_orgs(id),
        full_name       TEXT NOT NULL UNIQUE,
        name            TEXT NOT NULL,
        description     TEXT,
        default_branch  TEXT,
        language        TEXT,
        archived        INTEGER DEFAULT 0,
        fork            INTEGER DEFAULT 0,
        parent_full_name TEXT,
        private         INTEGER DEFAULT 0,
        starred         INTEGER DEFAULT 0,
        collaboration_reason TEXT,
        host            TEXT NOT NULL DEFAULT 'github.com',
        last_pushed_at  DATETIME,
        last_updated_at DATETIME,
        indexed_at      DATETIME,
        metadata        TEXT,
        watching        INTEGER NOT NULL DEFAULT 0,
        readme_excerpt  TEXT, -- staging only: moved to jarvis-readmes.db (services/readme-store.ts)
        readme_etag     TEXT,
        readme_status   TEXT,
        readme_fetched_at DATETIME,
        secrets_scanned_at DATETIME,
        secrets_scan_status TEXT
    );

    -- Folders configured for local repo scanning
    CREATE TABLE IF NOT EXISTS local_scan_folders (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        path     TEXT NOT NULL UNIQUE,
        added_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Local repository clones
    CREATE TABLE IF NOT EXISTS local_repos (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        local_path     TEXT NOT NULL UNIQUE,
        name           TEXT,
        remote_url     TEXT,
        github_repo_id INTEGER REFERENCES github_repos(id),
        discovered_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
        last_scanned   DATETIME
    );
    CREATE INDEX IF NOT EXISTS idx_local_repos_github_repo_id ON local_repos(github_repo_id);

    -- Git remotes for local repos (supports multiple remotes per repo)
    CREATE TABLE IF NOT EXISTS local_repo_remotes (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        local_repo_id  INTEGER NOT NULL REFERENCES local_repos(id) ON DELETE CASCADE,
        name           TEXT NOT NULL,
        url            TEXT NOT NULL,
        github_repo_id INTEGER REFERENCES github_repos(id),
        UNIQUE(local_repo_id, name)
    );
    CREATE INDEX IF NOT EXISTS idx_local_repo_remotes_local_repo_id ON local_repo_remotes(local_repo_id);

    -- GitHub notifications cache
    CREATE TABLE IF NOT EXISTS github_notifications (
        id             TEXT PRIMARY KEY,
        repo_full_name TEXT NOT NULL,
        repo_owner     TEXT NOT NULL,
        subject_type   TEXT,
        subject_title  TEXT,
        subject_url    TEXT,
        subject_actor_login TEXT,
        subject_actor_type  TEXT,
        reason         TEXT,
        unread         INTEGER DEFAULT 1,
        updated_at     TEXT,
        fetched_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
        host           TEXT NOT NULL DEFAULT 'github.com',
        account        TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_notif_repo ON github_notifications(repo_full_name);
    CREATE INDEX IF NOT EXISTS idx_notif_owner ON github_notifications(repo_owner);

    -- Cached GitHub Actions workflow runs
    CREATE TABLE IF NOT EXISTS github_workflow_runs (
        id              TEXT PRIMARY KEY,
        repo_full_name  TEXT NOT NULL,
        workflow_name   TEXT,
        workflow_id     TEXT,
        workflow_path   TEXT,
        head_branch     TEXT,
        head_sha        TEXT,
        event           TEXT,
        status          TEXT,
        conclusion      TEXT,
        run_number      INTEGER,
        run_started_at  DATETIME,
        updated_at      DATETIME,
        html_url        TEXT,
        fetched_at      DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_wf_runs_repo ON github_workflow_runs(repo_full_name);
    CREATE INDEX IF NOT EXISTS idx_wf_runs_conclusion ON github_workflow_runs(repo_full_name, conclusion);

    -- Per-job details for a workflow run (identifies failing step + log excerpt)
    CREATE TABLE IF NOT EXISTS github_workflow_jobs (
        id              TEXT PRIMARY KEY,
        run_id          TEXT NOT NULL,
        repo_full_name  TEXT NOT NULL,
        name            TEXT,
        status          TEXT,
        conclusion      TEXT,
        started_at      DATETIME,
        completed_at    DATETIME,
        log_excerpt     TEXT,
        failing_step_name TEXT,
        error_highlights  TEXT,
        fetched_at      DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_wf_jobs_run ON github_workflow_jobs(run_id);

    -- Configurable LLM agent use cases
    CREATE TABLE IF NOT EXISTS agent_definitions (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        name          TEXT NOT NULL UNIQUE,
        description   TEXT,
        system_prompt TEXT NOT NULL,
        tools_allowed TEXT,
        created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Agent run sessions
    CREATE TABLE IF NOT EXISTS agent_sessions (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id      INTEGER NOT NULL REFERENCES agent_definitions(id),
        scope_type    TEXT NOT NULL,
        scope_value   TEXT,
        status        TEXT DEFAULT 'pending',
        started_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
        completed_at  DATETIME,
        summary       TEXT,
        raw_result    TEXT,
        provider          TEXT NOT NULL DEFAULT 'ollama',
        model             TEXT,
        parent_session_id INTEGER REFERENCES agent_sessions(id),
        cost_usd          REAL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_sessions_agent ON agent_sessions(agent_id);
    CREATE INDEX IF NOT EXISTS idx_agent_sessions_parent ON agent_sessions(parent_session_id);

    -- Structured findings emitted by an agent session
    CREATE TABLE IF NOT EXISTS agent_findings (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id    INTEGER NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        finding_type  TEXT NOT NULL,
        subject       TEXT,
        reason        TEXT,
        pattern       TEXT,
        action_type   TEXT,
        action_data   TEXT,
        approved      INTEGER,
        approved_at   DATETIME,
        executed_at   DATETIME,
        execution_error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_findings_session ON agent_findings(session_id);

    -- GitHub Actions secrets scanned per repo
    CREATE TABLE IF NOT EXISTS repo_secrets (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        github_repo_id INTEGER NOT NULL REFERENCES github_repos(id) ON DELETE CASCADE,
        secret_name    TEXT NOT NULL,
        scanned_at     DATETIME DEFAULT CURRENT_TIMESTAMP,
        created_at     TEXT DEFAULT NULL,
        updated_at     TEXT DEFAULT NULL,
        UNIQUE(github_repo_id, secret_name)
    );
    CREATE INDEX IF NOT EXISTS idx_repo_secrets_repo_id ON repo_secrets(github_repo_id);

    -- Orgs/repos favorited for extended secrets scanning
    CREATE TABLE IF NOT EXISTS secret_scan_favorites (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        target_type TEXT NOT NULL CHECK(target_type IN ('org', 'repo')),
        target_name TEXT NOT NULL UNIQUE,
        added_at    DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Source groups: named collections of local and/or remote repos
    CREATE TABLE IF NOT EXISTS groups (
        id                  INTEGER PRIMARY KEY AUTOINCREMENT,
        name                TEXT NOT NULL UNIQUE,
        ruddr_project_name  TEXT,
        ruddr_project_paths  TEXT,
        created_at          DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at          DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Local repos that belong to a group
    CREATE TABLE IF NOT EXISTS group_local_repos (
        group_id      INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        local_repo_id INTEGER NOT NULL REFERENCES local_repos(id) ON DELETE CASCADE,
        added_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (group_id, local_repo_id)
    );

    -- Remote GitHub repos that belong to a group
    CREATE TABLE IF NOT EXISTS group_github_repos (
        group_id       INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        github_repo_id INTEGER NOT NULL REFERENCES github_repos(id) ON DELETE CASCADE,
        added_at       DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (group_id, github_repo_id)
    );

    -- OneDrive root folders (one per entity/company)
    CREATE TABLE IF NOT EXISTS onedrive_roots (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        path     TEXT NOT NULL UNIQUE,
        label    TEXT NOT NULL,
        added_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Customer folder discovery result per (group × root)
    CREATE TABLE IF NOT EXISTS onedrive_customer_folders (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id      INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
        root_id       INTEGER NOT NULL REFERENCES onedrive_roots(id) ON DELETE CASCADE,
        folder_path   TEXT,
        status        TEXT NOT NULL DEFAULT 'not_found',
        discovered_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        scanned_at    DATETIME,
        UNIQUE(group_id, root_id)
    );
    CREATE INDEX IF NOT EXISTS idx_onedrive_cf_group ON onedrive_customer_folders(group_id);

    -- File metadata only (no content) — linked to a customer folder
    CREATE TABLE IF NOT EXISTS onedrive_files (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        folder_id     INTEGER NOT NULL REFERENCES onedrive_customer_folders(id) ON DELETE CASCADE,
        name          TEXT NOT NULL,
        extension     TEXT,
        relative_path TEXT NOT NULL,
        last_modified DATETIME,
        size_bytes    INTEGER,
        scanned_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(folder_id, relative_path)
    );
    CREATE INDEX IF NOT EXISTS idx_onedrive_files_folder ON onedrive_files(folder_id);

    -- Ruddr project list cache (persisted across restarts)
    CREATE TABLE IF NOT EXISTS ruddr_projects (
        name             TEXT NOT NULL,
        path             TEXT NOT NULL,
        note             TEXT,
        cloud_folder_url TEXT,
        cached_at        DATETIME DEFAULT CURRENT_TIMESTAMP,
        discovered_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (path)
    );

    -- Ruddr project budget cache (persisted across restarts so the Groups
    -- dashboard can render immediately without re-scraping on every open)
    CREATE TABLE IF NOT EXISTS ruddr_budgets (
        project_name              TEXT NOT NULL,
        project_url               TEXT,
        actual_billable_hours     TEXT,
        actual_non_billable_hours TEXT,
        actual_total_hours        TEXT,
        budget                    TEXT,
        budget_left               TEXT,
        note                      TEXT,
        cloud_folder_url          TEXT,
        fetched_at                DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (project_name)
    );

    -- Ruddr hours cache: one row per fetched week (the unit of fetching)
    CREATE TABLE IF NOT EXISTS ruddr_time_weeks (
        week_start           TEXT PRIMARY KEY,
        status               TEXT NOT NULL,
        total_minutes        INTEGER NOT NULL DEFAULT 0,
        approved_minutes     INTEGER NOT NULL DEFAULT 0,
        billable_minutes     INTEGER,
        non_billable_minutes INTEGER,
        internal_minutes     INTEGER,
        time_off_minutes     INTEGER,
        member_id            TEXT,
        error                TEXT,
        fetched_at           DATETIME NOT NULL
    );

    -- Ruddr hours cache: one row per Ruddr time entry of the logged-in member
    CREATE TABLE IF NOT EXISTS ruddr_time_entries (
        entry_id     TEXT PRIMARY KEY,
        entry_date   TEXT NOT NULL,
        week_start   TEXT NOT NULL,
        project_path TEXT NOT NULL,
        task_path    TEXT NOT NULL DEFAULT '',
        client_name  TEXT,
        project_name TEXT NOT NULL,
        task_name    TEXT,
        minutes      INTEGER NOT NULL,
        notes        TEXT,
        status_id    TEXT,
        type_id      TEXT,
        is_billable  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_ruddr_time_entries_week ON ruddr_time_entries(week_start);
    CREATE INDEX IF NOT EXISTS idx_ruddr_time_entries_project ON ruddr_time_entries(project_path, entry_date);

    -- Browser companion: reusable automation skills
    CREATE TABLE IF NOT EXISTS browser_skills (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        name              TEXT NOT NULL UNIQUE,
        description       TEXT,
        start_url         TEXT NOT NULL,
        instructions      TEXT NOT NULL,
        extract_selector  TEXT,
        interval_minutes  INTEGER,
        created_at        DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at        DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Browser companion: history of skill execution runs
    CREATE TABLE IF NOT EXISTS browser_skill_runs (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        skill_id        INTEGER NOT NULL REFERENCES browser_skills(id) ON DELETE CASCADE,
        status          TEXT DEFAULT 'pending',
        started_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
        completed_at    DATETIME,
        extracted_data  TEXT,
        error           TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_browser_skill_runs_skill ON browser_skill_runs(skill_id);

    -- Automatic dismissal log: tracks notifications dismissed automatically by Jarvis
    CREATE TABLE IF NOT EXISTS auto_dismiss_log (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        notification_id TEXT NOT NULL,
        dismissed_at    TEXT NOT NULL DEFAULT (datetime('now')),
        reason          TEXT NOT NULL,
        repo_full_name  TEXT,
        subject_title   TEXT,
        subject_type    TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_auto_dismiss_log_date ON auto_dismiss_log(dismissed_at);

    -- Cached OneNote page content (keyed by folder + relative path; stable across file rescans)
    CREATE TABLE IF NOT EXISTS onedrive_onenote_cache (
        id                  INTEGER PRIMARY KEY AUTOINCREMENT,
        folder_id           INTEGER NOT NULL,
        relative_path       TEXT NOT NULL,
        section_name        TEXT,
        page_index          INTEGER NOT NULL,
        page_level          INTEGER NOT NULL DEFAULT 1,
        page_title          TEXT,
        page_date           TEXT,
        page_last_modified  TEXT,
        page_content        TEXT,
        file_last_modified  TEXT,
        read_source         TEXT NOT NULL DEFAULT 'binary',
        cached_at           DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(folder_id, relative_path, page_index)
    );
    CREATE INDEX IF NOT EXISTS idx_onenote_cache_lookup ON onedrive_onenote_cache(folder_id, relative_path);
    CREATE INDEX IF NOT EXISTS idx_onenote_cache_modified ON onedrive_onenote_cache(page_last_modified);

    -- Last known review-readiness per PR linked to an active agent session;
    -- ready_notified_sha stops the "ready for review" toast repeating per commit.
    CREATE TABLE IF NOT EXISTS pr_readiness (
        repo_full_name      TEXT NOT NULL,
        pr_number           INTEGER NOT NULL,
        head_sha            TEXT NOT NULL,
        ready               INTEGER NOT NULL DEFAULT 0,
        waiting_on          TEXT,
        checked_at          TEXT NOT NULL,
        ready_notified_sha  TEXT,
        PRIMARY KEY (repo_full_name, pr_number)
    );

    -- Recent failed background task runs (kept across restarts).
    CREATE TABLE IF NOT EXISTS task_failures (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id    TEXT NOT NULL,
        failed_at  TEXT NOT NULL,
        error      TEXT NOT NULL
    );

    ${USAGE_SAMPLES_TABLE_SQL};

    ${CHAT_MESSAGES_TABLE_SQL};

    ${AOE_COST_TABLES_SQL};
    ${AUTO_DISMISS_DAILY_TABLE_SQL};
  `;
}

/**
 * Polled usage readings for the status-bar history dialog: GitHub rate limits
 * per token, Claude's windows, Copilot credits. One row per metric per poll;
 * `data` is JSON `{ series: [value, limit|null] }`, `at` is epoch ms.
 */
export const USAGE_SAMPLES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS usage_samples (
        metric TEXT NOT NULL,
        at     INTEGER NOT NULL,
        data   TEXT NOT NULL,
        PRIMARY KEY (metric, at)
    )`;

/**
 * What a PR cost in Agent of Empires (see services/aoe-pr-costs.ts), kept because sessions get deleted
 * and Azure is only asked for the last week. Dates are UTC days. `incomplete`: Azure could still change the amount.
 */
export const AOE_COST_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS aoe_session_usage (
    session_id     TEXT NOT NULL,
    date           TEXT NOT NULL,
    total_tokens   INTEGER NOT NULL,
    estimated_usd  REAL,
    repo_full_name TEXT,
    pr_number      INTEGER,
    PRIMARY KEY (session_id, date)
  );
  CREATE TABLE IF NOT EXISTS aoe_vm_costs (
    date       TEXT NOT NULL,
    currency   TEXT NOT NULL,
    amount     REAL NOT NULL,
    incomplete INTEGER NOT NULL,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (date, currency)
  )`;

/** Dismissals per UTC day and reason, for days whose auto_dismiss_log rows were rolled up. */
export const AUTO_DISMISS_DAILY_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS auto_dismiss_daily (
    day    TEXT NOT NULL,
    reason TEXT NOT NULL,
    count  INTEGER NOT NULL,
    PRIMARY KEY (day, reason)
  )`;

/** The single current plain chat conversation (position = order in the thread). */
export const CHAT_MESSAGES_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS chat_messages (
    position INTEGER PRIMARY KEY,
    role     TEXT NOT NULL,
    content  TEXT NOT NULL,
    display  TEXT
  )`;

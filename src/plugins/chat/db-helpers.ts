// ── Chat DB helpers ────────────────────────────────────────────────────────────
// Pure DB-query functions extracted from handler.ts so they can be unit-tested
// without requiring an electron mock.
import type { Database as SqlJsDatabase } from 'sql.js';
import { loadGitHubAuth } from '../../services/github-oauth';
import { listOrgs } from '../../services/github-discovery';
import { getIndexStatus, searchIndexedFiles, type FileKind } from '../../services/local-file-index';
import { semanticSearchLocalFiles, type EmbedFn, type SemanticSearchResult } from '../../services/semantic-search';

// ── System context builder ────────────────────────────────────────────────────

export function buildSystemContext(db: SqlJsDatabase): string {
  const lines: string[] = [
    'You are Jarvis, a personal GitHub repository assistant.',
    `Today's date: ${new Date().toISOString().slice(0, 10)}.`,
    'You have access to the user\'s GitHub data that has been indexed into a local database (snapshot shown below).',
    '',
    '**CRITICAL TOOL INSTRUCTIONS FOR ONENOTE & PROJECTS:**',
    'When the user asks ANY question about a customer group, customer notes, project meetings, decisions, ' +
    'or specific team information (e.g., "what notes about Acme Corp", "tell me about Northwind", ' +
    '"what did we decide on...", "meeting notes for..."), you MUST immediately call the search_onenote tool. ' +
    'When the user asks about project budgets, costs, spending, project economics, or financial status for a customer, ' +
    'call the search_project_budget tool. Do not ask for permission — search directly and combine results to give ' +
    'the user a complete picture of both notes AND financial data.',
    '',
    'EXAMPLES:',
    '- User: "what notes do you have about our acme corp customer?"',
    '  YOU: Call search_onenote with query="acme corp" and report findings.',
    '- User: "what are the budgets for acme corp projects?"',
    '  YOU: Call search_project_budget with group_name="acme corp" and report linked projects.',
    '- User: "give me a full update on acme corp"',
    '  YOU: Call BOTH search_onenote AND search_project_budget, then combine the results into a comprehensive summary.',
    '',
    'Help the user find repos, understand their codebase, and answer questions about their repositories.',
    'Be concise and helpful. When listing repos, use the full_name format (org/repo).',
    '',
    'IMPORTANT — when the indexed data is insufficient to answer a question fully:',
    '1. Tell the user clearly what you do and do not know based on the current snapshot.',
    '2. Specify exactly which additional data would be needed, choosing from this list of fields',
    '   not yet stored in the database:',
    '   - Repository topics / tags',
    '   - README content',
    '   - Open issue count and recent issue titles',
    '   - Open pull-request count',
    '   - Contributor list',
    '   - CI/CD workflow names and last-run status',
    '   - Release tags and latest release date',
    '   - Primary programming language breakdown (beyond the single "language" field)',
    '   - Repository size (disk / LOC estimate)',
    '   - Branch protection rules',
    '3. Suggest the user enables discovery for any organisation that is currently excluded,',
    '   if the missing repos are likely there.',
    'Do NOT fabricate data that is not present in the snapshot below.',
    '',
  ];

  const auth = loadGitHubAuth(db);
  if (auth?.login) lines.push(`GitHub user: ${auth.login}`);

  const { orgs, directRepoCount, starredRepoCount } = listOrgs(db);
  const enabledOrgs = orgs.filter(o => o.discoveryEnabled);
  const disabledOrgs = orgs.filter(o => !o.discoveryEnabled);
  const totalRepos = enabledOrgs.reduce((s, o) => s + o.repoCount, 0) + directRepoCount;
  if (enabledOrgs.length > 0) {
    lines.push(`Organizations (${enabledOrgs.length}): ${enabledOrgs.slice(0, 20).map(o => `${o.login} (${o.repoCount} repos)`).join(', ')}`);
  }
  if (disabledOrgs.length > 0) {
    lines.push(`Excluded organizations (discovery disabled): ${disabledOrgs.map(o => o.login).join(', ')}`);
  }
  lines.push(`Total repositories indexed: ${totalRepos}`);
  if (starredRepoCount > 0) lines.push(`Starred repositories: ${starredRepoCount}`);
  if (directRepoCount > 0) lines.push(`Personal/collaborator repositories: ${directRepoCount}`);
  lines.push('');

  const stmt = db.prepare(
    `SELECT r.full_name, r.language, r.description, r.archived, r.fork, r.starred
     FROM github_repos r
     WHERE r.org_id IS NULL
        OR r.org_id IN (SELECT id FROM github_orgs WHERE discovery_enabled = 1)
     ORDER BY r.last_pushed_at DESC LIMIT 40`,
  );
  type RepoRow = { full_name: string; language: string | null; description: string | null; archived: number; fork: number; starred: number };
  const recent: RepoRow[] = [];
  while (stmt.step()) recent.push(stmt.getAsObject() as RepoRow);
  stmt.free();

  if (recent.length > 0) {
    lines.push(`Recently active repositories (${recent.length} shown of ${totalRepos} total):`);
    for (const r of recent) {
      const meta: string[] = [];
      if (r.language) meta.push(r.language);
      if (r.fork) meta.push('fork');
      if (r.archived) meta.push('archived');
      if (r.starred) meta.push('starred');
      const metaStr = meta.length > 0 ? ` [${meta.join(', ')}]` : '';
      const desc = r.description ? `: ${r.description.slice(0, 80)}` : '';
      lines.push(`- ${r.full_name}${metaStr}${desc}`);
    }
  }

  // Secrets — embed inline when dataset is small enough, otherwise hint to use the tool
  const secretsStmt = db.prepare(
    `SELECT r.full_name, s.secret_name
     FROM repo_secrets s
     JOIN github_repos r ON r.id = s.github_repo_id
     ORDER BY r.full_name, s.secret_name`,
  );
  const secretRows: { full_name: string; secret_name: string }[] = [];
  try {
    while (secretsStmt.step()) secretRows.push(secretsStmt.getAsObject() as { full_name: string; secret_name: string });
  } finally {
    secretsStmt.free();
  }

  if (secretRows.length > 0) {
    lines.push('');
    const byRepo = new Map<string, string[]>();
    for (const s of secretRows) {
      const list = byRepo.get(s.full_name) ?? [];
      list.push(s.secret_name);
      byRepo.set(s.full_name, list);
    }
    lines.push(`GitHub Actions secrets (${secretRows.length} total across ${byRepo.size} repos):`);
    for (const [repo, names] of byRepo) {
      lines.push(`- ${repo}: ${names.join(', ')}`);
    }
  } else {
    // Check if table exists and scan has been run with zero results
    try {
      const check = db.exec('SELECT COUNT(*) FROM repo_secrets');
      if (check.length > 0) {
        lines.push('');
        lines.push('GitHub Actions secrets: scan has been run, 0 secrets found.');
      }
    } catch {
      // table doesn't exist yet, omit the section
    }
  }

  // OneNote cache summary — tell the LLM this data exists and is searchable
  try {
    const onStmt = db.prepare(
      `SELECT COUNT(*) as page_count,
              COUNT(DISTINCT c.folder_id || '|' || c.relative_path) as section_count,
              COUNT(DISTINCT cf.group_id) as group_count
       FROM onedrive_onenote_cache c
       JOIN onedrive_customer_folders cf ON cf.id = c.folder_id`,
    );
    if (onStmt.step()) {
      const r = onStmt.getAsObject() as { page_count: number; section_count: number; group_count: number };
      if (r.page_count > 0) {
        lines.push('');
        lines.push(
          `OneNote pages cached: ${r.page_count} pages across ${r.section_count} section(s) in ${r.group_count} group(s). ` +
          'You have access to the search_onenote tool. Use it to query these cached notes whenever the user asks about ' +
          'project-specific information, customer notes, meeting minutes, decisions, requirements, or anything that might be ' +
          'documented in OneNote. Do NOT ask for permission — automatically search and report findings to the user.',
        );
      }
    }
    onStmt.free();
  } catch {
    // table not yet created in older DB; skip
  }

  // Available skills and reference documentation
  lines.push('');
  lines.push('AVAILABLE SKILLS:');
  lines.push('- check-db: Inspect the live Jarvis SQLite database schema version and table list.');
  lines.push('- onenote-caching: Two-tier caching strategy for OneNote notebooks (live COM API + fallback to local backups). ' +
    'Reference this when answering questions about OneNote integration, debugging cache issues, or understanding how live notebook data is fetched.');

  return lines.join('\n');
}

// ── Repo search ───────────────────────────────────────────────────────────────

interface RepoSearchRow {
  full_name: string;
  language: string | null;
  description: string | null;
  archived: number;
  fork: number;
  starred: number;
  private: number;
}

export function searchReposForChat(db: SqlJsDatabase, query: string): string {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'No search terms provided.';

  const conditions = words.map(() =>
    `(LOWER(r.full_name) LIKE ? OR LOWER(COALESCE(r.description,'')) LIKE ? OR LOWER(COALESCE(r.language,'')) LIKE ?)`,
  ).join(' AND ');
  const params = words.flatMap(w => [`%${w}%`, `%${w}%`, `%${w}%`]);

  const sql = `
    SELECT r.full_name, r.language, r.description, r.archived, r.fork, r.starred, r.private
    FROM github_repos r
    WHERE (r.org_id IS NULL OR r.org_id IN (SELECT id FROM github_orgs WHERE discovery_enabled = 1))
      AND ${conditions}
    ORDER BY r.last_pushed_at DESC
    LIMIT 20`;

  const stmt = db.prepare(sql);
  const rows: RepoSearchRow[] = [];
  try {
    stmt.bind(params);
    while (stmt.step()) rows.push(stmt.getAsObject() as unknown as RepoSearchRow);
  } finally {
    stmt.free();
  }

  if (rows.length === 0) return `No repositories found matching: ${query}`;

  const lines = [`Found ${rows.length} repositor${rows.length === 1 ? 'y' : 'ies'} matching "${query}":`];
  for (const r of rows) {
    const meta: string[] = [];
    if (r.language) meta.push(r.language);
    if (r.private) meta.push('private');
    if (r.fork) meta.push('fork');
    if (r.archived) meta.push('archived');
    if (r.starred) meta.push('starred');
    const metaStr = meta.length > 0 ? ` [${meta.join(', ')}]` : '';
    const desc = r.description ? `: ${r.description.slice(0, 100)}` : '';
    lines.push(`- ${r.full_name}${metaStr}${desc}`);
  }
  return lines.join('\n');
}

// ── Secrets search ────────────────────────────────────────────────────────────

export function searchSecretsForChat(db: SqlJsDatabase, pattern: string): string {
  if (!pattern.trim()) return 'No pattern provided.';

  const stmt = db.prepare(
    `SELECT r.full_name, s.secret_name
     FROM repo_secrets s
     JOIN github_repos r ON r.id = s.github_repo_id
     WHERE LOWER(s.secret_name) LIKE LOWER(?)
     ORDER BY r.full_name, s.secret_name`,
  );
  const rows: { full_name: string; secret_name: string }[] = [];
  try {
    stmt.bind([`%${pattern}%`]);
    while (stmt.step()) rows.push(stmt.getAsObject() as { full_name: string; secret_name: string });
  } finally {
    stmt.free();
  }

  if (rows.length === 0) {
    const countStmt = db.prepare('SELECT COUNT(*) as cnt FROM repo_secrets');
    countStmt.step();
    const total = (countStmt.getAsObject() as { cnt: number }).cnt;
    countStmt.free();
    if (total === 0) return 'No secrets have been scanned yet. Ask the user to run a secrets scan first.';
    return `No secrets matching "${pattern}" found across ${total} scanned secret(s).`;
  }

  const byRepo = new Map<string, string[]>();
  for (const r of rows) {
    const list = byRepo.get(r.full_name) ?? [];
    list.push(r.secret_name);
    byRepo.set(r.full_name, list);
  }

  const lines = [`Found ${rows.length} secret(s) matching "${pattern}" across ${byRepo.size} repo(s):`];
  for (const [repo, secrets] of byRepo) {
    lines.push(`- ${repo}: ${secrets.join(', ')}`);
  }
  return lines.join('\n');
}

// ── OneNote search ────────────────────────────────────────────────────────────

const ONENOTE_SNIPPET_LENGTH = 400;

// Common English stop words to filter from search queries
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have', 'he', 'her',
  'hers', 'him', 'his', 'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'me', 'my', 'of',
  'on', 'or', 'our', 'she', 'that', 'the', 'to', 'was', 'what', 'which', 'who', 'why', 'you',
  'your', 'do', 'does', 'did', 'will', 'would', 'could', 'should', 'can', 'may', 'might',
  'must', 'notes', 'information', 'details', 'tell', 'about', 'give', 'provide', 'show',
]);

/**
 * Search cached OneNote pages for content matching all words in `query`.
 * Returns up to 10 pages with a short content snippet around the first match.
 * Optionally filter to a specific group name.
 * 
 * Stop words (a, the, what, do, etc.) are automatically filtered out.
 */
export function searchOneNoteForChat(db: SqlJsDatabase, query: string, groupName?: string, since?: string): string {
  let words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  // Remove stop words to focus on content words
  words = words.filter(w => !STOP_WORDS.has(w));
  if (words.length === 0) return 'No search terms provided.';

  // Build WHERE clauses: every word must appear in title OR content
  const wordConditions = words.map(() =>
    `(LOWER(COALESCE(c.page_title,'')) LIKE ? OR LOWER(COALESCE(c.page_content,'')) LIKE ?)`,
  ).join(' AND ');
  const wordParams = words.flatMap(w => [`%${w}%`, `%${w}%`]);

  const groupFilter = groupName ? 'AND LOWER(g.name) LIKE LOWER(?)' : '';
  const groupParams = groupName ? [`%${groupName}%`] : [];

  const sinceFilter = since ? 'AND c.page_last_modified >= ?' : '';
  const sinceParams = since ? [since] : [];

  const sql = `
    SELECT g.name AS group_name,
           c.section_name,
           c.page_level,
           c.page_title,
           c.page_date,
           c.page_last_modified,
           SUBSTR(c.page_content, 1, ${ONENOTE_SNIPPET_LENGTH * 3}) AS raw_content
    FROM onedrive_onenote_cache c
    JOIN onedrive_customer_folders cf ON cf.id = c.folder_id
    JOIN groups g ON g.id = cf.group_id
    WHERE ${wordConditions}
    ${groupFilter}
    ${sinceFilter}
    ORDER BY c.page_last_modified DESC, g.name, c.section_name, c.page_index
    LIMIT 10`;

  const stmt = db.prepare(sql);
  type Row = { group_name: string; section_name: string | null; page_level: number; page_title: string | null; page_date: string | null; page_last_modified: string | null; raw_content: string | null };
  const rows: Row[] = [];
  try {
    stmt.bind([...wordParams, ...groupParams, ...sinceParams]);
    while (stmt.step()) rows.push(stmt.getAsObject() as unknown as Row);
  } finally {
    stmt.free();
  }

  if (rows.length === 0) {
    const hint = groupName ? ` in group "${groupName}"` : '';
    const dateHint = since ? ` since ${since}` : '';
    return `No OneNote pages found matching "${query}"${hint}${dateHint}. Try broader terms or check that files have been cached via the OneDrive panel.`;
  }

  const lines = [`Found ${rows.length} OneNote page(s) matching "${query}":`];
  for (const r of rows) {
    const levelPrefix = r.page_level > 1 ? `${'  '.repeat(r.page_level - 1)}↳ ` : '';
    const section = r.section_name ? ` › ${r.section_name}` : '';
    const title = r.page_title || '(untitled)';
    const modified = r.page_last_modified ? ` [modified: ${r.page_last_modified.slice(0, 10)}]` : '';
    const date = r.page_date ? ` (${r.page_date})` : '';
    lines.push(`\n[${r.group_name}${section}] ${levelPrefix}${title}${date}${modified}`);

    // Extract a short snippet around the first matching word
    const content = r.raw_content ?? '';
    const lower = content.toLowerCase();
    let snippetStart = 0;
    for (const w of words) {
      const idx = lower.indexOf(w);
      if (idx !== -1) {
        snippetStart = Math.max(0, idx - 60);
        break;
      }
    }
    const snippet = content.slice(snippetStart, snippetStart + ONENOTE_SNIPPET_LENGTH).trim();
    if (snippet) {
      const prefix = snippetStart > 0 ? '…' : '';
      const suffix = snippetStart + ONENOTE_SNIPPET_LENGTH < content.length ? '…' : '';
      lines.push(`  ${prefix}${snippet}${suffix}`);
    }
  }
  return lines.join('\n');
}

// ── Project Budget & Actuals Search ───────────────────────────────────────

/**
 * Search for projects linked to a customer group and retrieve budget/actuals metadata.
 * Returns linked project names, paths, and notes.
 * Actual budget/actuals details are typically in the cloud folder URLs (Rudder, finance system).
 */
export function searchProjectBudgetForChat(db: SqlJsDatabase, groupName: string): string {
  // Search for a group by name
  const groupStmt = db.prepare(`
    SELECT id, name, ruddr_project_name, ruddr_project_paths 
    FROM groups 
    WHERE LOWER(name) LIKE LOWER(?)
  `);

  const groupStmt_param = `%${groupName}%`;
  groupStmt.bind([groupStmt_param]);

  if (!groupStmt.step()) {
    groupStmt.free();
    return `No group found matching "${groupName}". Try a different customer name.`;
  }

  const group = groupStmt.getAsObject() as {
    id: number;
    name: string;
    ruddr_project_name: string | null;
    ruddr_project_paths: string | null;
  };
  groupStmt.free();

  const lines = [`**Project Information for ${group.name}:**`];

  if (!group.ruddr_project_name) {
    lines.push('\nNo projects linked to this group yet.');
    return lines.join('\n');
  }

  try {
    const projectNames: string[] = JSON.parse(group.ruddr_project_name);

    const projectStmt = db.prepare(`
      SELECT name, path, note
      FROM ruddr_projects
      WHERE name IN (${projectNames.map(() => '?').join(',')})
      ORDER BY name
    `);
    projectStmt.bind(projectNames);

    const projects: Array<{ name: string; path: string; note: string | null }> = [];
    while (projectStmt.step()) {
      projects.push(projectStmt.getAsObject() as typeof projects[0]);
    }
    projectStmt.free();

    if (projects.length === 0) {
      lines.push('\nNo projects found in the database.');
      return lines.join('\n');
    }

    lines.push(`\n**Linked Projects (${projects.length}):**`);
    for (const p of projects) {
      const note = p.note ? ` — ${p.note}` : '';
      lines.push(`- **${p.name}**${note}`);
    }

    lines.push(
      '\n**Budget & Actuals:** These are tracked in your project management system ' +
      '(Rudder, Jira, finance tools, etc.). ' +
      'For detailed financial breakdowns, check the project pages in your Rudder or finance dashboard.',
    );

    return lines.join('\n');
  } catch (e) {
    lines.push(`\nError parsing project data: ${String(e)}`);
    return lines.join('\n');
  }
}

const FILE_KINDS: readonly FileKind[] = ['script', 'doc', 'config', 'source', 'other'];

/** Search the local file index and format hits as a compact text block for the model. */
export function searchFilesForChat(
  indexDb: SqlJsDatabase | null,
  query: string,
  opts: { repoPath?: string; kind?: string; limit?: number } = {},
): string {
  if (!query.trim()) return 'No search terms provided.';
  const notBuilt = 'The local file index has not been built yet. Let the local repo scan finish (Local Repos step), then try again.';
  if (!indexDb) return notBuilt;
  const status = getIndexStatus(indexDb);
  if (status.fileCount === 0) return notBuilt;

  const kind = FILE_KINDS.find(k => k === opts.kind);
  const hits = searchIndexedFiles(indexDb, query, {
    repoPath: opts.repoPath || undefined,
    kind,
    limit: Math.min(Math.max(Math.floor(opts.limit ?? 10), 1), 20),
  });
  if (hits.length === 0) {
    return `No indexed files match "${query}" (index last updated ${status.lastRunAt ?? 'unknown'}). Try fewer or different words.`;
  }
  const lines = [`Found ${hits.length} file${hits.length === 1 ? '' : 's'} matching "${query}" (index last updated ${status.lastRunAt ?? 'unknown'}):`];
  for (const h of hits) {
    const snippet = h.snippet.replace(/\s+/g, ' ').trim().slice(0, 160);
    lines.push(`- ${h.absolutePath} [${h.repoName ?? 'unknown repo'}, ${h.kind}]${snippet ? `: ${snippet}` : ''}`);
  }
  return lines.join('\n');
}

// ── Semantic file search ──────────────────────────────────────────────────────

/** Format a semantic-search result (or its full-text fallback) for the model. */
export function formatSemanticHitsForChat(result: SemanticSearchResult): string {
  const notBuilt = 'The local file index has not been built yet. Let the local repo scan finish (Local Repos step), then try again.';
  if (!result.indexAvailable) return notBuilt;
  if (result.hits.length === 0) {
    if (result.mode === 'semantic') {
      return `No indexed files are semantically similar to "${result.query}" (model ${result.model ?? 'unknown'}). Try different words.`;
    }
    return `No indexed files match "${result.query}" (full-text fallback — no embedding model available). Try fewer or different words.`;
  }
  const modeNote = result.mode === 'semantic'
    ? `semantic, model ${result.model ?? 'unknown'}`
    : 'full-text fallback (embeddings unavailable)';
  const lines = [`Found ${result.hits.length} file${result.hits.length === 1 ? '' : 's'} matching "${result.query}" [${modeNote}]:`];
  for (const h of result.hits) {
    const score = h.score != null ? ` ${(h.score * 100).toFixed(0)}%` : '';
    const snippet = h.snippet.replace(/\s+/g, ' ').trim().slice(0, 160);
    lines.push(`- ${h.absolutePath} [${h.repoName ?? 'unknown repo'}, ${h.kind}]${score}${snippet ? `: ${snippet}` : ''}`);
  }
  return lines.join('\n');
}

/**
 * Semantic search over embedded file chunks for chat answers. `embed`/`model`
 * come from the local Ollama; when they are missing the search falls back to
 * full-text inside semanticSearchLocalFiles.
 */
export async function semanticSearchFilesForChat(
  indexDb: SqlJsDatabase | null,
  query: string,
  opts: { embed?: EmbedFn; model?: string | null; repoPath?: string; limit?: number } = {},
): Promise<string> {
  if (!query.trim()) return 'No search terms provided.';
  const result = await semanticSearchLocalFiles(indexDb, query, {
    repoPath: opts.repoPath || undefined,
    limit: Math.min(Math.max(Math.floor(opts.limit ?? 10), 1), 20),
    model: opts.model ?? null,
    embed: opts.embed,
  });
  return formatSemanticHitsForChat(result);
}

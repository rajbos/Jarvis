import { contextBridge, ipcRenderer } from 'electron';
import type { DiscoveryProgress, LocalIndexProgress, LocalScanProgress, SecretsScanProgress, OAuthResult, RuddrHoursStatus } from '../plugins/types';
import type {
  AgentSessionStartingPayload,
  AgentAnalysisCompletePayload,
  AgentPhase2ErrorPayload,
  AgentSessionCompletePayload,
  AgentSessionErrorPayload,
  AgentSessionCancelledPayload,
  AgentDebugContextPayload,
  NewRuddrProjectsPayload,
  BrowserExtensionConnectedPayload,
  UpdateState,
  DiagnosticReport,
} from '../types/ipc-payloads';

contextBridge.exposeInMainWorld('jarvis', {
  getPreferences: () => ipcRenderer.invoke('app:get-preferences'),
  setPreferences: (prefs: Record<string, unknown>) => ipcRenderer.invoke('app:set-preferences', prefs),
  getStartupSettings: () => ipcRenderer.invoke('app:get-startup-settings'),
  getAboutInfo: () => ipcRenderer.invoke('app:get-about-info'),
  getUpdateState: () => ipcRenderer.invoke('updates:get-state'),
  checkForUpdatesNow: () => ipcRenderer.invoke('updates:check'),
  installUpdate: () => ipcRenderer.invoke('updates:install'),
  getDiagnosticLogTail: (filter?: string, maxLines?: number) => ipcRenderer.invoke('diagnostics:log-tail', filter, maxLines),
  openAppLog: () => ipcRenderer.invoke('diagnostics:open-log'),
  onUpdateState: (callback: (state: UpdateState) => void) => {
    const listener = (_event: unknown, state: UpdateState) => callback(state);
    ipcRenderer.on('updates:state', listener);
    return () => { ipcRenderer.removeListener('updates:state', listener); };
  },
  setStartupSettings: (settings: { openAtLogin: boolean; startMinimized: boolean }) =>
    ipcRenderer.invoke('app:set-startup-settings', settings),
  checkOllama: () => ipcRenderer.invoke('ollama:status'),
  getSelectedOllamaModel: () => ipcRenderer.invoke('ollama:get-selected-model'),
  setSelectedOllamaModel: (modelName: string) => ipcRenderer.invoke('ollama:set-selected-model', modelName),
  sendChatMessage: (messages: Array<{ role: string; content: string }>) =>
    ipcRenderer.invoke('chat:send', messages),
  abortChat: () => ipcRenderer.invoke('chat:abort'),
  loadChatHistory: () => ipcRenderer.invoke('chat:load-history'),
  saveChatHistory: (messages: unknown[]) => ipcRenderer.invoke('chat:save-history', messages),
  clearChatHistory: () => ipcRenderer.invoke('chat:clear-history'),
  onChatToken: (callback: (token: string) => void) => {
    const listener = (_event: unknown, token: string) => callback(token);
    ipcRenderer.on('chat:token', listener);
    return () => { ipcRenderer.removeListener('chat:token', listener); };
  },
  onChatDone: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('chat:done', listener);
    return () => { ipcRenderer.removeListener('chat:done', listener); };
  },
  onChatError: (callback: (error: string) => void) => {
    const listener = (_event: unknown, error: string) => callback(error);
    ipcRenderer.on('chat:error', listener);
    return () => { ipcRenderer.removeListener('chat:error', listener); };
  },
  startGitHubOAuth: (opts?: { additional?: boolean }) => ipcRenderer.invoke('github:start-oauth', opts),
  cancelGitHubOAuth: () => ipcRenderer.invoke('github:cancel-oauth'),
  getGitHubOAuthStatus: () => ipcRenderer.invoke('github:oauth-status'),
  getDiscoveryStatus: () => ipcRenderer.invoke('github:discovery-status'),
  startPatDiscovery: () => ipcRenderer.invoke('github:start-pat-discovery'),
  listOrgs: () => ipcRenderer.invoke('github:list-orgs'),
  setOrgEnabled: (orgLogin: string, enabled: boolean) =>
    ipcRenderer.invoke('github:set-org-enabled', orgLogin, enabled),
  approveLargeOrg: (orgLogin: string, approved: boolean) =>
    ipcRenderer.invoke('github:approve-large-org', orgLogin, approved),
  savePat: (pat: string) => ipcRenderer.invoke('github:save-pat', pat),
  deletePat: () => ipcRenderer.invoke('github:delete-pat'),
  getPatStatus: () => ipcRenderer.invoke('github:pat-status'),
  openSettings: () => ipcRenderer.invoke('app:open-settings'),
  logout: () => ipcRenderer.invoke('github:logout'),
  startOAuthDiscovery: () => ipcRenderer.invoke('github:start-oauth-discovery'),
  searchRepos: (query: string) => ipcRenderer.invoke('github:search-repos', query),
  listReposForOrg: (orgLogin: string | null) => ipcRenderer.invoke('github:list-repos-for-org', orgLogin),
  listStarred: () => ipcRenderer.invoke('github:list-starred'),
  openUrl: (url: string) => ipcRenderer.invoke('github:open-url', url),
  fetchNotifications: () => ipcRenderer.invoke('github:fetch-notifications'),
  getNotificationCounts: () => ipcRenderer.invoke('github:notification-counts'),
  fetchNotificationsForOwner: (owner: string) =>
    ipcRenderer.invoke('github:fetch-notifications-for-owner', owner),
  fetchNotificationsForRepo: (repoFullName: string) =>
    ipcRenderer.invoke('github:fetch-notifications-for-repo', repoFullName),
  listNotificationsForRepo: (repoFullName: string) =>
    ipcRenderer.invoke('github:list-notifications-for-repo', repoFullName),
  listNotificationsForOwner: (owner: string) =>
    ipcRenderer.invoke('github:list-notifications-for-owner', owner),
  listNotificationsForStarred: () =>
    ipcRenderer.invoke('github:list-notifications-for-starred'),
  dismissNotification: (id: string) =>
    ipcRenderer.invoke('github:dismiss-notification', id),
  getRunUrlForCheckSuite: (checkSuiteApiUrl: string) =>
    ipcRenderer.invoke('github:get-run-url-for-check-suite', checkSuiteApiUrl),
  githubGetIssueState: (subjectUrl: string) =>
    ipcRenderer.invoke('github:get-issue-state', subjectUrl),
  // Local repos
  localGetFolders: () => ipcRenderer.invoke('local:get-folders'),
  localAddFolder: (folderPath?: string) => ipcRenderer.invoke('local:add-folder', folderPath),
  localRemoveFolder: (folderPath: string) => ipcRenderer.invoke('local:remove-folder', folderPath),
  localGetScanStatus: () => ipcRenderer.invoke('local:get-scan-status'),
  localStartScan: () => ipcRenderer.invoke('local:start-scan'),
  localGetIndexStatus: () => ipcRenderer.invoke('local:get-index-status'),
  mcpGetClientConfig: () => ipcRenderer.invoke('mcp:get-client-config'),
  localStartIndex: () => ipcRenderer.invoke('local:start-index'),
  localSearchFiles: (query: string, opts?: { repoPath?: string; kind?: string; limit?: number }) =>
    ipcRenderer.invoke('local:search-files', query, opts),
  localSemanticSearch: (query: string, opts?: { repoPath?: string; limit?: number }) =>
    ipcRenderer.invoke('local:semantic-search', query, opts),
  localListRepos: () => ipcRenderer.invoke('local:list-repos'),
  localListReposForFolder: (folderPath: string) => ipcRenderer.invoke('local:list-repos-for-folder', folderPath),
  localOpenFolder: (folderPath: string) => ipcRenderer.invoke('local:open-folder', folderPath),
  localOpenTerminal: (folderPath: string) => ipcRenderer.invoke('local:open-terminal', folderPath),
  localGetPruneCandidates: (repoPath: string) => ipcRenderer.invoke('local:get-prune-candidates', repoPath),
  localPrune: (repoPath: string, items: unknown) => ipcRenderer.invoke('local:prune', repoPath, items),
  // Secrets
  scanRepoSecrets: () => ipcRenderer.invoke('secrets:scan'),
  listAllSecrets: () => ipcRenderer.invoke('secrets:list-all'),
  listSecretFavorites: () => ipcRenderer.invoke('secrets:list-favorites'),
  addSecretFavorite: (targetType: string, targetName: string) => ipcRenderer.invoke('secrets:add-favorite', targetType, targetName),
  removeSecretFavorite: (targetName: string) => ipcRenderer.invoke('secrets:remove-favorite', targetName),
  setOrgSecretScan: (orgLogin: string, enabled: boolean | null) => ipcRenderer.invoke('secrets:set-org-scan', orgLogin, enabled),
  onSecretsProgress: (callback: (progress: SecretsScanProgress) => void) => {
    const listener = (_event: unknown, progress: SecretsScanProgress) => callback(progress);
    ipcRenderer.on('secrets:scan-progress', listener);
    return () => { ipcRenderer.removeListener('secrets:scan-progress', listener); };
  },
  onShowDiagnostic: (callback: (report: DiagnosticReport) => void) => {
    const listener = (_event: unknown, report: DiagnosticReport) => callback(report);
    ipcRenderer.on('diagnostics:show', listener);
    return () => { ipcRenderer.removeListener('diagnostics:show', listener); };
  },
  onSystemResumed: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('app:resumed', listener);
    return () => { ipcRenderer.removeListener('app:resumed', listener); };
  },
  onOpenChat: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('chat:open', listener);
    return () => { ipcRenderer.removeListener('chat:open', listener); };
  },
  onOAuthComplete: (callback: (result: OAuthResult) => void) => {
    const listener = (_event: unknown, result: OAuthResult) => callback(result);
    ipcRenderer.on('github:oauth-complete', listener);
    return () => { ipcRenderer.removeListener('github:oauth-complete', listener); };
  },
  onPatExpired: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('github:pat-expired', listener);
    return () => { ipcRenderer.removeListener('github:pat-expired', listener); };
  },
  onOAuthExpired: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('github:oauth-expired', listener);
    return () => { ipcRenderer.removeListener('github:oauth-expired', listener); };
  },
  onPatStatusChanged: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('github:pat-status-changed', listener);
    return () => { ipcRenderer.removeListener('github:pat-status-changed', listener); };
  },
  onDiscoveryProgress: (callback: (progress: DiscoveryProgress) => void) => {
    const listener = (_event: unknown, progress: DiscoveryProgress) => callback(progress);
    ipcRenderer.on('github:discovery-progress', listener);
    return () => { ipcRenderer.removeListener('github:discovery-progress', listener); };
  },
  onDiscoveryComplete: (callback: (progress: DiscoveryProgress) => void) => {
    const listener = (_event: unknown, progress: DiscoveryProgress) => callback(progress);
    ipcRenderer.on('github:discovery-complete', listener);
    return () => { ipcRenderer.removeListener('github:discovery-complete', listener); };
  },
  onLocalScanProgress: (callback: (progress: LocalScanProgress) => void) => {
    const listener = (_event: unknown, progress: LocalScanProgress) => callback(progress);
    ipcRenderer.on('local:scan-progress', listener);
    return () => { ipcRenderer.removeListener('local:scan-progress', listener); };
  },
  onLocalScanComplete: (callback: (progress: LocalScanProgress) => void) => {
    const listener = (_event: unknown, progress: LocalScanProgress) => callback(progress);
    ipcRenderer.on('local:scan-complete', listener);
    return () => { ipcRenderer.removeListener('local:scan-complete', listener); };
  },
  onLocalIndexProgress: (callback: (progress: LocalIndexProgress) => void) => {
    const listener = (_event: unknown, progress: LocalIndexProgress) => callback(progress);
    ipcRenderer.on('local:index-progress', listener);
    return () => { ipcRenderer.removeListener('local:index-progress', listener); };
  },
  onLocalIndexComplete: (callback: (progress: LocalIndexProgress) => void) => {
    const listener = (_event: unknown, progress: LocalIndexProgress) => callback(progress);
    ipcRenderer.on('local:index-complete', listener);
    return () => { ipcRenderer.removeListener('local:index-complete', listener); };
  },
  // Agents
  agentsList: () => ipcRenderer.invoke('agents:list'),
  agentsUpdate: (agentId: number, systemPrompt: string) =>
    ipcRenderer.invoke('agents:update', agentId, systemPrompt),
  agentsRun: (agentId: number, scopeType: 'repo' | 'org' | 'global', scopeValue: string, workflowFilter?: string) =>
    ipcRenderer.invoke('agents:run', agentId, scopeType, scopeValue, workflowFilter),
  agentsGetSession: (sessionId: number) => ipcRenderer.invoke('agents:get-session', sessionId),
  agentsApproveFinding: (findingId: number) => ipcRenderer.invoke('agents:approve-finding', findingId),
  agentsRejectFinding: (findingId: number) => ipcRenderer.invoke('agents:reject-finding', findingId),
  agentsExecuteFinding: (findingId: number) => ipcRenderer.invoke('agents:execute-finding', findingId),
  agentsEscalationReadiness: (repoFullName: string) => ipcRenderer.invoke('agents:escalation-readiness', repoFullName),
  agentsEscalate: (sourceSessionId: number) => ipcRenderer.invoke('agents:escalate', sourceSessionId),
  agentsCancel: (sessionId: number) => ipcRenderer.invoke('agents:cancel', sessionId),
  agentsCheckCopilotAvailability: (repoFullName: string) =>
    ipcRenderer.invoke('agents:check-copilot-availability', repoFullName),
  onAgentSessionStarting: (callback: (data: AgentSessionStartingPayload) => void) => {
    const listener = (_event: unknown, data: AgentSessionStartingPayload) => callback(data);
    ipcRenderer.on('agent:session-starting', listener);
    return () => { ipcRenderer.removeListener('agent:session-starting', listener); };
  },
  onAgentToken: (callback: (token: string) => void) => {
    const listener = (_event: unknown, token: string) => callback(token);
    ipcRenderer.on('agent:token', listener);
    return () => { ipcRenderer.removeListener('agent:token', listener); };
  },
  onAgentAnalysisComplete: (callback: (data: AgentAnalysisCompletePayload) => void) => {
    const listener = (_event: unknown, data: AgentAnalysisCompletePayload) => callback(data);
    ipcRenderer.on('agent:analysis-complete', listener);
    return () => { ipcRenderer.removeListener('agent:analysis-complete', listener); };
  },
  onAgentPhase2Error: (callback: (data: AgentPhase2ErrorPayload) => void) => {
    const listener = (_event: unknown, data: AgentPhase2ErrorPayload) => callback(data);
    ipcRenderer.on('agent:phase2-error', listener);
    return () => { ipcRenderer.removeListener('agent:phase2-error', listener); };
  },
  onAgentSessionComplete: (callback: (result: AgentSessionCompletePayload) => void) => {
    const listener = (_event: unknown, result: AgentSessionCompletePayload) => callback(result);
    ipcRenderer.on('agent:session-complete', listener);
    return () => { ipcRenderer.removeListener('agent:session-complete', listener); };
  },
  onAgentSessionCancelled: (callback: (data: AgentSessionCancelledPayload) => void) => {
    const listener = (_event: unknown, data: AgentSessionCancelledPayload) => callback(data);
    ipcRenderer.on('agent:session-cancelled', listener);
    return () => { ipcRenderer.removeListener('agent:session-cancelled', listener); };
  },
  onAgentSessionError: (callback: (error: AgentSessionErrorPayload) => void) => {
    const listener = (_event: unknown, error: AgentSessionErrorPayload) => callback(error);
    ipcRenderer.on('agent:session-error', listener);
    return () => { ipcRenderer.removeListener('agent:session-error', listener); };
  },
  onAgentDebugContext: (callback: (data: AgentDebugContextPayload) => void) => {
    const listener = (_event: unknown, data: AgentDebugContextPayload) => callback(data);
    ipcRenderer.on('agent:debug-context', listener);
    return () => { ipcRenderer.removeListener('agent:debug-context', listener); };
  },
  // Workflow data
  githubFetchWorkflowRuns: (repoFullName: string) =>
    ipcRenderer.invoke('github:fetch-workflow-runs', repoFullName),
  githubGetWorkflowSummary: (repoFullName: string) =>
    ipcRenderer.invoke('github:get-workflow-summary', repoFullName),
  githubGetCachedWorkflowInfo: (repoFullName: string) =>
    ipcRenderer.invoke('github:get-cached-workflow-info', repoFullName),
  // Dashboard
  dashboardGetSummary: () => ipcRenderer.invoke('dashboard:get-summary'),
  dashboardGetCiHealth: () => ipcRenderer.invoke('dashboard:get-ci-health'),
  dashboardSetRepoDismissed: (dismissKey: string, dismissed: boolean) =>
    ipcRenderer.invoke('dashboard:set-repo-dismissed', dismissKey, dismissed),
  dashboardPushBranchUpstream: (repoPath: string, branch: string) =>
    ipcRenderer.invoke('dashboard:push-branch-upstream', repoPath, branch),
  // Groups
  groupsList: () => ipcRenderer.invoke('groups:list'),
  groupsGet: (groupId: number) => ipcRenderer.invoke('groups:get', groupId),
  groupsCreate: (name: string) => ipcRenderer.invoke('groups:create', name),
  groupsRename: (groupId: number, newName: string) => ipcRenderer.invoke('groups:rename', groupId, newName),
  groupsDelete: (groupId: number) => ipcRenderer.invoke('groups:delete', groupId),
  groupsAddLocalRepo: (groupId: number, localRepoId: number) =>
    ipcRenderer.invoke('groups:add-local-repo', groupId, localRepoId),
  groupsRemoveLocalRepo: (groupId: number, localRepoId: number) =>
    ipcRenderer.invoke('groups:remove-local-repo', groupId, localRepoId),
  groupsRemoveGithubRepo: (groupId: number, githubRepoId: number) =>
    ipcRenderer.invoke('groups:remove-github-repo', groupId, githubRepoId),
  groupsFindRuddrProjects: (groupName: string) =>
    ipcRenderer.invoke('groups:find-ruddr-projects', groupName),
  groupsSetRuddrProject: (groupId: number, projectName: string | null) =>
    ipcRenderer.invoke('groups:set-ruddr-project', groupId, projectName),
  groupsRemoveRuddrProject: (groupId: number, projectName: string) =>
    ipcRenderer.invoke('groups:remove-ruddr-project', groupId, projectName),
  groupsRefreshRuddrCache: () =>
    ipcRenderer.invoke('groups:refresh-ruddr-cache'),
  groupsSyncRuddrCacheNow: () =>
    ipcRenderer.invoke('groups:sync-ruddr-cache-now'),
  groupsGetRuddrCache: () =>
    ipcRenderer.invoke('groups:get-ruddr-cache'),
  groupsGetRuddrProjectInfo: (projectName: string) =>
    ipcRenderer.invoke('groups:get-ruddr-project-info', projectName),
  groupsListRuddrProjects: () =>
    ipcRenderer.invoke('groups:list-ruddr-projects'),
  groupsGetRuddrWorkspace: () =>
    ipcRenderer.invoke('groups:get-ruddr-workspace'),
  groupsSetRuddrWorkspace: (workspace: string) =>
    ipcRenderer.invoke('groups:set-ruddr-workspace', workspace),
  groupsGetRuddrBudget: (projectName: string, options?: { force?: boolean }) =>
    ipcRenderer.invoke('groups:get-ruddr-budget', projectName, options),
  groupsGetRuddrBudgetCache: () =>
    ipcRenderer.invoke('groups:get-ruddr-budget-cache'),
  ruddrHoursStatus: () => ipcRenderer.invoke('ruddr-hours:status'),
  ruddrHoursSummary: () => ipcRenderer.invoke('ruddr-hours:summary'),
  ruddrHoursWeek: (weekStart: string) => ipcRenderer.invoke('ruddr-hours:week', weekStart),
  ruddrHoursRefreshWeek: (weekStart: string) => ipcRenderer.invoke('ruddr-hours:refresh-week', weekStart),
  ruddrHoursSetProjectHidden: (projectPath: string, hidden: boolean) =>
    ipcRenderer.invoke('ruddr-hours:set-project-hidden', projectPath, hidden),

  // OneDrive
  onedriveListRoots: () => ipcRenderer.invoke('onedrive:list-roots'),
  onedriveBrowseFolder: () => ipcRenderer.invoke('onedrive:browse-folder'),
  onedriveAddRoot: (label: string, folderPath?: string) =>
    ipcRenderer.invoke('onedrive:add-root', label, folderPath),
  onedriveRemoveRoot: (rootId: number) => ipcRenderer.invoke('onedrive:remove-root', rootId),
  onedriveDiscoverForGroup: (groupId: number) =>
    ipcRenderer.invoke('onedrive:discover-for-group', groupId),
  onedriveRescanFiles: (folderId: number) =>
    ipcRenderer.invoke('onedrive:rescan-files', folderId),
  onedriveListFilesForFolder: (folderId: number) =>
    ipcRenderer.invoke('onedrive:list-files-for-folder', folderId),
  onedriveReadOneNoteFile: (filePath: string) =>
    ipcRenderer.invoke('onedrive:read-onenote-file', filePath),
  onedriveReadUrlShortcut: (filePath: string) =>
    ipcRenderer.invoke('onedrive:read-url-shortcut', filePath),
  onedriveCacheOneNoteFilesForGroup: (groupId: number) =>
    ipcRenderer.invoke('onedrive:cache-onenote-files-for-group', groupId),
  onedriveGetOneNoteCacheForGroup: (groupId: number) =>
    ipcRenderer.invoke('onedrive:get-onenote-cache-for-group', groupId),
  shellOpenUrl: (url: string) =>
    ipcRenderer.invoke('shell:open-url', url),
  clipboardWriteText: (text: string) => ipcRenderer.invoke('clipboard:write-text', text),
  // Browser Companion
  browserStatus: () => ipcRenderer.invoke('browser:status'),
  browserGetToken: () => ipcRenderer.invoke('browser:get-token'),
  browserRegenerateToken: () => ipcRenderer.invoke('browser:regenerate-token'),
  browserListSkills: () => ipcRenderer.invoke('browser:list-skills'),
  browserCreateSkill: (name: string, description: string, startUrl: string, instructions: string, extractSelector: string) =>
    ipcRenderer.invoke('browser:create-skill', name, description, startUrl, instructions, extractSelector),
  browserUpdateSkill: (id: number, name: string, description: string, startUrl: string, instructions: string, extractSelector: string) =>
    ipcRenderer.invoke('browser:update-skill', id, name, description, startUrl, instructions, extractSelector),
  browserDeleteSkill: (id: number) => ipcRenderer.invoke('browser:delete-skill', id),
  browserSetSkillInterval: (id: number, intervalMinutes: number | null) => ipcRenderer.invoke('browser:set-skill-interval', id, intervalMinutes),
  browserListRuns: (skillId?: number) => ipcRenderer.invoke('browser:list-runs', skillId),
  browserRunSkill: (skillId: number, testMode?: boolean) =>
    ipcRenderer.invoke('browser:run-skill', skillId, testMode ?? false),
  browserFocusWindow: (tabId?: number) => ipcRenderer.invoke('browser:focus-window', tabId),
  onBrowserExtensionConnected: (callback: (data: BrowserExtensionConnectedPayload) => void) => {
    const listener = (_event: unknown, data: BrowserExtensionConnectedPayload) => callback(data);
    ipcRenderer.on('browser:extension-connected', listener);
    return () => { ipcRenderer.removeListener('browser:extension-connected', listener); };
  },
  onBackgroundStatus: (callback: (message: string) => void) => {
    const listener = (_event: unknown, message: string) => callback(message);
    ipcRenderer.on('app:background-status', listener);
    return () => { ipcRenderer.removeListener('app:background-status', listener); };
  },
  onNewRuddrProjects: (callback: (payload: NewRuddrProjectsPayload) => void) => {
    const listener = (_event: unknown, payload: NewRuddrProjectsPayload) => callback(payload);
    ipcRenderer.on('groups:new-ruddr-projects', listener);
    return () => { ipcRenderer.removeListener('groups:new-ruddr-projects', listener); };
  },
  onRuddrProjectDetailsRefreshed: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on('groups:project-details-refreshed', listener);
    return () => { ipcRenderer.removeListener('groups:project-details-refreshed', listener); };
  },
  onRuddrHoursUpdated: (callback: (status: RuddrHoursStatus) => void) => {
    const listener = (_event: unknown, status: RuddrHoursStatus) => callback(status);
    ipcRenderer.on('ruddr-hours:updated', listener);
    return () => { ipcRenderer.removeListener('ruddr-hours:updated', listener); };
  },
  // System locale (for OS-aware number formatting)
  getSystemLocale: () => ipcRenderer.invoke('app:get-system-locale'),
  // GitHub rate limit
  getGitHubRateLimit: () => ipcRenderer.invoke('github:get-rate-limit'),
  getUsageHistory: (metric: string, rangeMs: number) => ipcRenderer.invoke('usage-history:query', metric, rangeMs),
  // Claude (Claude Code OAuth) rate limit
  getClaudeStatus: () => ipcRenderer.invoke('claude:status'),
  getClaudeRateLimit: () => ipcRenderer.invoke('claude:rate-limit'),
  disconnectClaude: () => ipcRenderer.invoke('claude:disconnect'),
  beginClaudeOAuth: () => ipcRenderer.invoke('claude:begin-oauth'),
  completeClaudeOAuth: (code: string) => ipcRenderer.invoke('claude:complete-oauth', code),
  // GitHub Copilot AI credit usage
  getCopilotUsage: () => ipcRenderer.invoke('copilot-usage:get'),
  refreshCopilotUsage: () => ipcRenderer.invoke('copilot-usage:refresh'),
  getCopilotBudget: () => ipcRenderer.invoke('copilot-usage:get-budget'),
  setCopilotBudget: (credits: number | null) => ipcRenderer.invoke('copilot-usage:set-budget', credits),
  // Multiple GitHub accounts
  listGitHubAccounts: () => ipcRenderer.invoke('github-accounts:list'),
  getGitHubAccountsUsage: () => ipcRenderer.invoke('github-accounts:usage'),
  probeCopilotEndpoint: (accountId: string, source: string, endpoint: string) =>
    ipcRenderer.invoke('github-accounts:probe', accountId, source, endpoint),
  setGitHubAccountBudget: (login: string, credits: number | null) => ipcRenderer.invoke('github-accounts:set-budget', login, credits),
  addGitHubHostAccount: (host: string, pat: string) => ipcRenderer.invoke('github-accounts:add-host-account', host, pat),
  setPrimaryGitHubAccount: (login: string) => ipcRenderer.invoke('github-accounts:set-primary', login),
  updateGitHubHostAccountPat: (accountId: string, pat: string) => ipcRenderer.invoke('github-accounts:update-host-pat', accountId, pat),
  removeGitHubAccount: (login: string) => ipcRenderer.invoke('github-accounts:remove', login),
  setGitHubAccountAssignment: (scope: 'owner' | 'repo', key: string, login: string | null) =>
    ipcRenderer.invoke('github-accounts:set-assignment', scope, key, login),
  syncGitHubAccountsFromGitConfig: () => ipcRenderer.invoke('github-accounts:sync-git-config'),
  resolveGitHubAccountForRepo: (repoFullName: string, host?: string) => ipcRenderer.invoke('github-accounts:resolve-repo', repoFullName, host),
  onCopilotUsageUpdated: (callback: (usage: unknown) => void) => {
    const listener = (_event: unknown, usage: unknown) => callback(usage);
    ipcRenderer.on('copilot-usage:updated', listener);
    return () => { ipcRenderer.removeListener('copilot-usage:updated', listener); };
  },
  // Active agent sessions + PR review readiness
  getActiveSessions: () => ipcRenderer.invoke('active-sessions:get'),
  refreshActiveSessions: () => ipcRenderer.invoke('active-sessions:refresh'),
  runAgentSessionAction: (sessionKey: string, kind: string) => ipcRenderer.invoke('active-sessions:run-action', sessionKey, kind),
  getAoeStatus: () => ipcRenderer.invoke('aoe:status'),
  testAoeConnection: (url: string, token: string) => ipcRenderer.invoke('aoe:test-connection', url, token),
  saveAoeSettings: (url: string, token: string, vm: string, vpn: string) => ipcRenderer.invoke('aoe:save', url, token, vm, vpn),
  disconnectAoe: () => ipcRenderer.invoke('aoe:disconnect'),
  startAoe: () => ipcRenderer.invoke('aoe:start'),
  getAoeRepositories: () => ipcRenderer.invoke('aoe:repositories'),
  startAoeSession: (input: unknown) => ipcRenderer.invoke('aoe:start-session', input),
  getAoeVmStatus: () => ipcRenderer.invoke('aoe:vm-status'),
  getAoeVmCosts: () => ipcRenderer.invoke('aoe:vm-costs'),
  onAoeStartStep: (callback: (step: unknown) => void) => {
    const listener = (_event: unknown, step: unknown) => callback(step);
    ipcRenderer.on('aoe:start-step', listener);
    return () => { ipcRenderer.removeListener('aoe:start-step', listener); };
  },
  getGitHubApiCallStats: (windowMs: number) => ipcRenderer.invoke('github:api-call-stats', windowMs),
  onActiveSessionsUpdated: (callback: (snapshot: unknown) => void) => {
    const listener = (_event: unknown, snapshot: unknown) => callback(snapshot);
    ipcRenderer.on('active-sessions:updated', listener);
    return () => { ipcRenderer.removeListener('active-sessions:updated', listener); };
  },
  // Auto-dismiss log
  listAutoDismissLog: (limit?: number) => ipcRenderer.invoke('github:list-auto-dismiss-log', limit),
  getAutoDismissStats: () => ipcRenderer.invoke('github:auto-dismiss-stats'),
  // Background tasks
  listBackgroundTasks: () => ipcRenderer.invoke('tasks:list'),
  listRecentTaskFailures: () => ipcRenderer.invoke('tasks:recent-failures'),
  runBackgroundTaskNow: (taskId: string) => ipcRenderer.invoke('tasks:run-now', taskId),
  onBackgroundTaskComplete: (callback: (record: unknown) => void) => {
    const listener = (_event: unknown, record: unknown) => callback(record);
    ipcRenderer.on('tasks:run-complete', listener);
    return () => { ipcRenderer.removeListener('tasks:run-complete', listener); };
  },
  onNotificationCountsUpdated: (callback: (counts: unknown) => void) => {
    const listener = (_event: unknown, counts: unknown) => callback(counts);
    ipcRenderer.on('github:notification-counts-updated', listener);
    return () => { ipcRenderer.removeListener('github:notification-counts-updated', listener); };
  },
  onAutoDismissComplete: (callback: (payload: unknown) => void) => {
    const listener = (_event: unknown, payload: unknown) => callback(payload);
    ipcRenderer.on('github:auto-dismiss-complete', listener);
    return () => { ipcRenderer.removeListener('github:auto-dismiss-complete', listener); };
  },
  getNotificationDigest: () => ipcRenderer.invoke('notifications:digest'),
  onNotificationDigestUpdated: (callback: (digest: unknown) => void) => {
    const listener = (_event: unknown, digest: unknown) => callback(digest);
    ipcRenderer.on('notifications:digest-updated', listener);
    return () => { ipcRenderer.removeListener('notifications:digest-updated', listener); };
  },
});

import { render } from 'preact';
import { useState, useEffect, useRef, useCallback } from 'preact/hooks';
import './onboarding.css';

// ── Plugin components ─────────────────────────────────────────────────────────
// Each panel lives in its own plugin folder. To add a new panel:
//   1. Create src/plugins/<feature>/<Component>.tsx
//   2. Import it here and wire it into the App render below
import { OllamaStep, ollamaStepBadge } from '../plugins/ollama/OllamaStep';
import { OllamaPanel } from '../plugins/ollama/OllamaPanel';
import { GitHubStep, githubStepBadge } from '../plugins/github-auth/GitHubStep';
import { OrgPanel } from '../plugins/orgs/OrgPanel';
import { RepoPanelView } from '../plugins/repos/RepoPanelView';
import { OrgNotifPanel } from '../plugins/notifications/OrgNotifPanel';
import { NotifRepoPanel } from '../plugins/notifications/NotifRepoPanel';
import { DigestPanel } from '../plugins/notifications/DigestPanel';
import { EmbeddedChatPanel } from '../plugins/chat/EmbeddedChatPanel';
import { showDiagnosticInChat } from '../plugins/chat/diagnostics';
import { SearchBar } from '../plugins/search/SearchBar';
import { UpdateButton } from '../plugins/updates/UpdateButton';
import { LocalReposStep, localReposStepBadge } from '../plugins/local-repos/LocalReposStep';
import { LocalFolderConfigPanel } from '../plugins/local-repos/LocalFolderConfigPanel';
import { LocalFolderPanel } from '../plugins/local-repos/LocalFolderPanel';
import { LocalSubfolderPanel } from '../plugins/local-repos/LocalSubfolderPanel';
import { LocalRepoPanelView } from '../plugins/local-repos/LocalRepoPanelView';
import { getReposUnder, hasDeepRepos, setSystemLocale, formatDurationUntil, describeIpcFailure } from '../plugins/shared/utils';
import { IpcErrorBanner } from '../plugins/shared/IpcErrorBanner';
import { SecretsStep, secretsStepBadge } from '../plugins/secrets/SecretsStep';
import { SecretsScanPanel } from '../plugins/secrets/SecretsScanPanel';
import { SecretsHygienePanel } from '../plugins/secrets/SecretsHygienePanel';
import { DashboardPanel } from '../plugins/dashboard/DashboardPanel';
import { BrowserCompanionPanel } from '../plugins/browser-companion/BrowserCompanionPanel';
import { GroupsStep, groupsStepBadge } from '../plugins/groups/GroupsStep';
import { GroupsPanel } from '../plugins/groups/GroupsPanel';
import { OneNoteSectionPanel } from '../plugins/groups/OneNoteSectionPanel';
import { OneNoteCachePanel } from '../plugins/groups/OneNoteCachePanel';
import { GroupsDashboardPanel } from '../plugins/groups/GroupsDashboardPanel';
import { AutoDismissHistoryPanel, reasonLabel } from '../plugins/notifications/AutoDismissHistoryPanel';
import { ClaudeStep, claudeStepBadge } from '../plugins/claude/ClaudeStep';
import { ClaudePanel } from '../plugins/claude/ClaudePanel';
import { AoeStep, aoeStepBadge } from '../plugins/active-sessions/AoeStep';
import { SetupMenu, type SetupSection, type SetupMenuItem } from './setup-menu';
import { AoePanel } from '../plugins/active-sessions/AoePanel';
import { useAoeStart } from '../plugins/active-sessions/aoe-start-button';
import { AoeSessionStartProvider } from '../plugins/active-sessions/AoeSessionStart';
import { AoeVmBadge, useAoeVmStatus } from '../plugins/active-sessions/AoeVmBadge';
import { CopilotUsageBadge } from '../plugins/copilot-usage/CopilotUsageBadge';
import { GitHubRateLimitBadge } from '../plugins/github-auth/GitHubRateLimitBadge';
import { UsageHistoryDialog, historyTriggerProps } from '../plugins/shared/UsageHistoryDialog';
import { UsageHistorySparkline } from '../plugins/shared/UsageHistorySparkline';
import { ClaudeIcon } from '../plugins/shared/BrandIcons';
import { ActiveSessionsPanel } from '../plugins/active-sessions/ActiveSessionsPanel';
import { ActiveSessionsBadge } from '../plugins/active-sessions/ActiveSessionsBadge';
import { repoWebUrl } from '../plugins/shared/github-urls';

// ── Types (imported from single source of truth in plugins/types.ts) ─────────
// The global augmentation `Window.jarvis` is declared in plugins/types.ts and
// activated by the import below — no need to re-declare it here.
import type {
  AutoDismissStats,
  OAuthResult,
  OAuthStatus,
  PatStatus,
  OllamaStatus,
  OrgListResult,
  NotificationCounts,
  StoredNotification,
  Repo,
  DiscoveryProgress,
  LocalRepo,
  ScanFolder,
  LocalScanProgress,
  RepoSecret,
  SecretsScanResult,
  SecretFavorite,
  SecretsScanProgress,
  Group,
  GitHubRateLimit,
  ActiveSessionsSnapshot,
  AoeStatus,
  AoeVmStatus,
  IpcErrorResponse,
  ClaudeStatus,
  ClaudeRateLimit,
  CopilotUsage,
  GitHubAccountUsage,
  BackgroundTaskStatus,
} from '../plugins/types';
import { isIpcError } from '../plugins/types';
import '../plugins/types'; // activate the global Window augmentation
import { ErrorBoundary, installGlobalErrorHandlers } from '../plugins/shared/ErrorBoundary';
import { startPolling } from '../plugins/shared/polling';

type AppTab = 'dashboard' | 'groups-dashboard' | 'agent-sessions' | 'browser' | 'setup' | 'dismiss-history';

// ── App ──────────────────────────────────────────────────────────────────────

/** A step's badge, as the status and tooltip text of its Setup menu tab. */
function pick(badge: { status: SetupMenuItem['status']; label: string }): Pick<SetupMenuItem, 'status' | 'statusLabel'> {
  return { status: badge.status, statusLabel: badge.label };
}

function App() {
  const [oauthStatus, setOauthStatus] = useState<OAuthStatus | null>(null);
  const [patStatus, setPatStatus] = useState<PatStatus | null>(null);
  const [oauthExpired, setOauthExpired] = useState(false);
  const [deviceCode, setDeviceCode] = useState<{ userCode: string; verificationUri: string } | null>(null);
  const [loginDisabled, setLoginDisabled] = useState(false);
  const [discoveryProgress, setDiscoveryProgress] = useState<DiscoveryProgress | null>(null);
  const [discoveryFinished, setDiscoveryFinished] = useState(false);
  const [showOrgPanel, setShowOrgPanel] = useState(false);
  const [orgData, setOrgData] = useState<OrgListResult | null>(null);
  const [orgsError, setOrgsError] = useState<string | null>(null);
  const [repoPanel, setRepoPanel] = useState<{
    orgLogin: string | null;
    displayName: string;
    repos: Repo[];
    loading: boolean;
    error?: string | null;
  } | null>(null);
  const [activeOrg, setActiveOrg] = useState<string | null>(null);
  const [ollamaStatus, setOllamaStatus] = useState<OllamaStatus | null>(null);
  const [showOllamaPanel, setShowOllamaPanel] = useState(false);
  const [selectedOllamaModel, setSelectedOllamaModel] = useState<string | null>(null);
  const [showChatPanel, setShowChatPanel] = useState(false);
  const [dismissedNotifIds, setDismissedNotifIds] = useState<ReadonlySet<string>>(new Set());
  const [notifCounts, setNotifCounts] = useState<NotificationCounts | null>(null);
  const [notifFetching, setNotifFetching] = useState(false);
  const [sortByNotifs, setSortByNotifs] = useState(false);
  const [sortByNotifsRepo, setSortByNotifsRepo] = useState(false);
  const [notifDive, setNotifDive] = useState<{
    title: string;
    owner: string;
    kind: 'owner' | 'starred';
    notifications: StoredNotification[];
    loading: boolean;
  } | null>(null);
  const [notifRepoPanel, setNotifRepoPanel] = useState<{
    repoFullName: string;
    notifications: StoredNotification[];
  } | null>(null);
  const [showDigest, setShowDigest] = useState(false);
  const [refreshingOwners, setRefreshingOwners] = useState<Set<string>>(new Set());
  const [refreshingRepos, setRefreshingRepos] = useState<Set<string>>(new Set());

  // Local repos state
  const [localFolders, setLocalFolders] = useState<ScanFolder[] | null>(null);
  const [localFoldersError, setLocalFoldersError] = useState<string | null>(null);
  const [localReposError, setLocalReposError] = useState<string | null>(null);
  const [showLocalPanel, setShowLocalPanel] = useState(false);
  const [showLocalConfig, setShowLocalConfig] = useState(false);
  const [localNavStack, setLocalNavStack] = useState<{ path: string; repos: LocalRepo[] }[]>([]);
  const [localLeafFolder, setLocalLeafFolder] = useState<{ path: string; repos: LocalRepo[] } | null>(null);
  const localNavStackRef = useRef<{ path: string; repos: LocalRepo[] }[]>([]);
  const [localNotifRepoPanel, setLocalNotifRepoPanel] = useState<{ repoFullName: string; notifications: StoredNotification[] } | null>(null);
  const [localSortByNotifs, setLocalSortByNotifs] = useState(false);
  const [localRepoSortKey, setLocalRepoSortKey] = useState<'name' | 'scanned' | 'notifs'>('name');
  const [localScanProgress, setLocalScanProgress] = useState<LocalScanProgress | null>(null);
  const [localScanFinished, setLocalScanFinished] = useState(false);
  const [localScanning, setLocalScanning] = useState(false);

  // Secrets state
  const [showSecretsPanel, setShowSecretsPanel] = useState(false);
  const [secretsScanning, setSecretsScanning] = useState(false);
  const [secretsScanned, setSecretsScanned] = useState(false);
  const [secretsLastResult, setSecretsLastResult] = useState<SecretsScanResult | null>(null);
  const [secretsScanProgress, setSecretsScanProgress] = useState<SecretsScanProgress | null>(null);
  const [secretsList, setSecretsList] = useState<RepoSecret[]>([]);
  const [secretsListError, setSecretsListError] = useState<string | null>(null);
  const [favoritedRepos, setFavoritedRepos] = useState<Set<string>>(new Set());

  // Groups state
  const [groups, setGroups] = useState<Group[]>([]);
  const [showGroupsPanel, setShowGroupsPanel] = useState(false);
  const [oneNoteFilePath, setOneNoteFilePath] = useState<string | null>(null);
  const [oneNoteCacheGroup, setOneNoteCacheGroup] = useState<{ groupId: number; groupName: string } | null>(null);

  // GitHub rate limit
  const [rateLimit, setRateLimit] = useState<GitHubRateLimit | null>(null);

  // Claude rate limit
  const [claudeStatus, setClaudeStatus] = useState<ClaudeStatus | null>(null);
  const [claudeRateLimit, setClaudeRateLimit] = useState<ClaudeRateLimit | null>(null);
  const [showClaudePanel, setShowClaudePanel] = useState(false);
  const [claudeRefreshing, setClaudeRefreshing] = useState(false);
  // Agent of Empires setup
  const [aoeStatus, setAoeStatus] = useState<AoeStatus | null>(null);
  const [aoeStatusError, setAoeStatusError] = useState<string | null>(null);
  const [showAoePanel, setShowAoePanel] = useState(false);
  // From the last sweep, for the session count on the setup card.
  const [aoeMergedCount, setAoeMergedCount] = useState(0);
  // A status that was asked for before a save must not replace the one the save returned.
  const aoeStatusRequest = useRef(0);
  // Copilot AI credit usage (refreshed by the main-process background task)
  const [copilotUsage, setCopilotUsage] = useState<CopilotUsage | null>(null);
  // Usage of the other tracked GitHub accounts, stacked in the Copilot flyout
  const [otherAccountsUsage, setOtherAccountsUsage] = useState<GitHubAccountUsage[]>([]);

  const currentUserLogin = oauthStatus?.login ?? null;

  // Tab state
  const [activeTab, setActiveTab] = useState<AppTab>('dashboard');
  const [setupSection, setSetupSection] = useState<SetupSection>('github');

  // Agent sessions: ready-for-review count on the tab label, active count in the status bar
  const [agentSessions, setAgentSessions] = useState<ActiveSessionsSnapshot | null>(null);
  const agentSessionsReady = agentSessions?.readyCount ?? 0;
  useEffect(() => {
    window.jarvis.getActiveSessions()
      .then((s) => { if (s && !isIpcError(s)) setAgentSessions((pushed) => pushed ?? s); })
      .catch((err: unknown) => console.warn('[Jarvis] Active sessions load failed:', err));
    return window.jarvis.onActiveSessionsUpdated(setAgentSessions);
  }, []);

  // Dismissed tab: today's auto-dismiss count, refreshed after every auto-dismiss
  // run and on a slow poll so the count resets after midnight.
  const [dismissedToday, setDismissedToday] = useState<AutoDismissStats['todayByReason']>([]);
  useEffect(() => {
    const refresh = async () => {
      try {
        const stats = await window.jarvis.getAutoDismissStats();
        if (isIpcError(stats)) {
          console.warn('[Jarvis] Auto-dismiss stats load failed:', stats.error);
        } else {
          setDismissedToday(stats.todayByReason);
        }
      } catch (err) {
        console.warn('[Jarvis] Auto-dismiss stats load failed:', err);
      }
    };
    void refresh();
    const stopPolling = startPolling(refresh, 5 * 60 * 1000);
    const unsubscribe = window.jarvis.onAutoDismissComplete(() => { void refresh(); });
    return () => { stopPolling(); unsubscribe(); };
  }, []);
  const dismissedTodayTotal = dismissedToday.reduce((sum, r) => sum + r.count, 0);

  // Initial status check
  useEffect(() => {
    window.jarvis.getSystemLocale().then(setSystemLocale).catch(() => {/* use browser default */});
    (async () => {
      try {
        const status = await window.jarvis.getGitHubOAuthStatus();
        if (isIpcError(status)) {
          console.error('[Jarvis] Error checking OAuth status:', status.error);
          return;
        }
        if (status.authenticated) {
          setOauthStatus(status);
          const disco = await window.jarvis.getDiscoveryStatus();
          if (disco.running && disco.progress) {
            setDiscoveryProgress(disco.progress);
          } else if (disco.progress?.phase === 'done') {
            setDiscoveryProgress(disco.progress);
            setDiscoveryFinished(true);
          }
          // Load cached notification counts from DB; auto-fetch if nothing cached
          try {
            const counts = await window.jarvis.getNotificationCounts();
            if (isIpcError(counts)) {
              console.error('[Jarvis] Failed to load notification counts:', counts.error);
            } else {
              setNotifCounts(counts);
              if (!counts.fetchedAt) {
                setNotifFetching(true);
                try {
                  const fresh = await window.jarvis.fetchNotifications();
                  setNotifCounts(fresh);
                } catch (fe) {
                  console.warn('[Jarvis] Auto-fetch notifications failed:', fe);
                } finally {
                  setNotifFetching(false);
                }
              }
            }
          } catch (e) {
            console.warn('[Jarvis] Could not load notification counts:', e);
          }
          // Load sort preference
          try {
            const prefs = await window.jarvis.getPreferences();
            setSortByNotifs(prefs.sortByNotifications ?? false);
            setLocalSortByNotifs(prefs.localSortByNotifs ?? false);
            setLocalRepoSortKey((prefs.localRepoSortKey as 'name' | 'scanned' | 'notifs') ?? 'name');
          } catch (e) {
            console.warn('[Jarvis] Could not load preferences:', e);
          }
          // Load GitHub rate limit
          try {
            const rl = await window.jarvis.getGitHubRateLimit();
            if (isIpcError(rl)) {
              console.warn('[Jarvis] Could not load rate limit:', rl.error);
            } else {
              setRateLimit(rl);
            }
          } catch (e) {
            console.warn('[Jarvis] Could not load rate limit:', e);
          }
        }
      } catch (err) {
        console.error('[Jarvis] Error checking OAuth status:', err);
      }
    })();
  }, []);

  // PAT status check on mount + live updates when it expires or is replaced
  useEffect(() => {
    const loadPatStatus = () => {
      window.jarvis.getPatStatus()
        .then((result) => {
          if (isIpcError(result)) {
            console.error('[Jarvis] PAT status check failed:', result.error);
            return;
          }
          setPatStatus(result);
        })
        .catch((err: unknown) => console.error('[Jarvis] PAT status check failed:', err));
    };
    loadPatStatus();
    const unsubExpired = window.jarvis.onPatExpired(() => {
      setPatStatus((prev) => ({ ...(prev ?? { hasPat: false }), hasPat: true, expired: true }));
    });
    const unsubChanged = window.jarvis.onPatStatusChanged(loadPatStatus);
    return () => { unsubExpired(); unsubChanged(); };
  }, []);

  // OAuth sign-in token liveness: pushed by main on startup / rate-limit polls
  useEffect(() => window.jarvis.onOAuthExpired(() => setOauthExpired(true)), []);
  useEffect(() => {
    if (rateLimit?.oauth.configured) setOauthExpired(Boolean(rateLimit.oauth.tokenExpired));
  }, [rateLimit]);

  // Claude status + rate limit check on mount (independent of GitHub auth)
  useEffect(() => {
    window.jarvis.getClaudeStatus()
      .then(setClaudeStatus)
      .catch((err: unknown) => console.error('[Jarvis] Claude status check failed:', err));
    window.jarvis.getClaudeRateLimit()
      .then(setClaudeRateLimit)
      .catch((err: unknown) => console.error('[Jarvis] Claude rate limit check failed:', err));
  }, []);

  // Copilot AI credit usage: initial load + live updates from the background task
  useEffect(() => {
    window.jarvis.getCopilotUsage()
      .then((res) => {
        if (isIpcError(res)) {
          console.error('[Jarvis] Copilot usage check failed:', res.error);
          return;
        }
        setCopilotUsage(res);
      })
      .catch((err: unknown) => console.error('[Jarvis] Copilot usage check failed:', err));
    return window.jarvis.onCopilotUsageUpdated(setCopilotUsage);
  }, []);

  // Other accounts: loaded on start and again whenever the primary usage refreshes (every 30 min).
  const reloadAccountsUsage = useCallback(() => {
    window.jarvis.getGitHubAccountsUsage()
      .then((res) => {
        if (!isIpcError(res)) setOtherAccountsUsage(res.usage.filter((u) => !u.account.isPrimary));
      })
      .catch((err: unknown) => console.error('[Jarvis] Account usage check failed:', err));
  }, []);
  useEffect(() => {
    reloadAccountsUsage();
    return window.jarvis.onCopilotUsageUpdated(() => reloadAccountsUsage());
  }, [reloadAccountsUsage]);

  // Ollama status + selected model check on mount
  useEffect(() => {
    window.jarvis.checkOllama()
      .then(setOllamaStatus)
      .catch((err: unknown) => {
        console.error('[Jarvis] Ollama check failed:', err);
        setOllamaStatus({ available: false, baseUrl: 'http://127.0.0.1:11434', models: [], error: String(err) });
      });
    window.jarvis.getSelectedOllamaModel()
      .then((result) => {
        if (isIpcError(result)) {
          console.error('[Jarvis] getSelectedOllamaModel failed:', result.error);
          return;
        }
        const model = result;
        setSelectedOllamaModel(model);
        if (model) {
          const savedOpen = localStorage.getItem('chat-panel-open');
          // Default to open if no preference has been saved yet; otherwise respect the saved state
          const shouldOpen = savedOpen !== 'false';
          setShowChatPanel(shouldOpen);
        }
      })
      .catch((err: unknown) => console.error('[Jarvis] getSelectedOllamaModel failed:', err));
  }, []);

  // Local folders check on mount
  const loadLocalFolders = useCallback(async () => {
    setLocalFoldersError(null);
    try {
      const folders = await window.jarvis.localGetFolders();
      if (isIpcError(folders)) {
        console.error('[Jarvis] Local folders check failed:', folders.error);
        setLocalFoldersError(describeIpcFailure('load local folders', folders.error));
        return;
      }
      setLocalFolders(folders);
      const status = await window.jarvis.localGetScanStatus();
      if (status.running) {
        setLocalScanning(true);
        if (status.progress) setLocalScanProgress(status.progress);
      } else if (status.progress?.phase === 'done') {
        setLocalScanProgress(status.progress);
        setLocalScanFinished(true);
      }
    } catch (err) {
      console.error('[Jarvis] Local folders check failed:', err);
      setLocalFoldersError(describeIpcFailure('load local folders', err instanceof Error ? err.message : String(err)));
    }
  }, []);

  useEffect(() => {
    void loadLocalFolders();
    // Only run on mount — retries are triggered explicitly via loadLocalFolders().
  }, []);

  // Load persisted secrets from DB on mount + register progress listener
  const loadSecretsData = useCallback(async () => {
    setSecretsListError(null);
    try {
      const persisted = await window.jarvis.listAllSecrets();
      if (isIpcError(persisted)) {
        console.warn('[Jarvis] Could not load persisted secrets:', persisted.error);
        setSecretsListError(describeIpcFailure('load secrets', persisted.error));
      } else if (persisted.length > 0) {
        setSecretsList(persisted);
        setSecretsScanned(true);
      }
    } catch (err) {
      console.warn('[Jarvis] Could not load persisted secrets:', err);
      setSecretsListError(describeIpcFailure('load secrets', err instanceof Error ? err.message : String(err)));
    }
    try {
      const favs = await window.jarvis.listSecretFavorites();
      if (isIpcError(favs)) {
        console.warn('[Jarvis] Could not load secret favorites:', favs.error);
        setSecretsListError((prev) => prev ?? describeIpcFailure('load secret favorites', favs.error));
      } else {
        const repos = new Set(favs.filter((f: SecretFavorite) => f.target_type === 'repo').map((f: SecretFavorite) => f.target_name));
        setFavoritedRepos(repos);
      }
    } catch (err) {
      console.warn('[Jarvis] Could not load secret favorites:', err);
      setSecretsListError((prev) => prev ?? describeIpcFailure('load secret favorites', err instanceof Error ? err.message : String(err)));
    }
  }, []);

  useEffect(() => {
    const unsubSecrets = window.jarvis.onSecretsProgress((progress: SecretsScanProgress) => {
      setSecretsScanProgress(progress);
    });

    void loadSecretsData();

    return unsubSecrets;
  }, []);

  // Load groups on mount
  useEffect(() => {
    window.jarvis.groupsList()
      .then((result) => {
        if (isIpcError(result)) {
          console.warn('[Jarvis] Could not load groups:', result.error);
          return;
        }
        setGroups(result);
      })
      .catch((err: unknown) => console.warn('[Jarvis] Could not load groups:', err));
  }, []);

  const handleSelectOllamaModel = async (modelName: string) => {
    await window.jarvis.setSelectedOllamaModel(modelName);
    setSelectedOllamaModel(modelName);
  };

  const handleOpenChat = () => {
    if (!showChatPanel) {
      setShowChatPanel(true);
      localStorage.setItem('chat-panel-open', 'true');
    }
  };

  // IPC listeners
  useEffect(() => {
    // Main-process freeze reports arrive as diagnostics and show up as a chat card.
    return window.jarvis.onShowDiagnostic(showDiagnosticInChat);
  }, []);

  useEffect(() => {
    return window.jarvis.onOpenChat(handleOpenChat);
  }, []); // run once: registers the IPC listener on mount

  useEffect(() => {
    const unsubOAuth = window.jarvis.onOAuthComplete((result: OAuthResult) => {
      if (result.error) {
        alert('OAuth error: ' + result.error);
        setDeviceCode(null);
        setLoginDisabled(false);
        return;
      }
      setDeviceCode(null);
      setOauthExpired(false);
      setOauthStatus({
        authenticated: true,
        login: result.login,
        avatarUrl: result.avatarUrl,
      });
    });

    const unsubDiscoveryProgress = window.jarvis.onDiscoveryProgress((progress: DiscoveryProgress) => {
      setDiscoveryProgress(progress);
      setDiscoveryFinished(false);
    });

    const unsubDiscoveryComplete = window.jarvis.onDiscoveryComplete((progress: DiscoveryProgress) => {
      setDiscoveryProgress(progress);
      setDiscoveryFinished(true);
    });

    const unsubLocalScanProgress = window.jarvis.onLocalScanProgress((progress: LocalScanProgress) => {
      setLocalScanProgress(progress);
      setLocalScanning(true);
      setLocalScanFinished(false);
    });

    const unsubLocalScanComplete = window.jarvis.onLocalScanComplete((progress: LocalScanProgress) => {
      setLocalScanProgress(progress);
      setLocalScanning(false);
      setLocalScanFinished(true);
      void loadLocalFolders();
      // Reload repos in nav stack so counts stay fresh after scan
      const stack = localNavStackRef.current;
      if (stack.length > 0) {
        void loadLocalRepos(stack[0].path);
      }
    });

    return () => {
      unsubOAuth();
      unsubDiscoveryProgress();
      unsubDiscoveryComplete();
      unsubLocalScanProgress();
      unsubLocalScanComplete();
    };
  }, []);

  const loadOrgs = useCallback(() => {
    if (!oauthStatus?.authenticated) return;
    setOrgsError(null);
    window.jarvis.listOrgs().then((data) => {
      if (isIpcError(data)) {
        console.error('[Jarvis] Failed to load orgs:', data.error);
        setOrgsError(describeIpcFailure('load organizations', data.error));
        return;
      }
      setOrgData(data);
    }).catch((err) => {
      console.error('[Jarvis] Failed to load orgs:', err);
      setOrgsError(describeIpcFailure('load organizations', err instanceof Error ? err.message : String(err)));
    });
  }, [oauthStatus?.authenticated]);

  // Auto-resize Electron window when panels open/close
  useEffect(() => {
    if (showOrgPanel && oauthStatus?.authenticated) {
      loadOrgs();
    }
  }, [showOrgPanel, discoveryFinished, oauthStatus?.authenticated, loadOrgs]);

  const doFetchNotifications = useCallback(async () => {
    if (!oauthStatus?.authenticated) return;
    setNotifFetching(true);
    try {
      const counts = await window.jarvis.fetchNotifications();
      setNotifCounts(counts);
    } catch (err) {
      console.error('[Jarvis] Failed to fetch notifications:', err);
    } finally {
      setNotifFetching(false);
    }
  }, [oauthStatus?.authenticated]);

  const handleRefreshOwner = useCallback(async (owner: string) => {
    if (!oauthStatus?.authenticated) return;
    setRefreshingOwners((prev) => new Set(prev).add(owner));
    try {
      const counts = await window.jarvis.fetchNotificationsForOwner(owner);
      setNotifCounts(counts);
    } catch (err) {
      console.error('[Jarvis] Failed to refresh owner notifications:', err);
    } finally {
      setRefreshingOwners((prev) => { const s = new Set(prev); s.delete(owner); return s; });
    }
  }, [oauthStatus?.authenticated]);

  const handleRefreshRepo = useCallback(async (repoFullName: string) => {
    if (!oauthStatus?.authenticated) return;
    setRefreshingRepos((prev) => new Set(prev).add(repoFullName));
    try {
      const counts = await window.jarvis.fetchNotificationsForRepo(repoFullName);
      setNotifCounts(counts);
    } catch (err) {
      console.error('[Jarvis] Failed to refresh repo notifications:', err);
    } finally {
      setRefreshingRepos((prev) => { const s = new Set(prev); s.delete(repoFullName); return s; });
    }
  }, [oauthStatus?.authenticated]);

  // Main-process background task pushes updated counts even when panels are not mounted.
  useEffect(() => {
    return window.jarvis.onNotificationCountsUpdated((counts) => {
      setNotifCounts(counts);
      setNotifFetching(false);
    });
  }, []);

  // 2-minute rate limit refresh
  useEffect(() => {
    if (!oauthStatus?.authenticated) return;
    return startPolling(async () => {
      try {
        const rl = await window.jarvis.getGitHubRateLimit();
        if (isIpcError(rl)) {
          console.warn('[Jarvis] Rate limit refresh failed:', rl.error);
        } else {
          setRateLimit(rl);
        }
      } catch (e) {
        console.warn('[Jarvis] Rate limit refresh failed:', e);
      }
    }, 2 * 60 * 1000);
  }, [oauthStatus?.authenticated]);

  // Claude rate limit polling — every 2 minutes normally, every 30s while
  // limited so the ticker reflects the lift promptly.
  useEffect(() => {
    if (!claudeStatus?.connected) return;
    const intervalMs = claudeRateLimit?.limited ? 30 * 1000 : 2 * 60 * 1000;
    return startPolling(async () => {
      try {
        const rl = await window.jarvis.getClaudeRateLimit();
        setClaudeRateLimit(rl);
      } catch (e) {
        console.warn('[Jarvis] Claude rate limit refresh failed:', e);
      }
    }, intervalMs);
  }, [claudeStatus?.connected, claudeRateLimit?.limited]);

  // Keep refs so the effect below can always read the latest panel state
  // without adding them to the dependency array (which would re-fire on every
  // panel interaction rather than only when the underlying data changes).
  const notifDiveRef = useRef(notifDive);
  useEffect(() => { notifDiveRef.current = notifDive; }, [notifDive]);
  const notifRepoPanelRef = useRef(notifRepoPanel);
  useEffect(() => { notifRepoPanelRef.current = notifRepoPanel; }, [notifRepoPanel]);
  useEffect(() => { localNavStackRef.current = localNavStack; }, [localNavStack]);

  // When notifCounts changes (any refresh), re-read the DB for open panels so
  // their list + header counter stays in sync with the updated counts.
  useEffect(() => {
    const dive = notifDiveRef.current;
    const repoPanel = notifRepoPanelRef.current;
    void (async () => {
      if (dive && !dive.loading) {
        try {
          const notifications = dive.kind === 'starred'
            ? await window.jarvis.listNotificationsForStarred()
            : await window.jarvis.listNotificationsForOwner(dive.owner);
          if (!isIpcError(notifications)) {
            setNotifDive((prev) => prev ? { ...prev, notifications } : null);
          }
        } catch { /* ignore */ }
      }
      if (repoPanel) {
        try {
          const notifications = await window.jarvis.listNotificationsForRepo(repoPanel.repoFullName);
          if (!isIpcError(notifications)) {
            setNotifRepoPanel((prev) => prev ? { ...prev, notifications } : null);
          }
        } catch { /* ignore */ }
      }
    })();
  }, [notifCounts]);

  const handleSortToggle = async () => {
    const next = !sortByNotifs;
    setSortByNotifs(next);
    try {
      await window.jarvis.setPreferences({ sortByNotifications: next });
    } catch (e) {
      console.warn('[Jarvis] Could not save sort preference:', e);
    }
  };

  const handleNotifDive = async (
    owner: string,
    displayName: string,
    kind: 'owner' | 'starred',
  ) => {
    // Show notif dive alongside any open repo panel
    setNotifDive({ title: displayName, owner, kind, notifications: [], loading: true });
    try {
      const notifications =
        kind === 'starred'
          ? await window.jarvis.listNotificationsForStarred()
          : await window.jarvis.listNotificationsForOwner(owner);
      if (isIpcError(notifications)) {
        console.error('[Jarvis] Failed to load notifications:', notifications.error);
        setNotifDive({ title: displayName, owner, kind, notifications: [], loading: false });
        return;
      }
      setNotifDive({ title: displayName, owner, kind, notifications, loading: false });
    } catch (err) {
      console.error('[Jarvis] Failed to load notifications:', err);
      setNotifDive({ title: displayName, owner, kind, notifications: [], loading: false });
    }
  };

  const handleLogin = async () => {
    setLoginDisabled(true);
    const result = await window.jarvis.startGitHubOAuth();
    if (result.error) {
      setLoginDisabled(false);
      alert('Error: ' + result.error);
      return;
    }
    setDeviceCode({
      userCode: result.userCode || '',
      verificationUri: result.verificationUri || '',
    });
  };

  // ── Panel mutual-exclusivity ─────────────────────────────────────────────────
  // Clicking any step should close all other steps' panels (detail + sub-panels).
  // This prevents sticky sub-panels when switching between steps.
  const closeAllPanels = () => {
    // GitHub
    setShowOrgPanel(false);
    setOrgsError(null);
    setRepoPanel(null);
    setActiveOrg(null);
    setNotifRepoPanel(null);
    setNotifDive(null);
    setShowDigest(false);
    // Local repos
    setShowLocalPanel(false);
    setShowLocalConfig(false);
    setLocalNavStack([]);
    setLocalLeafFolder(null);
    setLocalNotifRepoPanel(null);
    setLocalReposError(null);
    // Secrets
    setShowSecretsPanel(false);
    // Groups
    setShowGroupsPanel(false);
    setOneNoteFilePath(null);
    setOneNoteCacheGroup(null);
    // Ollama + Chat sub-panel
    setShowOllamaPanel(false);
    setShowChatPanel(false);
    localStorage.setItem('chat-panel-open', 'false');
    // Claude
    setShowClaudePanel(false);
    // Agent of Empires
    setShowAoePanel(false);
  };

  const handleToggleOrgs = () => {
    const wasOpen = showOrgPanel;
    closeAllPanels();
    if (!wasOpen) setShowOrgPanel(true);
  };

  const handleSelectOrg = async (orgLogin: string | null, displayName: string) => {
    const key = orgLogin ?? '__direct__';
    setActiveOrg(key);
    setNotifDive(null);
    setNotifRepoPanel(null);
    setShowDigest(false);
    setSortByNotifsRepo(false);
    // Show panel immediately with spinner if the org is expected to have many repos
    const orgRepoCount = orgLogin === '__starred__'
      ? (orgData?.starredRepoCount ?? 0)
      : orgLogin === null
        ? (orgData?.directRepoCount ?? 0)
        : (orgData?.orgs.find((o) => o.login === orgLogin)?.repoCount ?? 0);
    const showSpinner = orgRepoCount >= 100;
    if (showSpinner) {
      setRepoPanel({ orgLogin, displayName, repos: [], loading: true });
    }
    try {
      const result = orgLogin === '__starred__'
        ? await window.jarvis.listStarred()
        : await window.jarvis.listReposForOrg(orgLogin);
      if (isIpcError(result)) {
        console.error('[Jarvis] Failed to load repos:', result.error);
        setRepoPanel({ orgLogin, displayName, repos: [], loading: false, error: describeIpcFailure('load repositories', result.error) });
        return;
      }
      setRepoPanel({ orgLogin, displayName, repos: result, loading: false });
    } catch (err) {
      console.error('[Jarvis] Failed to load repos:', err);
      const message = err instanceof Error ? err.message : String(err);
      setRepoPanel({ orgLogin, displayName, repos: [], loading: false, error: describeIpcFailure('load repositories', message) });
    }
  };

  const handleCloseRepos = () => {
    setRepoPanel(null);
    setActiveOrg(null);
  };

  // ── Local repo handlers ───────────────────────────────────────────────────

  // Last folder path requested via loadLocalRepos, kept for the error banner's Retry button.
  const [lastLocalFolderPath, setLastLocalFolderPath] = useState<string | null>(null);

  const loadLocalRepos = useCallback(async (folderPath: string) => {
    setLastLocalFolderPath(folderPath);
    setLocalReposError(null);
    try {
      const repos = await window.jarvis.localListReposForFolder(folderPath);
      if (isIpcError(repos)) {
        console.error('[Jarvis] Failed to load local repos:', repos.error);
        setLocalReposError(describeIpcFailure('load local repos', repos.error));
        return;
      }
      setLocalNavStack([{ path: folderPath, repos }]);
      setLocalLeafFolder(null);
    } catch (err) {
      console.error('[Jarvis] Failed to load local repos:', err);
      setLocalReposError(describeIpcFailure('load local repos', err instanceof Error ? err.message : String(err)));
    }
  }, []);

  const handleLocalStepClick = () => {
    const wasOpen = showLocalPanel || showLocalConfig;
    closeAllPanels();
    if (!wasOpen) {
      if (localFolders && localFolders.length > 0) {
        setShowLocalPanel(true);
        if (localFolders.length === 1) {
          // Auto-navigate into the single configured folder
          void loadLocalRepos(localFolders[0].path);
        }
      } else {
        setShowLocalConfig(true);
        setShowLocalPanel(true);
      }
    }
  };

  const handleLocalAddFolder = async () => {
    const result = await window.jarvis.localAddFolder();
    if (result.canceled || result.error) return;
    await loadLocalFolders();
  };

  const handleLocalRemoveFolder = async (folderPath: string) => {
    await window.jarvis.localRemoveFolder(folderPath);
    await loadLocalFolders();
    if (localNavStack.length > 0 && localNavStack[0].path === folderPath) {
      setLocalNavStack([]);
      setLocalLeafFolder(null);
    }
  };

  const handleLocalStartScan = async () => {
    setLocalScanning(true);
    await window.jarvis.localStartScan();
  };

  const handleLocalSelectFolder = async (folderPath: string) => {
    await loadLocalRepos(folderPath);
  };

  const handleLocalSubfolderClick = (childPath: string) => {
    const parentRepos = localNavStack[localNavStack.length - 1]?.repos ?? [];
    const childRepos = getReposUnder(childPath, parentRepos);
    if (hasDeepRepos(childPath, childRepos)) {
      setLocalNavStack((prev) => [...prev, { path: childPath, repos: childRepos }]);
      setLocalLeafFolder(null);
    } else {
      setLocalLeafFolder({ path: childPath, repos: childRepos });
    }
  };

  const handleLocalNavBack = () => {
    if (localLeafFolder) {
      setLocalLeafFolder(null);
    } else if (localNavStack.length > 1) {
      setLocalNavStack((prev) => prev.slice(0, -1));
    } else {
      setLocalNavStack([]);
      if ((localFolders?.length ?? 0) <= 1) {
        setShowLocalPanel(false);
      }
    }
  };

  const handleCloseLocalRepos = () => {
    setLocalLeafFolder(null);
    setLocalNotifRepoPanel(null);
  };

  const handleOpenLocalRepoNotif = async (repoFullName: string) => {
    setLocalNotifRepoPanel(null);
    const notifications = await window.jarvis.listNotificationsForRepo(repoFullName);
    if (isIpcError(notifications)) {
      console.error('[Jarvis] Failed to load notifications for repo:', notifications.error);
      setLocalNotifRepoPanel({ repoFullName, notifications: [] });
      return;
    }
    setLocalNotifRepoPanel({ repoFullName, notifications });
  };

  const handleOpenLocalConfig = () => {
    setShowLocalConfig(true);
    setLocalNavStack([]);
    setLocalLeafFolder(null);
  };

  const handleCloseLocalConfig = () => {
    setShowLocalConfig(false);
    if (localFolders && localFolders.length > 0) {
      setShowLocalPanel(true);
    }
  };

  // Ref for main-scroll to enable scroll-into-view for right-hand panels
  const mainScrollRef = useRef<HTMLDivElement>(null);

  // Scroll rightmost panel into view when a new right-hand panel is opened
  useEffect(() => {
    if (!mainScrollRef.current) return;
    const main = mainScrollRef.current;
    // Defer until after the DOM has reflowed so scrollWidth is correct
    requestAnimationFrame(() => {
      main.scrollTo({ left: main.scrollWidth, behavior: 'smooth' });
    });
  }, [repoPanel, notifRepoPanel, notifDive, showDigest, showLocalPanel, showLocalConfig, localNavStack, localLeafFolder, localNotifRepoPanel, showOllamaPanel, showClaudePanel, showAoePanel]);

  // ── Secrets handlers ────────────────────────────────────────────────────────

  const handleSecretsStartScan = async () => {
    setSecretsScanning(true);
    setSecretsLastResult(null);
    setSecretsScanProgress(null);
    try {
      const result = await window.jarvis.scanRepoSecrets();
      setSecretsLastResult(result);
      setSecretsScanned(true);
      // Reload full list after scan
      const allSecrets = await loadAllSecrets();
      setSecretsList(allSecrets);
    } catch (err) {
      setSecretsLastResult({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      setSecretsScanning(false);
    }
  };

  const loadAllSecrets = async (): Promise<RepoSecret[]> => {
    try {
      const result = await window.jarvis.listAllSecrets();
      if (isIpcError(result)) {
        console.error('[Jarvis] Failed to reload secrets:', result.error);
        setSecretsListError(describeIpcFailure('reload secrets', result.error));
        return [];
      }
      setSecretsListError(null);
      return result;
    } catch (err) {
      setSecretsListError(describeIpcFailure('reload secrets', err instanceof Error ? err.message : String(err)));
      return [];
    }
  };

  const handleSecretsToggle = () => {
    const wasOpen = showSecretsPanel;
    closeAllPanels();
    if (!wasOpen) setShowSecretsPanel(true);
  };

  const handleGroupsToggle = () => {
    const wasOpen = showGroupsPanel;
    closeAllPanels();
    if (!wasOpen) setShowGroupsPanel(true);
  };

  const handleGroupsClose = async () => {
    setShowGroupsPanel(false);
    setOneNoteFilePath(null);
    setOneNoteCacheGroup(null);
    // Refresh group list so the step badge stays current
    try {
      const list = await window.jarvis.groupsList();
      if (isIpcError(list)) {
        console.warn('[Jarvis] Could not refresh groups:', list.error);
        return;
      }
      setGroups(list);
    } catch (err) {
      console.warn('[Jarvis] Could not refresh groups:', err);
    }
  };

  const handleOllamaToggle = () => {
    const wasOpen = showOllamaPanel;
    closeAllPanels();
    if (!wasOpen) setShowOllamaPanel(true);
  };

  const handleClaudeToggle = () => {
    const wasOpen = showClaudePanel;
    closeAllPanels();
    if (!wasOpen) {
      setShowClaudePanel(true);
      // Fresh numbers whenever the panel is opened
      void handleClaudeRefresh();
    }
  };

  const handleClaudeRefresh = async () => {
    setClaudeRefreshing(true);
    try {
      const [status, rl] = await Promise.all([
        window.jarvis.getClaudeStatus(),
        window.jarvis.getClaudeRateLimit(),
      ]);
      setClaudeStatus(status);
      setClaudeRateLimit(rl);
    } catch (err) {
      console.error('[Jarvis] Claude refresh failed:', err);
    } finally {
      setClaudeRefreshing(false);
    }
  };

  const handleClaudeDisconnect = async () => {
    await window.jarvis.disconnectClaude();
    await handleClaudeRefresh();
  };

  const applyAoeStatus = (status: AoeStatus) => {
    aoeStatusRequest.current++;
    setAoeStatus(status);
    setAoeStatusError(null);
  };

  // Kept here so that a start stays visible when switching between Setup and Agent Sessions.
  const aoeStart = useAoeStart(applyAoeStatus);
  // A new status can mean that the settings changed, so ask again which VM there is.
  const aoeVm = useAoeVmStatus(aoeStatus, aoeStart.busy);

  const refreshAoeStatus = async () => {
    const request = ++aoeStatusRequest.current;
    let result: AoeStatus | IpcErrorResponse;
    try {
      result = await window.jarvis.getAoeStatus();
    } catch (err) {
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (request !== aoeStatusRequest.current) return;
    if (isIpcError(result)) setAoeStatusError(result.error);
    else applyAoeStatus(result);
  };

  useEffect(() => {
    let cancelled = false;
    const apply = (snapshot: ActiveSessionsSnapshot) => {
      if (!cancelled) setAoeMergedCount(snapshot.entries.filter((e) => e.session.origin === 'aoe' && e.verdict === 'merged').length);
    };
    const unsubscribe = window.jarvis.onActiveSessionsUpdated(apply);
    window.jarvis.getActiveSessions()
      .then((cached) => { if (cached && !isIpcError(cached)) apply(cached); })
      .catch(() => undefined); // The next sweep brings it.
    return () => { cancelled = true; unsubscribe(); };
  }, []);

  // Asked again whenever the tab opens: the machine may have been turned on or off since.
  useEffect(() => {
    if (activeTab === 'setup') void refreshAoeStatus();
  }, [activeTab]);

  const handleAoeToggle = () => {
    const wasOpen = showAoePanel;
    closeAllPanels();
    if (!wasOpen) setShowAoePanel(true);
  };

  const handleOpenAoeSetup = () => {
    closeAllPanels();
    setShowAoePanel(true);
    setSetupSection('aoe');
    setActiveTab('setup');
  };

  // Picking a setup tab shows that item with its panel open. Only one item's panels are ever
  // open, so the toggle handlers of the item that is picked always open (never close) it.
  const selectSetupSection = (id: SetupSection) => {
    if (id === setupSection) return;
    setSetupSection(id);
    switch (id) {
      case 'github': handleToggleOrgs(); break;
      case 'local': handleLocalStepClick(); break;
      case 'secrets': handleSecretsToggle(); break;
      case 'groups': handleGroupsToggle(); break;
      case 'ollama': handleOllamaToggle(); break;
      case 'claude': handleClaudeToggle(); break;
      case 'aoe': handleAoeToggle(); break;
    }
  };

  const setupMenuItems: SetupMenuItem[] = [
    { id: 'github', label: 'GitHub Account', ...pick(githubStepBadge(oauthStatus?.authenticated, oauthExpired, deviceCode)) },
    { id: 'local', label: 'Local Repositories', ...pick(localReposStepBadge(localFolders, localScanProgress, localScanFinished)) },
    { id: 'secrets', label: 'Secrets', ...pick(secretsStepBadge(secretsScanned, secretsScanning)) },
    { id: 'groups', label: 'Groups', ...pick(groupsStepBadge(groups.length)) },
    { id: 'ollama', label: 'Ollama AI', ...pick(ollamaStepBadge(ollamaStatus)) },
    { id: 'claude', label: 'Claude AI', ...pick(claudeStepBadge(claudeStatus, claudeRateLimit)) },
    { id: 'aoe', label: 'Agent of Empires', ...pick(aoeStepBadge(aoeStatus, aoeStatusError)) },
  ];

  const handleToggleOrgSecretScan = async (orgLogin: string, enabled: boolean) => {
    await window.jarvis.setOrgSecretScan(orgLogin, enabled);
    await loadOrgs();
  };

  const handleToggleFavoriteRepo = async (repoFullName: string) => {
    if (favoritedRepos.has(repoFullName)) {
      await window.jarvis.removeSecretFavorite(repoFullName);
      setFavoritedRepos((prev) => { const next = new Set(prev); next.delete(repoFullName); return next; });
    } else {
      await window.jarvis.addSecretFavorite('repo', repoFullName);
      setFavoritedRepos((prev) => new Set(prev).add(repoFullName));
    }
  };

  return (
    <AoeSessionStartProvider status={aoeStatus} start={aoeStart}>
    <div class="app-shell">
      <div class="app-main-area">
        <div class="main-scroll" ref={mainScrollRef}>
        <div class={`container${(activeTab === 'dashboard' || activeTab === 'groups-dashboard' || activeTab === 'agent-sessions' || activeTab === 'dismiss-history') ? ' container--fill' : ''}`}>
      <div class="search-row">
        <SearchBar />
        <UpdateButton />
        {!showChatPanel && selectedOllamaModel && (
          <button class="chat-reopen-btn" title="Open Chat" aria-label="Open Chat" onClick={handleOpenChat}>💬</button>
        )}
      </div>

      {/* ── Tab bar ──────────────────────────────────────────────────────── */}
      <div class="tab-bar">
        <button
          class={`tab-btn ${activeTab === 'dashboard' ? 'tab-active' : ''}`}
          onClick={() => setActiveTab('dashboard')}
        >📊 Repo Dashboard</button>
        <button
          class={`tab-btn ${activeTab === 'groups-dashboard' ? 'tab-active' : ''}`}
          onClick={() => setActiveTab('groups-dashboard')}
        >📁 Groups Dashboard</button>
        <button
          class={`tab-btn ${activeTab === 'agent-sessions' ? 'tab-active' : ''}`}
          onClick={() => setActiveTab('agent-sessions')}
          title="Running Copilot / Claude sessions and whether their PRs are ready for review"
        >🤖 Agent Sessions{agentSessionsReady > 0 ? <span class="tab-badge">{agentSessionsReady}</span> : ''}</button>
        <button
          class={`tab-btn ${activeTab === 'browser' ? 'tab-active' : ''}`}
          onClick={() => setActiveTab('browser')}
        >🌐 Browser</button>
        <button
          class={`tab-btn ${activeTab === 'setup' ? 'tab-active' : ''}`}
          onClick={() => setActiveTab('setup')}
        >⚙️ Setup</button>
        <button
          class={`tab-btn ${activeTab === 'dismiss-history' ? 'tab-active' : ''}`}
          onClick={() => setActiveTab('dismiss-history')}
          title={dismissedTodayTotal > 0
            ? `Auto-dismissed today:\n${dismissedToday.map((r) => `${reasonLabel(r.reason)}: ${r.count}`).join('\n')}`
            : 'No notifications auto-dismissed today'}
        >🚫 Dismissed{dismissedTodayTotal > 0
          ? <span class="tab-count" aria-label={`${dismissedTodayTotal} auto-dismissed today`}>{dismissedTodayTotal}</span>
          : ''}</button>
      </div>

      {/* Each tab has its own ErrorBoundary so a crashing panel leaves the tab bar and the
          other tabs usable; the one around <App /> is the last resort. The explicit
          keys make sure one tab's boundary, and its error, is never reused for another tab. */}

      {/* ── Dashboard tab ────────────────────────────────────────────────── */}
      {activeTab === 'dashboard' && (
        <ErrorBoundary key="dashboard" label="Repo Dashboard">
          <DashboardPanel dismissedNotifIds={dismissedNotifIds} />
        </ErrorBoundary>
      )}

      {/* ── Dismissed notifications history tab ──────────────────────────── */}
      {activeTab === 'dismiss-history' && (
        <ErrorBoundary key="dismiss-history" label="Dismissed">
          <AutoDismissHistoryPanel onClose={() => setActiveTab('dashboard')} />
        </ErrorBoundary>
      )}

      {/* ── Groups Dashboard tab ─────────────────────────────────────────── */}
      {activeTab === 'groups-dashboard' && (
        <ErrorBoundary key="groups-dashboard" label="Groups Dashboard">
          <GroupsDashboardPanel />
        </ErrorBoundary>
      )}

      {/* ── Agent sessions tab ───────────────────────────────────────────── */}
      {activeTab === 'agent-sessions' && (
        <ErrorBoundary key="agent-sessions" label="Agent Sessions">
          <ActiveSessionsPanel onOpenAoeSetup={handleOpenAoeSetup} aoeStart={aoeStart} aoeSetUp={aoeStatus !== null && aoeStatus.state !== 'not_configured'} />
        </ErrorBoundary>
      )}

      {/* ── Browser Companion tab ─────────────────────────────────────────── */}
      {activeTab === 'browser' && (
        <ErrorBoundary key="browser" label="Browser">
          <BrowserCompanionPanel onBack={() => setActiveTab('dashboard')} />
        </ErrorBoundary>
      )}

      {/* ── Setup tab (original content) ─────────────────────────────────── */}
      {activeTab === 'setup' && (<ErrorBoundary key="setup" label="Setup">

      {/* Every panel next to a step tile has its own ErrorBoundary too, so the tiles stay usable.
          The keys keep panels in one row apart; resetKey drops a panel's error once it shows something else. */}
      <div class="setup-layout">
      <SetupMenu items={setupMenuItems} active={setupSection} onSelect={selectSetupSection} />
      <div class="setup-content">
      {setupSection === 'github' && (
      <div class="github-layout">
        <GitHubStep
          oauthStatus={oauthStatus}
          patStatus={patStatus}
          oauthExpired={oauthExpired}
          patExpiresAt={rateLimit?.pat.configured ? rateLimit.pat.tokenExpiresAt : null}
          deviceCode={deviceCode}
          discoveryProgress={discoveryProgress}
          discoveryFinished={discoveryFinished}
          orgsOpen={showOrgPanel}
          onLogin={handleLogin}
          onToggleOrgs={handleToggleOrgs}
          onOpenSettings={() => void window.jarvis.openSettings()}
          loginDisabled={loginDisabled}
        />

        {showOrgPanel && orgsError && !orgData && (
          <div class="org-panel">
            <IpcErrorBanner message={orgsError} onRetry={loadOrgs} />
          </div>
        )}

        {showOrgPanel && orgData && (
          <ErrorBoundary key="orgs" label="Organizations" onClose={handleToggleOrgs}>
            <OrgPanel
              orgs={orgData.orgs}
              directRepoCount={orgData.directRepoCount}
              starredRepoCount={orgData.starredRepoCount}
              activeOrg={activeOrg}
              notifCounts={notifCounts}
              notifFetching={notifFetching}
              sortByNotifs={sortByNotifs}
              currentUserLogin={currentUserLogin}
              onSelectOrg={handleSelectOrg}
              onNotifDive={handleNotifDive}
              onSortToggle={handleSortToggle}
              onRefresh={doFetchNotifications}
              onToggleOrgSecretScan={handleToggleOrgSecretScan}
              onOrgsChanged={loadOrgs}
            />
          </ErrorBoundary>
        )}

        {repoPanel && (
          <ErrorBoundary key="repos" label="Repositories" resetKey={`${repoPanel.orgLogin}`} onClose={handleCloseRepos}>
            <RepoPanelView
              title={repoPanel.displayName}
              repos={repoPanel.repos}
              loading={repoPanel.loading}
              orgLogin={repoPanel.orgLogin}
              currentUserLogin={currentUserLogin}
              notifCounts={notifCounts}
              sortByNotifs={sortByNotifsRepo}
              error={repoPanel.error}
              onRetry={() => void handleSelectOrg(repoPanel.orgLogin, repoPanel.displayName)}
              onSortToggle={() => setSortByNotifsRepo((v) => !v)}
              onClose={handleCloseRepos}
              onOpenRepoNotif={async (repoFullName) => {
                const notifications = await window.jarvis.listNotificationsForRepo(repoFullName);
                if (isIpcError(notifications)) {
                  console.error('[Jarvis] Failed to load notifications for repo:', notifications.error);
                  setNotifRepoPanel({ repoFullName, notifications: [] });
                  return;
                }
                setNotifRepoPanel({ repoFullName, notifications });
              }}
              onRefreshAll={repoPanel.orgLogin !== '__starred__'
                ? () => void handleRefreshOwner(repoPanel.orgLogin ?? (currentUserLogin ?? ''))
                : undefined}
              refreshingAll={repoPanel.orgLogin !== '__starred__' &&
                refreshingOwners.has(repoPanel.orgLogin ?? (currentUserLogin ?? ''))}
              favoritedRepos={favoritedRepos}
              onToggleFavoriteRepo={handleToggleFavoriteRepo}
            />
          </ErrorBoundary>
        )}

        {notifRepoPanel && (
          <ErrorBoundary key="repo-notifs" label="Notifications" resetKey={notifRepoPanel.repoFullName} onClose={() => setNotifRepoPanel(null)}>
            <NotifRepoPanel
              repoFullName={notifRepoPanel.repoFullName}
              notifications={notifRepoPanel.notifications}
              onClose={() => setNotifRepoPanel(null)}
              onRefresh={() => void handleRefreshRepo(notifRepoPanel.repoFullName)}
              refreshing={refreshingRepos.has(notifRepoPanel.repoFullName)}
              onOpenDigest={() => setShowDigest(true)}
              onDismiss={(id) => {
                setNotifRepoPanel((prev) => prev ? { ...prev, notifications: prev.notifications.filter((n) => n.id !== id) } : null);
                setNotifCounts((prev) => prev ? { ...prev, total: Math.max(0, prev.total - 1), perRepo: { ...prev.perRepo, [notifRepoPanel.repoFullName]: Math.max(0, (prev.perRepo[notifRepoPanel.repoFullName] ?? 1) - 1) } } : prev);
              }}
            />
          </ErrorBoundary>
        )}

        {notifDive && (
          <ErrorBoundary key="org-notifs" label="Notifications" resetKey={`${notifDive.kind}:${notifDive.owner}`} onClose={() => setNotifDive(null)}>
            <OrgNotifPanel
              title={notifDive.title}
              notifications={notifDive.notifications}
              loading={notifDive.loading}
              onClose={() => setNotifDive(null)}
              onRefresh={() => void handleNotifDive(notifDive.owner, notifDive.title, notifDive.kind)}
              refreshing={notifDive.loading}
              onOpenDigest={() => setShowDigest(true)}
              onDismiss={(id) => {
                setNotifDive((prev) => prev ? { ...prev, notifications: prev.notifications.filter((n) => n.id !== id) } : null);
                setNotifCounts((prev) => prev ? { ...prev, total: Math.max(0, prev.total - 1) } : prev);
              }}
            />
          </ErrorBoundary>
        )}

        {showDigest && (
          <ErrorBoundary key="digest" label="Digest" onClose={() => setShowDigest(false)}>
            <DigestPanel
              onClose={() => setShowDigest(false)}
              onOpenRepo={(repoFullName, host) => { void window.jarvis.openUrl(repoWebUrl(repoFullName, host)); }}
            />
          </ErrorBoundary>
        )}
      </div>

      )}

      {setupSection === 'local' && (
      <div class="local-layout">
        <div class="local-step-wrapper">
          <LocalReposStep
            folders={localFolders}
            scanProgress={localScanProgress}
            scanFinished={localScanFinished}
            open={showLocalPanel || showLocalConfig}
            onToggle={handleLocalStepClick}
          />
        </div>

        {localFoldersError && (
          <div class="org-panel">
            <IpcErrorBanner message={localFoldersError} onRetry={() => void loadLocalFolders()} />
          </div>
        )}

        {localReposError && (
          <div class="org-panel">
            <IpcErrorBanner
              message={localReposError}
              onRetry={lastLocalFolderPath ? () => void loadLocalRepos(lastLocalFolderPath) : undefined}
            />
          </div>
        )}

        {showLocalConfig && localFolders !== null && (
          <ErrorBoundary key="local-config" label="Local Folders" onClose={handleCloseLocalConfig}>
            <LocalFolderConfigPanel
              folders={localFolders}
              onAdd={handleLocalAddFolder}
              onRemove={handleLocalRemoveFolder}
              onStartScan={handleLocalStartScan}
              onClose={handleCloseLocalConfig}
              scanning={localScanning}
            />
          </ErrorBoundary>
        )}

        {/* Folder list — only shown when multiple folders and not yet drilled in */}
        {showLocalPanel && localFolders !== null && !showLocalConfig && localNavStack.length === 0 && localFolders.length > 1 && (
          <ErrorBoundary key="local-folders" label="Local Repositories" onClose={handleLocalStepClick}>
            <LocalFolderPanel
              folders={localFolders}
              activeFolder={null}
              onSelectFolder={handleLocalSelectFolder}
              onConfigure={handleOpenLocalConfig}
            />
          </ErrorBoundary>
        )}

        {/* Subfolder drill-down panel */}
        {showLocalPanel && !showLocalConfig && localNavStack.length > 0 && (
          <ErrorBoundary key="local-subfolder" label="Local Repositories" resetKey={localNavStack[localNavStack.length - 1].path} onClose={handleLocalStepClick}>
            <LocalSubfolderPanel
              path={localNavStack[localNavStack.length - 1].path}
              repos={localNavStack[localNavStack.length - 1].repos}
              notifCounts={notifCounts}
              canGoBack={(localFolders?.length ?? 0) > 1 || localNavStack.length > 1}
              initialSortByNotifs={localSortByNotifs}
              onSelectChild={handleLocalSubfolderClick}
              onBack={handleLocalNavBack}
              onConfigure={handleOpenLocalConfig}
              onClearNotif={() => setLocalNotifRepoPanel(null)}
              onSortChange={(v) => { setLocalSortByNotifs(v); void window.jarvis.setPreferences({ localSortByNotifs: v }); }}
            />
          </ErrorBoundary>
        )}

        {localLeafFolder && (
          <ErrorBoundary key="local-repos" label="Local Repositories" resetKey={localLeafFolder.path} onClose={handleCloseLocalRepos}>
            <LocalRepoPanelView
              title={localLeafFolder.path.split(/[\\/]/).filter(Boolean).pop() ?? localLeafFolder.path}
              repos={localLeafFolder.repos}
              notifCounts={notifCounts}
              initialSortKey={localRepoSortKey}
              onOpenRepoNotif={handleOpenLocalRepoNotif}
              onClearNotif={() => setLocalNotifRepoPanel(null)}
              onSortChange={(k) => { setLocalRepoSortKey(k); void window.jarvis.setPreferences({ localRepoSortKey: k }); }}
              onClose={handleCloseLocalRepos}
            />
          </ErrorBoundary>
        )}

        {localNotifRepoPanel && (
          <ErrorBoundary key="local-notifs" label="Notifications" resetKey={localNotifRepoPanel.repoFullName} onClose={() => setLocalNotifRepoPanel(null)}>
            <NotifRepoPanel
              repoFullName={localNotifRepoPanel.repoFullName}
              notifications={localNotifRepoPanel.notifications}
              onClose={() => setLocalNotifRepoPanel(null)}
              onRefresh={() => void handleRefreshRepo(localNotifRepoPanel.repoFullName)}
              refreshing={refreshingRepos.has(localNotifRepoPanel.repoFullName)}
              onDismiss={(id) => {
                setLocalNotifRepoPanel((prev) => prev ? { ...prev, notifications: prev.notifications.filter((n) => n.id !== id) } : null);
                setNotifCounts((prev) => prev ? { ...prev, total: Math.max(0, prev.total - 1), perRepo: { ...prev.perRepo, [localNotifRepoPanel.repoFullName]: Math.max(0, (prev.perRepo[localNotifRepoPanel.repoFullName] ?? 1) - 1) } } : prev);
              }}
            />
          </ErrorBoundary>
        )}
      </div>

      )}

      {setupSection === 'secrets' && (
      <div class="secrets-layout">
        <div class="secrets-step-wrapper">
          <SecretsStep
            scanned={secretsScanned}
            scanning={secretsScanning}
            secretCount={secretsList.length}
            repoCount={new Set(secretsList.map((s) => s.full_name)).size}
            open={showSecretsPanel}
            onToggle={handleSecretsToggle}
          />
        </div>

        {showSecretsPanel && (
          <ErrorBoundary key="secrets" label="Repository Secrets" onClose={() => setShowSecretsPanel(false)}>
            <SecretsScanPanel
              scanning={secretsScanning}
              scanProgress={secretsScanProgress}
              lastResult={secretsLastResult}
              secrets={secretsList}
              listError={secretsListError}
              onRetryList={() => void loadSecretsData()}
              onScan={handleSecretsStartScan}
              onClose={() => setShowSecretsPanel(false)}
            />
          </ErrorBoundary>
        )}
        {showSecretsPanel && (
          <ErrorBoundary key="secrets-hygiene" label="Secrets Hygiene" onClose={() => setShowSecretsPanel(false)}>
            <SecretsHygienePanel secrets={secretsList} />
          </ErrorBoundary>
        )}
      </div>

      )}

      {setupSection === 'groups' && (
      <div class="groups-layout">
        <div class="groups-step-wrapper">
          <GroupsStep groups={groups} open={showGroupsPanel} onToggle={handleGroupsToggle} />
        </div>

        {showGroupsPanel && (
          <ErrorBoundary key="groups" label="Groups" onClose={() => void handleGroupsClose()}>
            <GroupsPanel
              onClose={() => void handleGroupsClose()}
              onOpenOneNote={(path) => { setOneNoteCacheGroup(null); setOneNoteFilePath(path); }}
              onOpenOneNoteCache={(groupId, groupName) => { setOneNoteFilePath(null); setOneNoteCacheGroup({ groupId, groupName }); }}
            />
          </ErrorBoundary>
        )}

        {oneNoteFilePath && (
          <ErrorBoundary key="onenote-section" label="OneNote" resetKey={oneNoteFilePath} onClose={() => setOneNoteFilePath(null)}>
            <OneNoteSectionPanel
              filePath={oneNoteFilePath}
              onClose={() => setOneNoteFilePath(null)}
            />
          </ErrorBoundary>
        )}

        {oneNoteCacheGroup && (
          <ErrorBoundary key="onenote-cache" label="OneNote Cache" resetKey={oneNoteCacheGroup.groupId} onClose={() => setOneNoteCacheGroup(null)}>
            <OneNoteCachePanel
              groupId={oneNoteCacheGroup.groupId}
              groupName={oneNoteCacheGroup.groupName}
              onClose={() => setOneNoteCacheGroup(null)}
            />
          </ErrorBoundary>
        )}
      </div>

      )}

      {setupSection === 'ollama' && (
      <div class="ollama-layout">
        <div class="ollama-step-wrapper">
          <OllamaStep ollama={ollamaStatus} selectedModel={selectedOllamaModel} open={showOllamaPanel} onToggle={handleOllamaToggle} onOpenChat={handleOpenChat} />
        </div>
        {showOllamaPanel && ollamaStatus?.available && (
          <ErrorBoundary key="ollama" label="Ollama" onClose={() => setShowOllamaPanel(false)}>
            <OllamaPanel
              ollama={ollamaStatus}
              selectedModel={selectedOllamaModel}
              onSelectModel={handleSelectOllamaModel}
              onClose={() => setShowOllamaPanel(false)}
            />
          </ErrorBoundary>
        )}
      </div>

      )}

      {setupSection === 'claude' && (
      <div class="ollama-layout">
        <div class="ollama-step-wrapper">
          <ClaudeStep status={claudeStatus} rateLimit={claudeRateLimit} open={showClaudePanel} onToggle={handleClaudeToggle} />
        </div>
        {showClaudePanel && claudeStatus && (
          <ErrorBoundary key="claude" label="Claude" onClose={() => setShowClaudePanel(false)}>
            <ClaudePanel
              status={claudeStatus}
              rateLimit={claudeRateLimit}
              refreshing={claudeRefreshing}
              onRefresh={() => void handleClaudeRefresh()}
              onDisconnect={() => void handleClaudeDisconnect()}
              onClose={() => setShowClaudePanel(false)}
            />
          </ErrorBoundary>
        )}
      </div>

      )}

      {setupSection === 'aoe' && (
      <div class="ollama-layout">
        <div class="ollama-step-wrapper">
          <AoeStep status={aoeStatus} error={aoeStatusError} mergedCount={aoeMergedCount} open={showAoePanel} onToggle={handleAoeToggle} />
        </div>
        {showAoePanel && (aoeStatus || aoeStatusError) && (
          <ErrorBoundary key="aoe" label="Agent of Empires" onClose={() => setShowAoePanel(false)}>
            <AoePanel status={aoeStatus} onStatus={applyAoeStatus} start={aoeStart} mergedCount={aoeMergedCount} onClose={() => setShowAoePanel(false)} />
          </ErrorBoundary>
        )}
      </div>
      )}
      </div>{/* end setup-content */}
      </div>{/* end setup-layout */}

      </ErrorBoundary>)}
        </div>
      </div>
      <ErrorBoundary key="chat" label="Chat">
      <EmbeddedChatPanel
        visible={showChatPanel}
        selectedModel={selectedOllamaModel}
        onClose={() => { setShowChatPanel(false); localStorage.setItem('chat-panel-open', 'false'); }}
        onAgentStart={handleOpenChat}
        onShowRequested={handleOpenChat}
        onNotificationsDismissed={(ids) => {
          console.log('[App] onNotificationsDismissed called with ids:', ids);
          const idSet = new Set(ids.map(String));
          setDismissedNotifIds((prev) => {
            const next = new Set(prev);
            for (const id of ids) next.add(String(id));
            console.log('[App] dismissedNotifIds updated, size:', next.size);
            return next;
          });
          const removeIds = (notifs: StoredNotification[]) => notifs.filter((n) => !idSet.has(String(n.id)));
          setNotifRepoPanel((prev) => prev ? { ...prev, notifications: removeIds(prev.notifications) } : null);
          setLocalNotifRepoPanel((prev) => prev ? { ...prev, notifications: removeIds(prev.notifications) } : null);
          setNotifDive((prev) => prev ? { ...prev, notifications: removeIds(prev.notifications) } : null);
          setNotifCounts((prev) => {
            if (!prev) return prev;
            const newPerRepo = { ...prev.perRepo };
            for (const id of ids) {
              const sid = String(id);
              // find which repo owns this notification from current panel state
              const repo =
                notifRepoPanel?.notifications.find((n) => String(n.id) === sid)?.repo_full_name ??
                localNotifRepoPanel?.notifications.find((n) => String(n.id) === sid)?.repo_full_name ??
                notifDive?.notifications.find((n) => String(n.id) === sid)?.repo_full_name;
              if (repo) newPerRepo[repo] = Math.max(0, (newPerRepo[repo] ?? 1) - 1);
            }
            return { ...prev, total: Math.max(0, prev.total - ids.length), perRepo: newPerRepo };
          });
        }}
      />
      </ErrorBoundary>
      </div>{/* end app-main-area */}
      <BackgroundStatusBar
        agentSessions={agentSessions}
        aoeVm={aoeVm}
        notifFetching={notifFetching}
        discoveryProgress={discoveryProgress}
        discoveryFinished={discoveryFinished}
        localScanning={localScanning}
        localScanProgress={localScanProgress}
        rateLimit={rateLimit}
        claudeRateLimit={claudeRateLimit}
        copilotUsage={copilotUsage}
        onCopilotUsageRefreshed={setCopilotUsage}
        otherAccountsUsage={otherAccountsUsage}
        onRefreshAccountsUsage={reloadAccountsUsage}
      />
    </div>
    </AoeSessionStartProvider>
  );
}

// ── Background status bar ─────────────────────────────────────────────────────

interface BackgroundStatusBarProps {
  agentSessions: ActiveSessionsSnapshot | null;
  aoeVm: AoeVmStatus | null;
  notifFetching: boolean;
  discoveryProgress: DiscoveryProgress | null;
  discoveryFinished: boolean;
  localScanning: boolean;
  localScanProgress: LocalScanProgress | null;
  rateLimit: GitHubRateLimit | null;
  claudeRateLimit: ClaudeRateLimit | null;
  copilotUsage: CopilotUsage | null;
  onCopilotUsageRefreshed: (usage: CopilotUsage) => void;
  otherAccountsUsage: GitHubAccountUsage[];
  onRefreshAccountsUsage: () => void;
}

function BackgroundStatusBar({
  agentSessions,
  aoeVm,
  notifFetching,
  discoveryProgress,
  discoveryFinished,
  localScanning,
  localScanProgress,
  rateLimit,
  claudeRateLimit,
  copilotUsage,
  onCopilotUsageRefreshed,
  otherAccountsUsage,
  onRefreshAccountsUsage,
}: BackgroundStatusBarProps) {
  const [ipcMessage, setIpcMessage] = useState<string | null>(null);
  const fadeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const unsub = window.jarvis.onBackgroundStatus((msg) => {
      setIpcMessage(msg);
      if (fadeTimer.current) clearTimeout(fadeTimer.current);
      fadeTimer.current = setTimeout(() => setIpcMessage(null), 4000);
    });
    return () => {
      unsub();
      if (fadeTimer.current) clearTimeout(fadeTimer.current);
    };
  }, []);

  // Background tasks — loaded directly so the status bar is self-contained
  const [backgroundTasks, setBackgroundTasks] = useState<BackgroundTaskStatus[]>([]);

  const loadTasks = useCallback(async () => {
    try {
      const tasks = await window.jarvis.listBackgroundTasks();
      if (isIpcError(tasks)) {
        console.error('[Jarvis] Failed to load background tasks:', tasks.error);
        return;
      }
      setBackgroundTasks(tasks);
    } catch { /* renderer not ready */ }
  }, []);

  useEffect(() => {
    void loadTasks();
    return window.jarvis.onBackgroundTaskComplete(() => { void loadTasks(); });
  }, [loadTasks]);

  const runTaskNow = useCallback((taskId: string) => {
    setBackgroundTasks((ts) => ts.map((t) => t.id === taskId ? { ...t, running: true } : t));
    void window.jarvis.runBackgroundTaskNow(taskId).then(() => loadTasks());
  }, [loadTasks]);

  const runningCount = backgroundTasks.filter((t) => t.running).length;
  const failedCount = backgroundTasks.filter((t) => !t.running && t.lastStatus === 'failed').length;

  // Derive a message from App state — IPC message takes priority when active
  let derivedMessage: string | null = null;
  const runningTask = backgroundTasks.find((t) => t.running);
  if (runningTask) {
    derivedMessage = `Running: ${runningTask.label}…`;
  } else if (localScanning) {
    if (localScanProgress?.currentFolder) {
      derivedMessage = `Scanning repos… ${localScanProgress.currentFolder}`;
    } else if (localScanProgress) {
      derivedMessage = `Scanning repos… ${localScanProgress.reposFound} found`;
    } else {
      derivedMessage = 'Scanning local repos…';
    }
  } else if (discoveryProgress && !discoveryFinished) {
    const phase = discoveryProgress.phase;
    const count = discoveryProgress.reposFound;
    if (phase === 'starred') {
      derivedMessage = `Discovering starred repos… ${count} found`;
    } else if (phase === 'repos') {
      derivedMessage = `Discovering repos… ${count} found`;
    } else {
      derivedMessage = `Discovering repos (${phase})…`;
    }
  } else if (notifFetching) {
    derivedMessage = 'Fetching notifications…';
  }

  const message = ipcMessage ?? derivedMessage;

  const [claudeHistoryOpen, setClaudeHistoryOpen] = useState(false);

  // Build badges for OAuth and PAT sources (only when configured)
  const oauthBadge = rateLimit?.oauth.configured ? rateLimit.oauth : null;
  const patBadge = rateLimit?.pat.configured ? rateLimit.pat : null;
  const claudeBadge = claudeRateLimit?.configured ? claudeRateLimit : null;
  const copilotBadge = copilotUsage?.configured ? copilotUsage : null;
  const hasAnyBadge = oauthBadge !== null || patBadge !== null || claudeBadge !== null || copilotBadge !== null;

  // Ticker: re-render every second while Claude is rate limited so the
  // countdown to the reset stays live.
  const [, setNowTick] = useState(0);
  useEffect(() => {
    if (!claudeBadge?.limited) return;
    const id = window.setInterval(() => setNowTick((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, [claudeBadge?.limited]);

  // Keep --status-bar-height in sync so fixed panels (e.g. ec-panel) can avoid
  // being hidden behind the status bar.
  useEffect(() => {
    const el = barRef.current;
    if (!el) {
      document.documentElement.style.setProperty('--status-bar-height', '0px');
      return;
    }
    const update = () => {
      document.documentElement.style.setProperty('--status-bar-height', `${Math.ceil(el.getBoundingClientRect().height)}px`);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      ro.disconnect();
      document.documentElement.style.setProperty('--status-bar-height', '0px');
    };
  });

  if (!message && !hasAnyBadge && !agentSessions && !aoeVm && backgroundTasks.length === 0) return null;

  return (
    <div class="bg-status-bar" ref={barRef} aria-live="polite">
      {message && (
        <>
          <span class="bg-status-dot" />
          <span class="bg-status-text">{message}</span>
        </>
      )}
      {(backgroundTasks.length > 0 || hasAnyBadge || agentSessions || aoeVm) && (
        <div class="bg-status-right">
          {backgroundTasks.length > 0 && (
            <div class="bg-status-tasks">
              <span
                class="bg-status-tasks-btn"
                title="Background tasks"
                aria-label={failedCount > 0
                  ? `Background tasks, ${failedCount} failed`
                  : 'Background tasks'}
              >
                ⚙ {runningCount > 0 ? `${runningCount}/${backgroundTasks.length}` : backgroundTasks.length}
                {failedCount > 0 && (
                  <span class="bg-status-tasks-fail-badge" aria-hidden="true">{failedCount}</span>
                )}
              </span>
              <div class="bg-status-tasks-pop">
                {backgroundTasks.map((task) => (
                  <div class="bg-status-task-item">
                    <span
                      class={`bg-status-task-dot bg-status-task-dot--${task.running ? 'running' : task.lastStatus ?? 'waiting'}`}
                    />
                    <span class="bg-status-task-text">
                      <span class="bg-status-task-label">{task.label}</span>
                      {task.lastStatus === 'failed' && task.lastError && (
                        <span class="bg-status-task-error" title={task.lastError}>{task.lastError}</span>
                      )}
                    </span>
                    <button
                      class="bg-status-task-run"
                      disabled={task.running}
                      onClick={() => runTaskNow(task.id)}
                      title={task.lastError ? `Last error: ${task.lastError}` : `Run ${task.label} now`}
                    >
                      {task.running ? 'Running…' : 'Run'}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
          {agentSessions && <ActiveSessionsBadge snapshot={agentSessions} />}
          {aoeVm && <AoeVmBadge key={aoeVm.name} status={aoeVm} />}
          {copilotBadge && (
            <CopilotUsageBadge
              usage={copilotBadge}
              otherAccounts={otherAccountsUsage}
              onOpenSettings={() => void window.jarvis.openSettings()}
              onRefresh={() => {
                window.jarvis.refreshCopilotUsage()
                  .then((res) => { if (!isIpcError(res)) onCopilotUsageRefreshed(res); })
                  .catch(() => { /* non-fatal */ });
                onRefreshAccountsUsage();
              }}
            />
          )}
          {claudeBadge && (
            <span class={`bg-status-claude${claudeHistoryOpen ? ' bg-status-claude--dialog-open' : ''}`}>
              <span
                class={`bg-status-rate-limit bg-status-rate-limit--clickable${claudeBadge.limited ? ' bg-status-rate-limit--limited' : ''}`}
                style={{ color: claudeBadge.error ? '#888' : claudeBadge.limited ? '#f44336' : '#4caf50' }}
                {...historyTriggerProps(() => setClaudeHistoryOpen(true))}
              >
                <ClaudeIcon size={13} class="bg-status-brand-icon" />
                {claudeBadge.error
                  ? 'Claude –'
                  : claudeBadge.limited
                    ? `⏳ Claude limited · ${claudeBadge.resetAt !== null ? formatDurationUntil(claudeBadge.resetAt) : 'resets soon'}`
                    : `Claude${claudeBadge.fiveHour?.utilization != null ? ` ${Math.round(claudeBadge.fiveHour.utilization * 100)}%` : ' ok'}`}
              </span>
              <div class="bg-status-claude-pop">
                <UsageHistorySparkline
                  metric="claude"
                  series={CLAUDE_HISTORY_SERIES}
                  refreshKey={claudeBadge.fetchedAt}
                  legendSuffix=" % used"
                />
                {([
                  ['5-hour window', claudeBadge.fiveHour],
                  ['7-day window', claudeBadge.sevenDay],
                ] as const).map(([label, win]) => (
                  <div class="bg-status-claude-row" key={label}>
                    <span class="bg-status-claude-label">{label}</span>
                    {win ? (
                      <>
                        <span class={`bg-status-claude-state${win.limited ? ' bg-status-claude-state--limited' : win.utilization !== null && win.utilization >= 0.8 ? ' bg-status-claude-state--warning' : ' bg-status-claude-state--available'}`}>
                          {win.limited ? 'Exhausted' : win.utilization !== null ? `${Math.round(win.utilization * 100)}% used` : 'OK'}
                        </span>
                        {win.reset !== null && (
                          <span class="bg-status-claude-reset">
                            {formatDurationUntil(win.reset)} · {new Date(win.reset * 1000).toLocaleTimeString()}
                          </span>
                        )}
                      </>
                    ) : (
                      <span class="bg-status-claude-state bg-status-claude-state--unknown">No data</span>
                    )}
                  </div>
                ))}
                {claudeBadge.error && (
                  <div class="bg-status-claude-error">Check failed: {claudeBadge.error}</div>
                )}
                <div class="bg-status-claude-checked">
                  Last checked {new Date(claudeBadge.fetchedAt).toLocaleTimeString()} · click the badge for the full history
                </div>
              </div>
              {claudeHistoryOpen && (
                <UsageHistoryDialog
                  title="Claude usage history"
                  metric="claude"
                  series={CLAUDE_HISTORY_SERIES}
                  mode="used"
                  format={(v) => `${Math.round(v)}%`}
                  showLimit={false}
                  initialRangeMs={24 * 60 * 60 * 1000}
                  footnote="sampled every 2 minutes while Jarvis runs"
                  resets={{
                    five_hour: describeClaudeReset(claudeBadge.fiveHour?.reset ?? null),
                    seven_day: describeClaudeReset(claudeBadge.sevenDay?.reset ?? null),
                  }}
                  onClose={() => setClaudeHistoryOpen(false)}
                />
              )}
            </span>
          )}
          {hasAnyBadge && (oauthBadge || patBadge) && (
            <div class="bg-status-rate-limits">
              {oauthBadge && rateLimit && <GitHubRateLimitBadge label="OAuth" source={oauthBadge} apiCalls={rateLimit.apiCalls} rateLimit={rateLimit} />}
              {patBadge && rateLimit && <GitHubRateLimitBadge label="PAT" source={patBadge} apiCalls={rateLimit.apiCalls} rateLimit={rateLimit} />}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** "in 2h 10m · 4:30 PM" for a window reset (unix seconds), or null when unknown. */
function describeClaudeReset(reset: number | null): string | null {
  if (reset === null) return null;
  return `${formatDurationUntil(reset)} · ${new Date(reset * 1000).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`;
}

const CLAUDE_HISTORY_SERIES = [
  { key: 'five_hour', label: '5-hour window', color: '#64b5f6' },
  { key: 'seven_day', label: '7-day window', color: '#ce93d8' },
];

// ── Mount ────────────────────────────────────────────────────────────────────

document.body.classList.add('onboarding');
const root = document.getElementById('app')!;
installGlobalErrorHandlers();
render(<ErrorBoundary label="this window"><App /></ErrorBoundary>, root);

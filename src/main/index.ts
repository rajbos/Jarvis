
import { app, BrowserWindow, Tray, Menu, session, crashReporter, dialog, shell, powerMonitor } from 'electron';
import path from 'path';
import { getDatabase, getDatabaseRecovery, closeDatabase } from '../storage/database';
import { loadConfig } from '../agent/config';
import pkg from '../../package.json';
import { createTray } from './tray';
import { createOnboardingWindow, createSettingsWindow, createAboutWindow } from './windows';
import { getOnboardingStatus, completeOnboardingStep } from '../agent/onboarding';
import { registerIpcHandlers, startDiscoveryIfAuthed } from './ipc-handlers';
import { abortAllAgentSessions } from '../plugins/agents/handler';
import { startBackgroundTasks, stopBackgroundTasks, getBackgroundTaskScheduler } from './background-tasks';
import { checkPatForExpiry, checkOAuthForExpiry } from '../plugins/github-auth/handler';
import { checkOllama } from '../services/ollama';
import { saveDatabase } from '../storage/database';
import { stopBridgeServer } from '../plugins/browser-companion/server';
import { logger, setLogLevel, enableFileLogging } from '../services/logger';
import { showSafeNotification } from '../services/notifications';
import { startStallWatchdog } from '../services/stall-watchdog';
import { STALL_NOTIFY_THRESHOLD_MS, buildStallDiagnostic, reportFreeze, setFreezeReportSender, setUserAttentionProbe } from './freeze-diagnostics';
import { checkForUpdates, registerUpdateIpcHandlers, startUpdateChecks, stopUpdateChecks, onUpdateCheckResume } from './update-checker';
import { notifyRenderersOfResume, registerPowerResumeHandler } from './power-resume';
import { pushFireBrief } from '../plugins/fire-brief/handler';
import { registerDiagnosticsIpcHandlers } from './diagnostics';
import { registerAppWindowIpcHandlers } from './app-window-ipc';
import { buildCrashDiagnostic, detectNewCrashDumps, trimCrashDumps } from './crash-dumps';
import type { DiagnosticReport } from '../types/ipc-payloads';
import { safeSend } from '../plugins/ipc-utils';
if (process.env.JARVIS_CONFIG_DIR) {
  app.setPath('userData', path.join(process.env.JARVIS_CONFIG_DIR, 'electron'));
} else if (!app.isPackaged) {
  // `electron dist/main/index.js` finds no package.json, so the dev build is
  // named "Electron" and would use %APPDATA%\Electron. safeStorage's OS key
  // lives in userData, so the dev build could not decrypt keystore.bin in
  // %APPDATA%\Jarvis and replaced it, locking the installed app out of every
  // stored token. Use the installed app's folder so both share one key.
  app.setPath('userData', path.join(app.getPath('appData'), 'Jarvis'));
}
// 'info' in packaged builds so the startup timeline and per-task run lines reach
// main.log; that is what diagnoses a hang on launch (5 MB cap, rotated).
setLogLevel(app.isPackaged ? 'info' : 'debug');
const startupT0 = Date.now();
let startupLast = startupT0;
/** Log a startup milestone with total elapsed time and time since the previous one. */
function startupStep(step: string): void {
  const now = Date.now();
  logger.info(`[Startup] ${step} (+${now - startupLast}ms, ${now - startupT0}ms total)`);
  startupLast = now;
}

// Packaged builds have no attached console, so persist logs to disk
// (%APPDATA%\Jarvis\logs\main.log on Windows) and keep native crash dumps
// locally under app.getPath('crashDumps') — nothing is uploaded.
app.setAppLogsPath();
try {
  enableFileLogging(app.getPath('logs'));
} catch (err) {
  logger.warn('[Main] Could not enable file logging:', err);
}
crashReporter.start({ uploadToServer: false, compress: true });
// Report dumps written since the last run (surfaced once the window is up), then
// cap how many are kept so the folder cannot grow unbounded.
let pendingCrashReport: DiagnosticReport | null = null;
try {
  const crashDir = app.getPath('crashDumps');
  const fresh = detectNewCrashDumps(crashDir, path.join(app.getPath('userData'), 'crash-dumps-seen.json'));
  if (fresh.length > 0) {
    logger.warn(`[Crash] ${fresh.length} native crash dump(s) written since the last run (see ${crashDir})`);
    pendingCrashReport = buildCrashDiagnostic(fresh, crashDir);
  }
  const removed = trimCrashDumps(crashDir);
  if (removed > 0) logger.info(`[Crash] Removed ${removed} old crash dump(s)`);
} catch (err) {
  logger.warn('[Crash] Crash dump housekeeping failed:', err);
}
logger.info(`[Startup] Jarvis ${pkg.version} starting (pid ${process.pid}, electron ${process.versions.electron}, ${process.platform}/${process.arch})`);

// Catch-all for main-process failures outside initialize(). Registering these
// replaces Electron's default error dialog; the error lands in the log file and
// the app keeps running in the tray.
// Log every stretch where the main thread was blocked for 1s+, naming the
// background tasks that were running, to pin down what freezes the window.
startStallWatchdog({
  context: () => {
    const running = getBackgroundTaskScheduler()?.listTasks().filter((t) => t.running).map((t) => t.id) ?? [];
    return `running tasks: ${running.length ? running.join(', ') : 'none'}`;
  },
  notifyThresholdMs: STALL_NOTIFY_THRESHOLD_MS,
  onStall: (lagMs, context) => reportFreeze(buildStallDiagnostic(lagMs, context)),
});

process.on('uncaughtException', (err) => {
  logger.error('[Main] Uncaught exception:', err);
});
process.on('unhandledRejection', (reason) => {
  logger.error('[Main] Unhandled promise rejection:', reason);
});

let mainWindow: BrowserWindow | null = null;
setFreezeReportSender((report) => {
  safeSend(mainWindow, 'diagnostics:show', report);
});
setUserAttentionProbe(() => !!mainWindow && !mainWindow.isDestroyed()
  && mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused());
let settingsWindow: BrowserWindow | null = null;
let aboutWindow: BrowserWindow | null = null;
 
let _tray: Tray | null = null;
let currentDb: Awaited<ReturnType<typeof getDatabase>> | null = null;

async function initialize(): Promise<void> {
  startupStep('initialize() begin');
  const config = loadConfig();
  startupStep('config loaded');

  // Initialize the database (creates it if not present)
  const db = await getDatabase(config.storage.database);
  currentDb = db;
  logger.info('Database initialized at:', config.storage.database);
  startupStep('database ready');
  const recovery = getDatabaseRecovery();
  if (recovery) {
    void dialog.showMessageBox({
      type: 'warning',
      title: 'Jarvis — database restored from backup',
      message: 'The Jarvis database was corrupt and has been restored from a backup.',
      detail:
        `Backup used: ${recovery.backupPath} (${recovery.backupDate.toLocaleString()})\n` +
        'Changes made after that time are missing.\n\n' +
        `The unreadable file was kept as ${recovery.preservedPath}`,
    });
  }

  // Register IPC handlers for renderer ↔ main communication
  registerIpcHandlers(db, () => mainWindow);
  registerUpdateIpcHandlers(() => mainWindow);
  registerDiagnosticsIpcHandlers();
  // Let the renderer open the Settings window (e.g. from the "PAT expired" banner)
  registerAppWindowIpcHandlers(showSettingsWindow);
  startupStep('IPC handlers registered');
  // Validate the stored GitHub PAT / OAuth token on startup and after resume
  // from sleep; warn clearly when it has expired or been revoked instead of
  // silently failing API calls later.
  const runAuthExpiryChecks = (when: string): void => {
    checkPatForExpiry(db, () => mainWindow).then((expired) => {
      if (!expired) return;
      showSafeNotification(
        'Jarvis — GitHub token expired',
        'Your GitHub Personal Access Token has expired or been revoked. Open Settings → GitHub Access to enter a new one.',
        { tag: '[PAT]', onClick: () => showSettingsWindow() },
      );
    }).catch((err) => {
      logger.warn(`[PAT] ${when} validity check failed:`, err);
    });

    checkOAuthForExpiry(db, () => mainWindow).then((expired) => {
      if (!expired) return;
      showSafeNotification(
        'Jarvis — GitHub sign-in expired',
        'Your GitHub sign-in has expired or been revoked. Open Jarvis and sign in again to reconnect.',
        { tag: '[OAuth]', onClick: () => showSettingsWindow() },
      );
    }).catch((err) => {
      logger.warn(`[OAuth] ${when} validity check failed:`, err);
    });
  };
  runAuthExpiryChecks('Startup');

  registerPowerResumeHandler(powerMonitor, () => {
    runAuthExpiryChecks('Resume');
    onUpdateCheckResume();
    getBackgroundTaskScheduler()?.onResume();
    void pushFireBrief(db, () => mainWindow, true);
    notifyRenderersOfResume(BrowserWindow.getAllWindows(), safeSend);
  });

  // Check if Ollama is available and update onboarding step accordingly
  checkOllama().then((ollama) => {
    const currentStatus = getOnboardingStatus(db);
    if (ollama.available && currentStatus.ollama === 'pending') {
      completeOnboardingStep(db, 'ollama');
      saveDatabase();
      logger.info('[Ollama] Found with', ollama.models.length, 'model(s) — onboarding step marked complete');
    } else if (!ollama.available && currentStatus.ollama === 'pending') {
      logger.debug('[Ollama] Not found at startup:', ollama.error);
    }
  }).catch((err) => {
    logger.error('[Ollama] Startup check failed:', err);
  });

  // Check onboarding status
  const onboarding = getOnboardingStatus(db);
  const needsOnboarding = Object.values(onboarding).some((s) => s === 'pending');

  const openChat = () => { safeSend(mainWindow, 'chat:open'); };

  // Build native application menu
  const appMenu = Menu.buildFromTemplate([
    {
      label: pkg.name.charAt(0).toUpperCase() + pkg.name.slice(1),
      submenu: [
        { label: 'Open Chat', click: openChat },
        { label: 'Settings', click: () => showSettingsWindow() },
        { label: 'About', click: () => showAboutWindow() },
        { label: 'Check for Updates…', click: () => { void checkForUpdates(true); } },
        { type: 'separator' },
        {
          label: 'Toggle Developer Tools',
          accelerator: process.platform === 'darwin' ? 'Alt+Command+I' : 'Ctrl+Shift+I',
          click: () => { mainWindow?.webContents.toggleDevTools(); },
        },
        { label: 'Open Logs Folder', click: () => { void shell.openPath(app.getPath('logs')); } },
        { label: 'Open Crash Dumps Folder', click: () => { void shell.openPath(app.getPath('crashDumps')); } },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
  ]);
  Menu.setApplicationMenu(appMenu);

  // Create system tray
  _tray = createTray(() => {
    showMainWindow();
  }, () => {
    showSettingsWindow();
  }, openChat);

  // Electron 44 removed wasOpenedAsHidden/openAsHidden; on Windows we detect a
  // hidden login launch via the --hidden arg we register in setLoginItemSettings.
  const startedHidden = process.argv.includes('--hidden') || config.electron.startMinimized;

  startupStep('tray created');
  if (!startedHidden) {
    showMainWindow();
    startupStep('main window created');
  }

  // If GitHub auth is already set up, start background discovery
  const githubReady = !needsOnboarding || onboarding.github_oauth === 'completed';
  if (githubReady) {
    startDiscoveryIfAuthed(db, () => mainWindow);
    startupStep('discovery started');
  }

  // Start centralized main-process background jobs. These continue to run even
  // when renderer panels are not mounted.
  startBackgroundTasks(db, () => mainWindow, { githubReady });
  startupStep('background tasks started');

  // Register for startup on login (only when packaged — in dev mode the bare
  // electron.exe would be registered without the app path, causing the default
  // Electron splash screen to appear on every Windows boot)
  if (app.isPackaged) {
    app.setLoginItemSettings({
      openAtLogin: config.electron.openAtLogin,
      args: ['--hidden'],
    });
  }
  startUpdateChecks();
  startupStep('initialize() complete');
}

function showMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  mainWindow = createOnboardingWindow(currentDb!);
  mainWindow.once('ready-to-show', () => {
    startupStep('main window ready-to-show');
    mainWindow?.show();
    mainWindow?.focus();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.webContents.once('did-finish-load', () => {
    // Give the first agent-session sweep and the renderer listeners a moment, then show the brief.
    setTimeout(() => {
      if (currentDb) void pushFireBrief(currentDb, () => mainWindow, true);
    }, 15000);
    if (!pendingCrashReport) return;
    const report = pendingCrashReport;
    pendingCrashReport = null;
    // Give the renderer a moment to mount its diagnostics listener.
    setTimeout(() => {
      safeSend(mainWindow, 'diagnostics:show', report);
    }, 3000);
  });
}

function showSettingsWindow(): void {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return;
  }
  settingsWindow = createSettingsWindow(currentDb ?? undefined);
  settingsWindow.on('closed', () => {
    settingsWindow = null;
  });
}
function showAboutWindow(): void {
  if (aboutWindow && !aboutWindow.isDestroyed()) {
    aboutWindow.show();
    aboutWindow.focus();
    return;
  }
  aboutWindow = createAboutWindow();
  aboutWindow.on('closed', () => {
    aboutWindow = null;
  });
}

// In packaged (production) builds, enforce a single instance so the user can't
// accidentally open two Jarvis windows.  In development the watch-electron
// watcher is already responsible for process lifecycle; skipping the lock
// prevents races where a fast restart tries to acquire the lock before the
// previous process has fully released it.
if (app.isPackaged) {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    logger.info('[Main] Another instance is already running — quitting.');
    app.quit();
  } else {
    app.on('second-instance', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
  }
}

app.whenReady().then(() => {
  startupStep('electron ready');
  // Content Security Policy: prevent inline scripts, eval(), and
  // unauthorized resource loads even if the renderer is compromised.
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https://avatars.githubusercontent.com data:; connect-src 'self'",
        ],
      },
    });
  });
  // Deny all Chromium permission requests (camera, mic, geo,
  // notifications, etc.) — Jarvis is a local desktop app.
  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  initialize().catch((err) => {
    logger.error('[Main] Fatal initialization error:', err);
    dialog.showErrorBox('Jarvis could not start', err instanceof Error ? err.message : String(err));
    app.quit();
  });
});

app.on('window-all-closed', () => {
  // Don't quit on window close — keep running in tray
});

app.on('before-quit', () => {
  stopUpdateChecks();
  stopBackgroundTasks();
  stopBridgeServer();
  abortAllAgentSessions();
  closeDatabase();
});

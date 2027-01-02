'use strict';

const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  app,
  BrowserWindow,
  Notification,
  Tray,
  Menu,
  ipcMain,
  shell,
  session,
  desktopCapturer,
  nativeImage,
  safeStorage,
  screen,
} = require('electron');

const WEB_ORIGIN = 'https://allgood-chat.vercel.app';
const TRUSTED_WEB_ORIGINS = new Set([
  WEB_ORIGIN,
  'https://relay-two-woad.vercel.app',
]);
const START_URL = `${WEB_ORIGIN}/chat`;
const API_BASE = 'https://relay-server-dq37.onrender.com';
const STREAM_URL = `${API_BASE}/api/push/stream`;

const BACKOFFS_MS = [2000, 4000, 8000, 15000];
const MAX_HANDLED_CALLS = 64;
const CALL_POPUP_AUTO_CLOSE_MS = 45000;
const SSE_SOCKET_TIMEOUT_MS = 65000;

let mainWindow = null;
let callWindow = null;
let tray = null;
let isQuitting = false;
let shownTrayHint = false;

let activeRequest = null;
let activeToken = '';
let reconnectTimer = null;
let reconnectAttempt = 0;
let sseRunning = false;
let sseConnected = false;
let lastError = '';
let lastConnectedAt = 0;

let currentPopupCallId = '';
let callAutoCloseTimer = null;
let pendingGoogleAuth = null;
let speechProc = null;
let speechStopping = false;

const { getDesktopUpdateMode } = require('./updater-policy.cjs');

let autoUpdater = null;
try {
  ({ autoUpdater } = require('electron-updater'));
} catch {
  autoUpdater = null;
}

const isPortableBuild = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
const updateMode = getDesktopUpdateMode({
  platform: process.platform,
  isPortableBuild,
  hasMacCodeSigning: false,
});
const usesManualReleaseCheck = updateMode === 'manual';
let updateInitialized = false;
let lastBroadcastPct = -1;
let updateCheckTimer = null;

const updateState = {
  supported: Boolean(app.isPackaged && (usesManualReleaseCheck || autoUpdater)),
  platform: 'desktop',
  updateMode,
  currentVersion: app.getVersion(),
  status: 'idle',
  latestVersion: '',
  progress: 0,
  releaseNotes: '',
  error: '',
};

const handledCallIds = new Set();

function assetPath(fileName) {
  return path.join(__dirname, '..', 'assets', fileName);
}

function getConfigPath() {
  return path.join(app.getPath('userData'), 'relay-config.json');
}

function readConfig() {
  try {
    const raw = fs.readFileSync(getConfigPath(), 'utf8');
    const parsed = JSON.parse(raw);
    let streamToken = '';
    if (typeof parsed.streamTokenEnc === 'string' && parsed.streamTokenEnc) {
      if (safeStorage.isEncryptionAvailable()) {
        try {
          streamToken = safeStorage.decryptString(Buffer.from(parsed.streamTokenEnc, 'base64'));
        } catch {
          streamToken = '';
        }
      }
    } else if (typeof parsed.streamToken === 'string') {
      streamToken = parsed.streamToken;
    }
    return {
      streamToken,
      openAtLogin: typeof parsed.openAtLogin === 'boolean' ? parsed.openAtLogin : true,
      hasInitializedLoginItem: Boolean(parsed.hasInitializedLoginItem),
    };
  } catch {
    return {
      streamToken: '',
      openAtLogin: true,
      hasInitializedLoginItem: false,
    };
  }
}

function isExactRelayOrigin(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    return TRUSTED_WEB_ORIGINS.has(new URL(rawUrl).origin);
  } catch {
    return false;
  }
}

function writeConfig(next) {
  try {
    const dir = path.dirname(getConfigPath());
    fs.mkdirSync(dir, { recursive: true });
    const payload = {
      openAtLogin: Boolean(next.openAtLogin),
      hasInitializedLoginItem: true,
    };
    const token = typeof next.streamToken === 'string' ? next.streamToken.trim() : '';
    if (token) {
      if (safeStorage.isEncryptionAvailable()) {
        payload.streamTokenEnc = safeStorage.encryptString(token).toString('base64');
      } else if (!app.isPackaged) {
        payload.streamToken = token;
      }
    }
    fs.writeFileSync(getConfigPath(), JSON.stringify(payload, null, 2), 'utf8');
  } catch {
    // Ignore write failures in read-only environments.
  }
}

let appConfig = {
  streamToken: '',
  openAtLogin: true,
  hasInitializedLoginItem: false,
};

function extractJwtSub(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return '';
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const json = JSON.parse(Buffer.from(padded, 'base64').toString('utf8'));
    return typeof json.sub === 'string' ? json.sub : '';
  } catch {
    return '';
  }
}

function markCallHandled(callId) {
  const clean = String(callId || '').trim();
  if (!clean) return;
  if (handledCallIds.has(clean)) return;
  if (handledCallIds.size >= MAX_HANDLED_CALLS) {
    const oldest = handledCallIds.values().next().value;
    handledCallIds.delete(oldest);
  }
  handledCallIds.add(clean);
}

function wasCallHandled(callId) {
  const clean = String(callId || '').trim();
  return clean ? handledCallIds.has(clean) : false;
}

function isMainWindowActive() {
  return Boolean(
    mainWindow &&
      !mainWindow.isDestroyed() &&
      mainWindow.isVisible() &&
      !mainWindow.isMinimized() &&
      mainWindow.isFocused(),
  );
}

function showAndFocusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

function closeCallPopup() {
  if (callAutoCloseTimer) {
    clearTimeout(callAutoCloseTimer);
    callAutoCloseTimer = null;
  }
  currentPopupCallId = '';
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.flashFrame(false);
  }
  if (callWindow && !callWindow.isDestroyed()) {
    try {
      callWindow.destroy();
    } catch {
      // Ignore destroy race.
    }
  }
  callWindow = null;
}

function openIncomingCallPopup(payload) {
  const callId = String(payload.callId || `call-${Date.now()}`).trim();
  const isTest = callId.startsWith('test-');
  if (!isTest && wasCallHandled(callId)) return;
  if (callWindow && !callWindow.isDestroyed() && currentPopupCallId === callId) return;
  if (!isTest && isMainWindowActive()) return;

  closeCallPopup();
  currentPopupCallId = callId;

  const display = screen.getPrimaryDisplay();
  const area = display.workArea;
  const popupWidth = 420;
  const popupHeight = 236;
  const x = Math.round(area.x + (area.width - popupWidth) / 2);
  const y = Math.round(area.y + Math.max(48, (area.height - popupHeight) / 3));

  callWindow = new BrowserWindow({
    width: popupWidth,
    height: popupHeight,
    x,
    y,
    frame: false,
    transparent: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    focusable: true,
    skipTaskbar: false,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#0b1018',
    icon: assetPath('icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'call-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: !app.isPackaged,
    },
  });

  if (app.isPackaged) {
    callWindow.webContents.on('devtools-opened', () => callWindow?.webContents.closeDevTools());
  }

  let shown = false;
  const reveal = () => {
    if (shown || !callWindow || callWindow.isDestroyed()) return;
    shown = true;
    try {
      callWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch {
      // Unsupported on some platforms.
    }
    callWindow.setAlwaysOnTop(true, 'screen-saver');
    callWindow.show();
    callWindow.moveTop();
    callWindow.focus();
  };

  callWindow.setAlwaysOnTop(true, 'screen-saver');
  callWindow.once('ready-to-show', () => {
    reveal();
  });
  callWindow.loadFile(path.join(__dirname, 'incoming-call.html'));
  callWindow.webContents.once('did-finish-load', () => {
    if (!callWindow || callWindow.isDestroyed()) return;
    callWindow.webContents.send('call:data', {
      callId,
      callerName: String(payload.callerName || 'allgood? Caller'),
      kind: payload.kind === 'video' ? 'video' : 'audio',
      convId: String(payload.convId || ''),
      userId: String(payload.userId || ''),
      rejectToken: String(payload.rejectToken || ''),
    });
    reveal();
  });

  callWindow.on('closed', () => {
    callWindow = null;
    if (callAutoCloseTimer) {
      clearTimeout(callAutoCloseTimer);
      callAutoCloseTimer = null;
    }
    currentPopupCallId = '';
  });

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.flashFrame(true);
  }

  callAutoCloseTimer = setTimeout(() => {
    closeCallPopup();
  }, CALL_POPUP_AUTO_CLOSE_MS);
}

function showOsNotification({ title, body, urlPath }) {
  if (!Notification.isSupported()) return;
  const safePath =
    typeof urlPath === 'string' && urlPath.startsWith('/') && !/^\/[/\\]/.test(urlPath)
      ? urlPath
      : '/chat';
  const notif = new Notification({
    title: String(title || 'allgood?'),
    body: String(body || 'New message'),
    icon: assetPath('icon.png'),
    silent: false,
  });
  notif.on('click', () => {
    showAndFocusMainWindow();
    if (mainWindow && !mainWindow.isDestroyed() && safePath) {
      mainWindow.loadURL(`${WEB_ORIGIN}${safePath}`);
    }
  });
  notif.show();
}

function notifyMainWindowCallDismissed(callId) {
  if (
    mainWindow &&
    !mainWindow.isDestroyed() &&
    !mainWindow.webContents.isLoading() &&
    isExactRelayOrigin(mainWindow.webContents.getURL())
  ) {
    mainWindow.webContents
      .executeJavaScript(`window.__relayCallDismissed?.(${JSON.stringify(String(callId || ''))})`)
      .catch(() => {});
  }
}

function handleSseEvent(data) {
  const type = String(data.type || '');
  if (type === 'call_invite') {
    openIncomingCallPopup({
      callId: data.callId || `call-${Date.now()}`,
      callerName: data.callerName || 'allgood? Caller',
      kind: data.kind || 'audio',
      convId: data.conversationId || '',
      userId: data.userId || '',
      rejectToken: data.rejectToken || '',
    });
    return;
  }

  if (type === 'call_dismiss') {
    const dismissId = String(data.callId || '').trim();
    markCallHandled(dismissId);
    if (!dismissId || currentPopupCallId === dismissId) {
      closeCallPopup();
    }
    notifyMainWindowCallDismissed(dismissId);
    return;
  }

  if (type === 'call_ended') {
    const endedId = String(data.callId || '').trim();
    const alreadyHandled = wasCallHandled(endedId);
    markCallHandled(endedId);
    if (!endedId || currentPopupCallId === endedId) {
      closeCallPopup();
    }
    notifyMainWindowCallDismissed(endedId);
    if (!alreadyHandled) {
      showOsNotification({
        title: data.title || 'Missed call',
        body: data.body || 'Missed call on allgood?',
        urlPath: data.url || '/chat',
      });
    }
    return;
  }

  if (type !== 'test' && isMainWindowActive()) return;
  showOsNotification({
    title: data.title || 'allgood?',
    body: data.body || 'New message',
    urlPath: data.url || '/chat',
  });
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function destroyActiveRequest() {
  if (activeRequest) {
    try {
      activeRequest.destroy();
    } catch {
      // Ignore socket close race.
    }
    activeRequest = null;
  }
}

function scheduleReconnect() {
  if (!sseRunning || !appConfig.streamToken) return;
  clearReconnectTimer();
  const delay = BACKOFFS_MS[Math.min(reconnectAttempt, BACKOFFS_MS.length - 1)];
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectSseLoop();
  }, delay);
}

function connectSseLoop() {
  if (!sseRunning) return;
  const token = String(appConfig.streamToken || '').trim();
  if (!token) {
    sseRunning = false;
    sseConnected = false;
    updateTrayMenu();
    return;
  }

  destroyActiveRequest();
  activeToken = token;

  let settled = false;
  let lineBuffer = '';

  const finishAttempt = (errText, shouldRetry) => {
    if (settled) return;
    settled = true;
    activeRequest = null;
    sseConnected = false;
    if (errText) lastError = errText;
    updateTrayMenu();
    if (shouldRetry && sseRunning) {
      scheduleReconnect();
    }
  };

  const parsedUrl = new URL(STREAM_URL);
  const req = https.request(
    {
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || 443,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'text/event-stream',
        'Accept-Encoding': 'identity',
        'Cache-Control': 'no-cache',
      },
    },
    (res) => {
      const status = res.statusCode || 0;
      if (status === 401 || status === 403) {
        res.resume();
        appConfig.streamToken = '';
        writeConfig(appConfig);
        sseRunning = false;
        finishAttempt(`HTTP ${status} (sign in again)`, false);
        return;
      }

      if (status !== 200) {
        res.resume();
        finishAttempt(`HTTP ${status}`, true);
        return;
      }

      reconnectAttempt = 0;
      sseConnected = true;
      lastError = '';
      lastConnectedAt = Date.now();
      updateTrayMenu();

      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        lineBuffer += chunk;
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() || '';
        for (const rawLine of lines) {
          if (rawLine.startsWith('data:')) {
            const jsonStr = rawLine.slice(5).trim();
            if (jsonStr.startsWith('{')) {
              try {
                const payload = JSON.parse(jsonStr);
                handleSseEvent(payload);
              } catch {
                // Ignore malformed SSE event payloads.
              }
            }
          }
        }
      });

      res.on('end', () => finishAttempt('Stream closed', true));
      res.on('error', (err) => finishAttempt(err.message || 'Stream error', true));
    },
  );

  req.setTimeout(SSE_SOCKET_TIMEOUT_MS, () => {
    req.destroy(new Error('Stream heartbeat timeout'));
  });

  req.on('error', (err) => {
    finishAttempt(err.message || 'Connection error', true);
  });

  activeRequest = req;
  req.end();
}

function startSseStream(streamToken) {
  const clean = String(streamToken || '').trim();
  if (clean.length < 16) return;

  const currentSub = extractJwtSub(activeToken);
  const nextSub = extractJwtSub(clean);
  const userChanged =
    Boolean(activeToken) &&
    activeToken !== clean &&
    (currentSub !== nextSub || !currentSub);

  appConfig.streamToken = clean;
  writeConfig(appConfig);

  if (sseRunning && sseConnected && !userChanged) {
    activeToken = clean;
    updateTrayMenu();
    return;
  }

  sseRunning = true;
  reconnectAttempt = 0;
  clearReconnectTimer();
  destroyActiveRequest();
  connectSseLoop();
  updateTrayMenu();
}

function stopSseStream() {
  appConfig.streamToken = '';
  writeConfig(appConfig);
  activeToken = '';
  sseRunning = false;
  sseConnected = false;
  lastError = '';
  clearReconnectTimer();
  destroyActiveRequest();
  closeCallPopup();
  updateTrayMenu();
}

function postRejectPush(callId, userId, rejectToken) {
  if (!callId || !userId || !rejectToken || callId.startsWith('test-')) return;
  try {
    const encodedId = encodeURIComponent(callId);
    const body = JSON.stringify({ userId, rejectToken });
    const parsedUrl = new URL(`${API_BASE}/api/calls/${encodedId}/reject-push`);
    const req = https.request({
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || 443,
      path: parsedUrl.pathname,
      method: 'POST',
      timeout: 8000,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    });
    req.on('error', () => {});
    req.write(body);
    req.end();
  } catch {
    // Ignore reject-push network errors.
  }
}

function deliverGoogleAuthCode(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if ((parsed.protocol !== 'allgood:' && parsed.protocol !== 'relay:') || parsed.hostname !== 'google-callback') return false;
    const code = (parsed.searchParams.get('code') || '').trim();
    const mode = parsed.searchParams.get('mode') === 'merge' ? 'merge' : 'login';
    if (!code) return false;

    pendingGoogleAuth = { code, mode };
    showAndFocusMainWindow();
    if (
      mainWindow &&
      !mainWindow.isDestroyed() &&
      !mainWindow.webContents.isLoading() &&
      isExactRelayOrigin(mainWindow.webContents.getURL())
    ) {
      const script = `(function(){ if (typeof window.__relayCompleteNativeGoogleAuth === 'function') { window.__relayCompleteNativeGoogleAuth(${JSON.stringify(code)}, ${JSON.stringify(mode)}); return true; } return false; })()`;
      mainWindow.webContents
        .executeJavaScript(script)
        .then((delivered) => {
          if (delivered && pendingGoogleAuth?.code === code) {
            pendingGoogleAuth = null;
          }
        })
        .catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

function extractRelayUrlFromArgv(argv) {
  if (!Array.isArray(argv)) return '';
  return argv.find((arg) => typeof arg === 'string' && (arg.startsWith('allgood://') || arg.startsWith('relay://'))) || '';
}

function applyLoginItemSetting(openAtLogin) {
  appConfig.openAtLogin = Boolean(openAtLogin);
  writeConfig(appConfig);
  if (app.isPackaged) {
    try {
      app.setLoginItemSettings({ openAtLogin: appConfig.openAtLogin });
    } catch {
      // Ignore platform login item errors.
    }
  }
  updateTrayMenu();
}

function getBackgroundStatusLabel() {
  if (sseConnected) return 'Background Calls: Connected';
  if (!appConfig.streamToken) return 'Background Calls: Waiting for sign-in';
  return 'Background Calls: Reconnecting...';
}

function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '')
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function broadcastUpdateState() {
  updateTrayMenu();
  if (
    mainWindow &&
    !mainWindow.isDestroyed() &&
    !mainWindow.webContents.isLoading() &&
    isExactRelayOrigin(mainWindow.webContents.getURL())
  ) {
    const serialized = JSON.stringify(JSON.stringify(updateState));
    mainWindow.webContents
      .executeJavaScript(`window.__relayNativeUpdateState?.(${serialized})`)
      .catch(() => {});
  }
}

function checkManualRelease(manual) {
  if (manual) {
    updateState.status = 'checking';
    updateState.error = '';
    broadcastUpdateState();
  }
  const req = https.request(
    {
      protocol: 'https:',
      hostname: 'api.github.com',
      path: '/repos/themechanicx/allgood/releases/latest',
      method: 'GET',
      timeout: 10000,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `AllGoodDesktop/${app.getVersion()}`,
      },
    },
    (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (body.length < 64 * 1024) body += chunk;
      });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          if (manual) {
            updateState.status = 'error';
            updateState.error = `Update check failed (HTTP ${res.statusCode})`;
            broadcastUpdateState();
          }
          return;
        }
        try {
          const json = JSON.parse(body);
          const tag = String(json.tag_name || '').trim().replace(/^v/i, '');
          if (tag && compareSemver(tag, app.getVersion()) > 0) {
            updateState.status = isPortableBuild ? 'portable-available' : 'manual-available';
            updateState.latestVersion = tag;
            updateState.releaseNotes = String(json.name || '').slice(0, 200);
            updateState.error = '';
            broadcastUpdateState();
          } else if (manual) {
            updateState.status = 'up-to-date';
            updateState.latestVersion = tag || app.getVersion();
            updateState.error = '';
            broadcastUpdateState();
          }
        } catch {
          if (manual) {
            updateState.status = 'error';
            updateState.error = 'Invalid update response';
            broadcastUpdateState();
          }
        }
      });
    },
  );
  req.on('error', () => {
    if (manual) {
      updateState.status = 'error';
      updateState.error = 'Could not reach update server';
      broadcastUpdateState();
    }
  });
  req.on('timeout', () => req.destroy());
  req.end();
}

function triggerUpdateCheck(manual) {
  if (!app.isPackaged) {
    if (manual) {
      updateState.status = 'up-to-date';
      updateState.latestVersion = app.getVersion();
      updateState.error = '';
      broadcastUpdateState();
    }
    return;
  }
  if (usesManualReleaseCheck) {
    checkManualRelease(Boolean(manual));
    return;
  }
  if (!autoUpdater) return;
  try {
    autoUpdater.checkForUpdates().catch((err) => {
      if (manual) {
        updateState.status = 'error';
        updateState.error = String(err?.message || 'Update check failed').slice(0, 160);
        broadcastUpdateState();
      }
    });
  } catch (err) {
    if (manual) {
      updateState.status = 'error';
      updateState.error = String(err?.message || 'Update check failed').slice(0, 160);
      broadcastUpdateState();
    }
  }
}

function installPendingUpdate() {
  if (updateState.status === 'downloaded' && autoUpdater && !usesManualReleaseCheck) {
    isQuitting = true;
    stopSseStreamWithoutClearingToken();
    autoUpdater.quitAndInstall(false, true);
    return;
  }
  if (updateState.status === 'portable-available' || updateState.status === 'manual-available') {
    shell.openExternal(`${WEB_ORIGIN}/download`).catch(() => {});
  }
}

function initAutoUpdater() {
  if (updateInitialized || !app.isPackaged) return;
  updateInitialized = true;

  if (!usesManualReleaseCheck && autoUpdater) {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('checking-for-update', () => {
      updateState.status = 'checking';
      updateState.error = '';
      broadcastUpdateState();
    });

    autoUpdater.on('update-available', (info) => {
      updateState.status = 'available';
      updateState.latestVersion = String(info?.version || '').slice(0, 32);
      updateState.progress = 0;
      lastBroadcastPct = -1;
      updateState.error = '';
      broadcastUpdateState();
    });

    autoUpdater.on('update-not-available', (info) => {
      updateState.status = 'up-to-date';
      updateState.latestVersion = String(info?.version || app.getVersion()).slice(0, 32);
      updateState.progress = 0;
      updateState.error = '';
      broadcastUpdateState();
    });

    autoUpdater.on('download-progress', (progressObj) => {
      const pct = Math.max(0, Math.min(100, Math.round(Number(progressObj?.percent) || 0)));
      updateState.status = 'downloading';
      updateState.progress = pct;
      if (lastBroadcastPct < 0 || pct === 100 || pct - lastBroadcastPct >= 5) {
        lastBroadcastPct = pct;
        broadcastUpdateState();
      }
    });

    autoUpdater.on('update-downloaded', (info) => {
      updateState.status = 'downloaded';
      updateState.latestVersion = String(info?.version || updateState.latestVersion).slice(0, 32);
      updateState.progress = 100;
      updateState.error = '';
      broadcastUpdateState();
      showOsNotification({
        title: 'allgood? update ready',
        body: `allgood? v${updateState.latestVersion} has downloaded. Click to open and restart.`,
        urlPath: '/chat',
      });
    });

    autoUpdater.on('error', (err) => {
      updateState.status = 'error';
      updateState.error = String(err?.message || 'Update check failed').slice(0, 160);
      broadcastUpdateState();
    });
  }

  setTimeout(() => triggerUpdateCheck(false), 15000);
  if (updateCheckTimer) clearInterval(updateCheckTimer);
  updateCheckTimer = setInterval(() => triggerUpdateCheck(false), 4 * 60 * 60 * 1000);
}

function updateTrayMenu() {
  if (!tray) return;
  const updateMenuItem =
    updateState.status === 'downloaded'
      ? {
          label: `Restart to Update (v${updateState.latestVersion || 'new'})`,
          click: () => installPendingUpdate(),
        }
      : {
          label:
            updateState.status === 'checking'
              ? 'Checking for Updates...'
              : updateState.status === 'downloading'
                ? `Downloading Update (${updateState.progress}%)`
                : 'Check for Updates',
          enabled: updateState.status !== 'checking' && updateState.status !== 'downloading',
          click: () => {
            showAndFocusMainWindow();
            triggerUpdateCheck(true);
          },
        };
  const menu = Menu.buildFromTemplate([
    {
      label: 'Open allgood?',
      click: () => showAndFocusMainWindow(),
    },
    {
      label: getBackgroundStatusLabel(),
      enabled: false,
    },
    { type: 'separator' },
    {
      label: 'Start allgood? at Login',
      type: 'checkbox',
      checked: appConfig.openAtLogin,
      click: (item) => applyLoginItemSetting(item.checked),
    },
    {
      label: 'Test Incoming Call',
      click: () =>
        openIncomingCallPopup({
          callId: `test-${Date.now()}`,
          callerName: 'allgood? Test Call',
          kind: 'video',
          convId: '',
          userId: '',
          rejectToken: '',
        }),
    },
    updateMenuItem,
    { type: 'separator' },
    {
      label: 'Quit allgood?',
      click: () => {
        isQuitting = true;
        stopSseStreamWithoutClearingToken();
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function stopSseStreamWithoutClearingToken() {
  sseRunning = false;
  sseConnected = false;
  clearReconnectTimer();
  destroyActiveRequest();
  closeCallPopup();
}

function createTray() {
  let iconImg = nativeImage.createFromPath(assetPath('icon.png'));
  if (!iconImg.isEmpty()) {
    iconImg = iconImg.resize({ width: 16, height: 16 });
  }
  tray = new Tray(iconImg);
  tray.setToolTip('allgood?');
  tray.on('click', () => showAndFocusMainWindow());
  tray.on('double-click', () => showAndFocusMainWindow());
  updateTrayMenu();
}

function configurePermissions() {
  const defaultSession = session.defaultSession;
  const allowedPermissions = new Set([
    'media',
    'notifications',
    'display-capture',
    'mediaKeySystem',
    'clipboard-read',
    'clipboard-sanitized-write',
    'geolocation',
  ]);

  defaultSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const reqUrl = details?.requestingUrl || '';
    callback(isExactRelayOrigin(reqUrl) && allowedPermissions.has(permission));
  });

  defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      const reqOrigin = request?.frame?.url || request?.securityOrigin || '';
      if (!isExactRelayOrigin(reqOrigin)) {
        callback({});
        return;
      }
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
      if (!sources.length) {
        callback({});
        return;
      }
      try {
        callback({ video: sources[0], audio: 'loopback' });
      } catch {
        callback({ video: sources[0] });
      }
    } catch {
      callback({});
    }
  });
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 420,
    minHeight: 600,
    backgroundColor: '#0B1018',
    icon: assetPath('icon.png'),
    autoHideMenuBar: true,
    title: 'allgood?',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      devTools: !app.isPackaged,
    },
  });

  if (app.isPackaged) {
    mainWindow.webContents.on('devtools-opened', () => mainWindow?.webContents.closeDevTools());
  }

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isExactRelayOrigin(targetUrl)) {
      event.preventDefault();
      try {
        const parsed = new URL(targetUrl);
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          shell.openExternal(targetUrl).catch(() => {});
        }
      } catch {
        // Ignore invalid navigation URLs.
      }
    }
  });

  const currentUa = mainWindow.webContents.getUserAgent();
  if (!currentUa.includes('AllGoodDesktop/')) {
    mainWindow.webContents.setUserAgent(`${currentUa} AllGoodDesktop/${app.getVersion()}`);
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        shell.openExternal(url).catch(() => {});
      }
    } catch {
      // Ignore invalid popup URLs.
    }
    return { action: 'deny' };
  });

  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    mainWindow.hide();
    if (!shownTrayHint) {
      shownTrayHint = true;
      showOsNotification({
        title: 'allgood? is still running',
        body: 'Minimized to system tray so incoming calls and messages still arrive.',
        urlPath: '/chat',
      });
    }
  });

  mainWindow.on('focus', () => {
    mainWindow.flashFrame(false);
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (pendingGoogleAuth && isExactRelayOrigin(mainWindow.webContents.getURL())) {
      const { code, mode } = pendingGoogleAuth;
      const script = `(function(){ if (typeof window.__relayCompleteNativeGoogleAuth === 'function') { window.__relayCompleteNativeGoogleAuth(${JSON.stringify(code)}, ${JSON.stringify(mode)}); return true; } return false; })()`;
      mainWindow.webContents
        .executeJavaScript(script)
        .then((delivered) => {
          if (delivered && pendingGoogleAuth?.code === code) {
            pendingGoogleAuth = null;
          }
        })
        .catch(() => {});
    }
  });

  mainWindow.loadURL(START_URL);
}

function isFromMainRelayFrame(event) {
  return Boolean(
    mainWindow &&
      !mainWindow.isDestroyed() &&
      event.sender === mainWindow.webContents &&
      isExactRelayOrigin(event.senderFrame?.url || ''),
  );
}

function isFromCallPopup(event) {
  return Boolean(
    callWindow &&
      !callWindow.isDestroyed() &&
      event.sender === callWindow.webContents,
  );
}

function stopDesktopSpeech() {
  speechStopping = true;
  if (speechProc) {
    try {
      speechProc.kill();
    } catch {
      // Ignore process cleanup race.
    }
    speechProc = null;
  }
}

function emitSpeechToRenderer(fnName, ...args) {
  if (
    !mainWindow ||
    mainWindow.isDestroyed() ||
    mainWindow.webContents.isLoading() ||
    !isExactRelayOrigin(mainWindow.webContents.getURL())
  ) {
    return;
  }
  const serializedArgs = args.map((a) => JSON.stringify(a)).join(', ');
  mainWindow.webContents
    .executeJavaScript(`if (typeof window.${fnName} === 'function') { window.${fnName}(${serializedArgs}); }`)
    .catch(() => {});
}

function startDesktopSpeech(rawLang) {
  stopDesktopSpeech();
  if (process.platform !== 'win32') {
    emitSpeechToRenderer('__relayNativeSpeechError', 'unsupported_platform');
    return;
  }
  const cleaned = String(rawLang || 'en-US').trim();
  const safeLang = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/.test(cleaned) ? cleaned : 'en-US';
  speechStopping = false;

  const psScript = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Speech',
    '$req = $env:ALLGOOD_SPEECH_LANG',
    '$all = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()',
    'if (-not $all -or $all.Count -eq 0) { [Console]::Out.WriteLine(\'{"error":"no_recognizer"}\'); [Console]::Out.Flush(); exit 1 }',
    '$prefix = ($req -split "-")[0]',
    '$pick = $all | Where-Object { $_.Culture.Name -ieq $req } | Select-Object -First 1',
    'if (-not $pick) { $pick = $all | Where-Object { $_.Culture.TwoLetterISOLanguageName -ieq $prefix } | Select-Object -First 1 }',
    'if (-not $pick) { $pick = $all[0] }',
    '$engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($pick.Culture)',
    '$engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))',
    '$engine.EndSilenceTimeout = [TimeSpan]::FromMilliseconds(650)',
    '$engine.EndSilenceTimeoutAmbiguous = [TimeSpan]::FromMilliseconds(850)',
    'try { $engine.SetInputToDefaultAudioDevice() } catch { [Console]::Out.WriteLine(\'{"error":"audio"}\'); [Console]::Out.Flush(); exit 1 }',
    '$null = Register-ObjectEvent -InputObject $engine -EventName SpeechHypothesized -Action {',
    '  $t = $EventArgs.Result.Text',
    '  if ($t) { [Console]::Out.WriteLine((@{ text = $t; isFinal = $false } | ConvertTo-Json -Compress)); [Console]::Out.Flush() }',
    '}',
    '$null = Register-ObjectEvent -InputObject $engine -EventName SpeechRecognized -Action {',
    '  if ($EventArgs.Result.Confidence -ge 0.25 -and $EventArgs.Result.Text) {',
    '    [Console]::Out.WriteLine((@{ text = $EventArgs.Result.Text; isFinal = $true } | ConvertTo-Json -Compress)); [Console]::Out.Flush()',
    '  }',
    '}',
    '$engine.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)',
    '[Console]::Out.WriteLine((@{ ready = $pick.Culture.Name } | ConvertTo-Json -Compress))',
    '[Console]::Out.Flush()',
    'while ($true) { Start-Sleep -Milliseconds 300 }',
  ].join('\n');

  try {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ALLGOOD_SPEECH_LANG: safeLang },
      },
    );
    speechProc = child;
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (speechProc !== child) return;
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (typeof parsed.error === 'string' && parsed.error) {
            stopDesktopSpeech();
            emitSpeechToRenderer('__relayNativeSpeechError', parsed.error);
            return;
          }
          if (typeof parsed.text === 'string' && parsed.text.trim()) {
            emitSpeechToRenderer('__relayNativeSpeechResult', parsed.text.trim(), Boolean(parsed.isFinal));
          }
        } catch {
          // Ignore non-JSON lines.
        }
      }
    });
    child.on('error', () => {
      if (speechProc !== child) return;
      speechProc = null;
      if (!speechStopping) emitSpeechToRenderer('__relayNativeSpeechError', 'spawn_failed');
    });
    child.on('exit', (code) => {
      if (speechProc !== child) return;
      speechProc = null;
      if (!speechStopping && code && code !== 0) {
        emitSpeechToRenderer('__relayNativeSpeechError', 'speech_exited');
      }
    });
  } catch {
    speechProc = null;
    emitSpeechToRenderer('__relayNativeSpeechError', 'init_failed');
  }
}

function registerIpcHandlers() {
  ipcMain.on('relay:start-bg', (event, streamToken) => {
    if (!isFromMainRelayFrame(event)) return;
    startSseStream(streamToken);
  });

  ipcMain.on('relay:stop-bg', (event) => {
    if (!isFromMainRelayFrame(event)) return;
    stopSseStream();
  });

  ipcMain.on('relay:is-bg-connected', (event) => {
    event.returnValue = isFromMainRelayFrame(event) ? sseConnected : false;
  });

  ipcMain.on('relay:get-diagnostics', (event) => {
    if (!isFromMainRelayFrame(event)) {
      event.returnValue = '{}';
      return;
    }
    event.returnValue = JSON.stringify({
      isNative: true,
      connected: sseConnected,
      hasToken: Boolean(appConfig.streamToken),
      notificationsGranted: true,
      canFullScreen: true,
      canOverlay: true,
      ignoringBatteryOpt: true,
      lastError,
      lastConnectedAt,
    });
  });

  ipcMain.on('relay:open-notification-settings', (event) => {
    if (!isFromMainRelayFrame(event)) return;
    if (process.platform === 'win32') {
      shell.openExternal('ms-settings:notifications').catch(() => {});
    } else if (process.platform === 'darwin') {
      shell
        .openExternal('x-apple.systempreferences:com.apple.preference.notifications')
        .catch(() => {});
    } else {
      showAndFocusMainWindow();
    }
  });

  ipcMain.on('relay:test-call', (event, delayMs) => {
    if (!isFromMainRelayFrame(event)) return;
    const safeDelay = Math.max(0, Math.min(15000, Number(delayMs) || 0));
    setTimeout(() => {
      openIncomingCallPopup({
        callId: `test-${Date.now()}`,
        callerName: safeDelay > 0 ? 'allgood? Delayed Test' : 'allgood? Test Call',
        kind: 'video',
        convId: '',
        userId: '',
        rejectToken: '',
      });
    }, safeDelay);
  });

  ipcMain.on('relay:dismiss-call', (event, callId) => {
    if (!isFromMainRelayFrame(event)) return;
    const clean = String(callId || '').trim();
    markCallHandled(clean);
    if (!clean || currentPopupCallId === clean) {
      closeCallPopup();
    }
  });

  ipcMain.on('relay:show-incoming-call', (event, payload) => {
    if (!isFromMainRelayFrame(event) || !payload || typeof payload !== 'object') return;
    openIncomingCallPopup({
      callId: payload.callId || `call-${Date.now()}`,
      callerName: payload.callerName || 'allgood? Caller',
      kind: payload.kind === 'video' ? 'video' : 'audio',
      convId: payload.conversationId || '',
      userId: '',
      rejectToken: '',
    });
  });

  ipcMain.on('relay:start-google-signin', (event, mode) => {
    if (!isFromMainRelayFrame(event)) return;
    const safeMode = mode === 'merge' ? 'merge' : 'login';
    const url = `${WEB_ORIGIN}/auth/native-google?mode=${safeMode}`;
    shell.openExternal(url).catch(() => {});
  });

  ipcMain.on('relay:consume-google-auth', (event) => {
    if (!isFromMainRelayFrame(event) || !pendingGoogleAuth) {
      event.returnValue = '';
      return;
    }
    const raw = JSON.stringify(pendingGoogleAuth);
    pendingGoogleAuth = null;
    event.returnValue = raw;
  });

  ipcMain.on('relay:get-app-version', (event) => {
    event.returnValue = isFromMainRelayFrame(event) ? app.getVersion() : '';
  });

  ipcMain.on('relay:get-update-state', (event) => {
    event.returnValue = isFromMainRelayFrame(event) ? JSON.stringify(updateState) : '{}';
  });

  ipcMain.on('relay:check-updates', (event) => {
    if (!isFromMainRelayFrame(event)) return;
    triggerUpdateCheck(true);
  });

  ipcMain.on('relay:install-update', (event) => {
    if (!isFromMainRelayFrame(event)) return;
    installPendingUpdate();
  });

  ipcMain.on('relay:speech-available', (event) => {
    event.returnValue = isFromMainRelayFrame(event) && process.platform === 'win32';
  });

  ipcMain.on('relay:speech-start', (event, bcp47Lang) => {
    if (!isFromMainRelayFrame(event)) return;
    startDesktopSpeech(bcp47Lang);
  });

  ipcMain.on('relay:speech-stop', (event) => {
    if (!isFromMainRelayFrame(event)) return;
    stopDesktopSpeech();
  });

  ipcMain.on('call:answer', (event, payload) => {
    if (!isFromCallPopup(event)) return;
    const callId = String(payload?.callId || '').trim();
    const convId = String(payload?.convId || '').trim();
    markCallHandled(callId);
    closeCallPopup();
    showAndFocusMainWindow();
    if (!callId || callId.startsWith('test-')) return;
    if (mainWindow && !mainWindow.isDestroyed()) {
      const targetPath = convId ? `/chat/${encodeURIComponent(convId)}` : '/chat';
      const targetUrl = `${WEB_ORIGIN}${targetPath}?incomingCall=${encodeURIComponent(callId)}&autoAnswer=1`;
      mainWindow.loadURL(targetUrl);
    }
  });

  ipcMain.on('call:decline', (event, payload) => {
    if (!isFromCallPopup(event)) return;
    const callId = String(payload?.callId || '').trim();
    const userId = String(payload?.userId || '').trim();
    const rejectToken = String(payload?.rejectToken || '').trim();
    markCallHandled(callId);
    closeCallPopup();
    postRejectPush(callId, userId, rejectToken);
  });
}

function registerProtocolClient() {
  for (const scheme of ['allgood', 'relay']) {
    if (process.defaultApp && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient(scheme, process.execPath, [path.resolve(process.argv[1])]);
    } else {
      app.setAsDefaultProtocolClient(scheme);
    }
  }
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  if (process.platform === 'win32') {
    app.setAppUserModelId('com.relay.messenger');
  }
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

  app.on('second-instance', (_event, argv) => {
    const deepLink = extractRelayUrlFromArgv(argv);
    if (deepLink) {
      deliverGoogleAuthCode(deepLink);
    } else {
      showAndFocusMainWindow();
    }
  });

  app.on('open-url', (event, url) => {
    event.preventDefault();
    deliverGoogleAuthCode(url);
  });

  app.on('before-quit', () => {
    isQuitting = true;
    stopDesktopSpeech();
    stopSseStreamWithoutClearingToken();
  });

  app.on('activate', () => {
    showAndFocusMainWindow();
  });

  app.on('window-all-closed', (event) => {
    if (!isQuitting) {
      event.preventDefault();
    }
  });

  app.whenReady().then(() => {
    if (app.isPackaged) {
      Menu.setApplicationMenu(null);
    }
    registerProtocolClient();
    appConfig = readConfig();
    if (!appConfig.hasInitializedLoginItem && app.isPackaged) {
      applyLoginItemSetting(true);
    }
    configurePermissions();
    registerIpcHandlers();
    createTray();
    createMainWindow();
    initAutoUpdater();

    const initialDeepLink = extractRelayUrlFromArgv(process.argv);
    if (initialDeepLink) {
      deliverGoogleAuthCode(initialDeepLink);
    }

    if (appConfig.streamToken) {
      sseRunning = true;
      connectSseLoop();
    }
  });
}

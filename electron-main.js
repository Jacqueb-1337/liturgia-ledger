const { app, BrowserWindow, ipcMain, safeStorage, Menu, screen } = require('electron');
const path = require('path');
const fs   = require('fs');

// ── Secure token storage (Electron safeStorage → DPAPI on Windows) ──────────
const TOKEN_FILE = path.join(app.getPath('userData'), 'ledger-auth.json');

// ── Ledger settings (persistent config, like Liturgia’s settings.json) ────────
const LEDGER_SETTINGS_PATH = path.join(app.getPath('userData'), 'ledger-settings.json');
const LEDGER_SETTINGS_DEFAULTS = {
  darkMode: true,   // default dark on clean install
  server:   'https://jacqueb.me/liturgia',
};

function readLedgerSettings() {
  try { return { ...LEDGER_SETTINGS_DEFAULTS, ...JSON.parse(fs.readFileSync(LEDGER_SETTINGS_PATH, 'utf8')) }; }
  catch { return { ...LEDGER_SETTINGS_DEFAULTS }; }
}
function writeLedgerSettings(obj) {
  fs.mkdirSync(path.dirname(LEDGER_SETTINGS_PATH), { recursive: true });
  const tmp = LEDGER_SETTINGS_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, LEDGER_SETTINGS_PATH);
}

function readTokenFile() {
  try { return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')); } catch { return {}; }
}
function writeTokenFile(obj) {
  fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(obj), 'utf8');
}

function secureGet(key) {
  const data = readTokenFile();
  if (!data[key]) return null;
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(Buffer.from(data[key], 'base64'));
    }
    return Buffer.from(data[key], 'base64').toString('utf8');
  } catch { return null; }
}

function secureSet(key, value) {
  const data = readTokenFile();
  if (safeStorage.isEncryptionAvailable()) {
    data[key] = safeStorage.encryptString(value).toString('base64');
  } else {
    data[key] = Buffer.from(value, 'utf8').toString('base64');
  }
  writeTokenFile(data);
}

function secureDelete(key) {
  const data = readTokenFile();
  delete data[key];
  writeTokenFile(data);
}

// ── Read worship app token (liturgia-2) ──────────────────────────────────────
// app.getPath('appData') on each platform:
//   Windows → %APPDATA%  (C:\Users\<user>\AppData\Roaming)
//   macOS   → ~/Library/Application Support
//   Linux   → ~/.config
const WORSHIP_SETTINGS_PATH = path.join(
  app.getPath('appData'), 'Liturgia', 'settings.json'
);

// Candidate paths for Liturgia's bundled keytar, ordered by likelihood per platform.
// N-API v3 is ABI-stable so we can load it from the worship app into any Electron version.
function getWorshipKeytarCandidates() {
  const asar = path.join('resources', 'app.asar.unpacked', 'node_modules', 'keytar');
  switch (process.platform) {
    case 'win32':
      return [
        // Squirrel / electron-builder per-user install (most common)
        path.join(app.getPath('appData'), '..', 'Local', 'Programs', 'liturgia', asar),
        // Machine-wide install
        path.join('C:\\Program Files\\Liturgia', asar),
      ];
    case 'darwin':
      return [
        path.join('/Applications/Liturgia.app/Contents', asar),
        path.join(app.getPath('home'), 'Applications', 'Liturgia.app', 'Contents', asar),
      ];
    case 'linux':
      return [
        '/opt/Liturgia/' + asar,
        path.join(app.getPath('home'), '.local', 'share', 'Liturgia', asar),
        '/usr/lib/Liturgia/' + asar,
      ];
    default:
      return [];
  }
}

// Try to load keytar from Liturgia's installation (N-API v3, ABI-stable)
let _keytar = null;
for (const candidate of getWorshipKeytarCandidates()) {
  try { _keytar = require(candidate); break; } catch { /* try next */ }
}

async function getWorshipToken() {
  try {
    // 1. Try keytar (Windows Credential Manager) — primary storage for Liturgia auth
    if (_keytar) {
      const token = await _keytar.getPassword('Liturgia', 'auth-token');
      if (token) {
        // Read server + darkTheme from settings.json
        let server = 'https://jacqueb.me/liturgia';
        let darkTheme = false;
        try {
          const settings = JSON.parse(fs.readFileSync(WORSHIP_SETTINGS_PATH, 'utf8'));
          server    = settings.licenseServer || server;
          darkTheme = settings.darkTheme === true;
        } catch { }
        return { token, server, darkTheme };
      }
    }
    // 2. Fall back to settings.json (used when authStorage !== 'keytar')
    const raw = fs.readFileSync(WORSHIP_SETTINGS_PATH, 'utf8');
    const settings = JSON.parse(raw);
    const token     = (settings.auth && settings.auth.token) || null;
    const server    = settings.licenseServer || 'https://jacqueb.me/liturgia';
    const darkTheme = settings.darkTheme === true;
    if (!token) return null;
    return { token, server, darkTheme };
  } catch { return null; }
}

// ── IPC handlers ──────────────────────────────────────────────────────────────
ipcMain.handle('auth:get-token',       () => secureGet('token'));
ipcMain.handle('auth:set-token',       (_e, t) => { secureSet('token', t); });
ipcMain.handle('auth:delete-token',    () => { secureDelete('token'); });
ipcMain.handle('auth:get-worship-token', async () => getWorshipToken());

// ── Deep-link protocol ────────────────────────────────────────────────────────
// In dev mode (electron .), Electron's auto-registration omits the app path,
// so Windows runs: electron.exe liturgia-ledger://auth?token=...
// and Electron treats the URL as the app path → "Unable to find Electron app".
// Fix: pass execPath + [appPath] explicitly when process.defaultApp is set.
if (process.defaultApp) {
  // Development: electron.exe is the launcher, argv[1] is the app directory
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('liturgia-ledger', process.execPath, [
      path.resolve(process.argv[1]),
    ]);
  }
} else if (!app.isDefaultProtocolClient('liturgia-ledger')) {
  // Packaged: the exe is already the app, no extra args needed
  app.setAsDefaultProtocolClient('liturgia-ledger');
}

let mainWindow = null;

function handleDeepLink(url) {
  try {
    const u = new URL(url);
    if (u.hostname === 'auth') {
      const token = u.searchParams.get('token');
      if (token && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('deep-link:auth-token', { token });
      }
    }
  } catch { /* ignore malformed deep links */ }
}

// Windows: second-instance deep link
app.on('second-instance', (_e, argv) => {
  console.log('[main] Second instance attempt, bringing window to front');
  const url = argv.find(a => a.startsWith('liturgia-ledger://'));
  if (url) handleDeepLink(url);
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

// macOS: open-url event
app.on('open-url', (event, url) => {
  event.preventDefault();
  if (url.startsWith('liturgia-ledger://')) handleDeepLink(url);
});

// ── App menu (minimal — remove irrelevant default items) ─────────────────────
function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    // macOS requires the first entry to be the app menu
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    }] : []),
    {
      label: 'File',
      submenu: [
        isMac ? { role: 'close' } : { role: 'quit', label: 'Exit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { type: 'separator' },
        { role: 'toggleDevTools', label: 'Developer Tools' },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ── Splash ────────────────────────────────────────────────────────────────────
let splashWindow    = null;
let splashClosed    = false;
let splashShownTime = 0;

function sendToSplash(message, progress) {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.webContents.send('splash:update-status', { message, progress });
  }
}

function closeSplash() {
  if (splashClosed || !splashWindow || splashWindow.isDestroyed()) return;
  splashClosed = true;
  // Ensure splash was visible for at least 800 ms
  const elapsed  = splashShownTime ? Date.now() - splashShownTime : 0;
  const minDelay = Math.max(0, 800 - elapsed);
  setTimeout(() => {
    try { splashWindow.destroy(); } catch { }
    splashWindow = null;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  }, minDelay);
}

async function createSplash() {
  const { bounds } = screen.getPrimaryDisplay();
  const w = 340, h = 240;
  splashWindow = new BrowserWindow({
    width: w, height: h,
    x: Math.round(bounds.x + (bounds.width  - w) / 2),
    y: Math.round(bounds.y + (bounds.height - h) / 2),
    frame: false, resizable: false, movable: false,
    transparent: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  splashWindow.setMenuBarVisibility(false);
  await splashWindow.loadFile(path.join(__dirname, 'splash.html'));
  splashWindow.show();
  splashShownTime = Date.now();
  sendToSplash('Starting up…', 5);

  // Hard-timeout fallback: if the renderer never calls splashDone, close after 15 s
  setTimeout(() => { if (!splashClosed) { console.warn('[main] Splash timeout — force closing'); closeSplash(); } }, 15000);
}

// ── IPC: splash progress forwarding ──────────────────────────────────────────
ipcMain.on('splash:progress', (_e, { message, progress }) => sendToSplash(message, progress));
ipcMain.on('splash:done',     ()                          => closeSplash());

// ── Settings IPC ──────────────────────────────────────────────────────────────
ipcMain.handle('settings:get', ()          => readLedgerSettings());
ipcMain.handle('settings:set', (_e, patch) => {
  const current = readLedgerSettings();
  writeLedgerSettings({ ...current, ...patch });
});

// ── Window ────────────────────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'Liturgia Ledger',
    show: false, // shown after splash closes
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  // Apply dark mode before the window is ever shown.
  // The window is hidden (show:false) until splashDone(), so no flash is possible.
  mainWindow.webContents.on('dom-ready', () => {
    const s = readLedgerSettings();
    // On first run (no ledger-settings.json yet) seed darkMode from Liturgia’s preference
    if (!fs.existsSync(LEDGER_SETTINGS_PATH)) {
      try {
        const worship = JSON.parse(fs.readFileSync(WORSHIP_SETTINGS_PATH, 'utf8'));
        s.darkMode = worship.darkTheme !== false; // default true unless explicitly false
      } catch { /* Liturgia not installed — keep default true */ }
      writeLedgerSettings(s);
    }
    if (s.darkMode) {
      mainWindow.webContents.executeJavaScript(`
        document.documentElement.classList.add('dark-theme');
        document.body.classList.add('dark-theme');
        localStorage.setItem('dark_mode', '1');
      `).catch(() => {});
    }
  });

  mainWindow.on('closed', () => { mainWindow = null; });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Another instance is already running — quit silently and let it come to front
  console.log('[main] Another instance is already running, exiting');
  app.quit();
  process.exit(0);
} else {
  app.whenReady().then(async () => {
    buildMenu();
    await createSplash();
    createWindow();

    // Handle deep link passed on first launch (Windows)
    const launchUrl = process.argv.find(a => a.startsWith('liturgia-ledger://'));
    if (launchUrl) {
      mainWindow.webContents.once('did-finish-load', () => handleDeepLink(launchUrl));
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

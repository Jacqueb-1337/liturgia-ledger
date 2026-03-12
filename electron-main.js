const { app, BrowserWindow, ipcMain, safeStorage } = require('electron');
const path = require('path');
const fs   = require('fs');

// ── Secure token storage (Electron safeStorage → DPAPI on Windows) ──────────
const TOKEN_FILE = path.join(app.getPath('userData'), 'ledger-auth.json');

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
const WORSHIP_SETTINGS_PATH = path.join(
  app.getPath('appData'), 'Liturgia', 'settings.json'
);

function getWorshipToken() {
  try {
    const raw = fs.readFileSync(WORSHIP_SETTINGS_PATH, 'utf8');
    const settings = JSON.parse(raw);
    const token  = (settings.auth && settings.auth.token) || null;
    const server = settings.licenseServer || 'https://jacqueb.me/liturgia';
    if (!token) return null;
    return { token, server };
  } catch { return null; }
}

// ── IPC handlers ──────────────────────────────────────────────────────────────
ipcMain.handle('auth:get-token',       () => secureGet('token'));
ipcMain.handle('auth:set-token',       (_e, t) => { secureSet('token', t); });
ipcMain.handle('auth:delete-token',    () => { secureDelete('token'); });
ipcMain.handle('auth:get-worship-token', () => getWorshipToken());

// ── Deep-link protocol ────────────────────────────────────────────────────────
// Backend note: verify.php must handle source=ledger → liturgia-ledger://auth?token=<jwt>
if (!app.isDefaultProtocolClient('liturgia-ledger')) {
  app.setAsDefaultProtocolClient('liturgia-ledger');
}

let mainWindow = null;

function handleDeepLink(url) {
  try {
    const u = new URL(url);
    if (u.hostname === 'auth') {
      const token = u.searchParams.get('token');
      if (token && mainWindow) {
        mainWindow.webContents.send('deep-link:auth-token', { token });
      }
    }
  } catch { /* ignore malformed deep links */ }
}

// Windows: second-instance deep link
app.on('second-instance', (_e, argv) => {
  const url = argv.find(a => a.startsWith('liturgia-ledger://'));
  if (url) handleDeepLink(url);
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

// macOS: open-url event
app.on('open-url', (_e, url) => handleDeepLink(url));

// ── Window ────────────────────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'Liturgia Ledger',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.on('closed', () => { mainWindow = null; });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.whenReady().then(() => {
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

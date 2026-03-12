/**
 * Liturgia Ledger — Authentication
 *
 * Priority order on startup:
 *   1. Ledger's own stored token (safeStorage in electron-main)
 *   2. Worship client token (reads %APPDATA%\Liturgia\settings.json)
 *   3. Show magic-link login screen
 *
 * Magic link flow:
 *   POST {server}/auth/magic-link.php  body: email=...&source=ledger&label=Liturgia+Ledger
 *   Backend redirects to: liturgia-ledger://auth?token=<jwt>
 *   electron-main catches the deep link and sends 'deep-link:auth-token' IPC event
 *
 * Backend requirement (verify.php):
 *   Add: if ($source === 'ledger') { header('Location: liturgia-ledger://auth?token=' . $jwt); exit; }
 */

import { kvGet, kvSet } from './db.js';

const DEFAULT_SERVER = 'https://jacqueb.me/liturgia';

// ── IPC bridge helpers ────────────────────────────────────────────────────────
const bridge = () => window.ledgerBridge;

async function secureGetToken() {
  return bridge()?.getToken?.() ?? null;
}
async function secureSetToken(token) {
  return bridge()?.setToken?.(token);
}
async function secureDeleteToken() {
  return bridge()?.deleteToken?.();
}

// ── Public API ────────────────────────────────────────────────────────────────

export async function getServerUrl() {
  const stored = await kvGet('api_base');
  if (stored) return stored;
  // Try to inherit from worship app settings (read in main process)
  const worshipData = await bridge()?.getWorshipToken?.();
  if (worshipData?.server) {
    await kvSet('api_base', worshipData.server);
    return worshipData.server;
  }
  return DEFAULT_SERVER;
}

export async function getStoredToken() {
  // Secure storage first (encrypted via Electron safeStorage)
  const t = await secureGetToken();
  if (t) return t;
  // IndexedDB fallback (e.g. set manually before secure storage existed)
  return await kvGet('auth_token') || null;
}

export async function storeToken(token, server) {
  await secureSetToken(token);
  await kvSet('auth_token', token);        // IndexedDB mirror
  if (server) await kvSet('api_base', server);
}

export async function clearToken() {
  await secureDeleteToken();
  await kvSet('auth_token', null);
}

/**
 * Validate a token against the server.
 * Returns the license status object on success, or null on failure.
 * Returns { offline: true } when the network is unavailable (trust the token).
 */
export async function validateToken(token, server) {
  if (!navigator.onLine) return { offline: true, active: true };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let res;
    try {
      res = await fetch(
        `${server.replace(/\/$/, '')}/license-status.php?token=${encodeURIComponent(token)}`,
        { signal: controller.signal }
      );
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 401 || res.status === 403) return null;
    if (!res.ok) return { offline: true, active: true }; // 5xx → trust
    const data = await res.json();
    return data.active ? data : null;
  } catch {
    return { offline: true, active: true }; // network error or timeout → trust
  }
}

/**
 * Request a magic link email.
 * source=ledger tells the backend to redirect to liturgia-ledger://auth?token=<jwt>
 */
export async function requestMagicLink(email, server) {
  const res = await fetch(`${server.replace(/\/$/, '')}/auth/magic-link.php`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: [
      `email=${encodeURIComponent(email)}`,
      `source=ledger`,
      `client_type=ledger`,
      `label=${encodeURIComponent('Liturgia Ledger')}`,
    ].join('&'),
  });
  const text = await res.text();
  return { ok: res.ok, status: res.status, text };
}

/**
 * Validate a raw token string entered manually by the user.
 */
export async function validateManualToken(token, server) {
  token = token.trim();
  if (!token) return null;
  return validateToken(token, server);
}

/**
 * Main auth bootstrap — call this on app init.
 *
 * @param {object} options
 *   onNeedLogin(server, prefillEmail)  — show the login UI
 *   onProgress(message)               — optional status callback
 * @returns {object|null}  { token, server, status, fromWorship? } or null if login required
 */
export async function ensureAuth({ onNeedLogin, onProgress } = {}) {
  onProgress?.('Checking credentials…', 20);

  const server = await getServerUrl();

  // 1. Check ledger's own stored token
  const ownToken = await getStoredToken();
  if (ownToken) {
    const status = await validateToken(ownToken, server);
    if (status) return { token: ownToken, server, status };
    // Token rejected — clear and continue
    await clearToken();
  }

  // 2. Try to inherit from Liturgia worship client
  onProgress?.('Pulling Liturgia license…', 60);
  const worshipData = await bridge()?.getWorshipToken?.();
  if (worshipData?.token) {
    const worshipServer = worshipData.server || server;
    const status = await validateToken(worshipData.token, worshipServer);
    if (status) {
      await storeToken(worshipData.token, worshipServer);
      return { token: worshipData.token, server: worshipServer, status, fromWorship: true, darkTheme: worshipData.darkTheme ?? false };
    }
  }

  // 3. Need user to log in
  onNeedLogin?.(server, worshipData?.email ?? null);
  return null;
}

/**
 * Wire up the deep-link IPC event.
 * Call once on startup; resolves when a token arrives via deep link.
 */
export function waitForDeepLinkToken() {
  return new Promise((resolve) => {
    bridge()?.onDeepLinkToken?.((data) => {
      if (data?.token) resolve(data.token);
    });
  });
}

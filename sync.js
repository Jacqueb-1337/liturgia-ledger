/**
 * Liturgia Ledger — Sync Engine
 * Automatic online sync with conflict resolution (last-write-wins by updated_at).
 * Requires a backend REST API at LEDGER_API_BASE.
 */

import * as DB from './db.js';
import { showToast } from './ui.js';

// Configurable via auth/settings. Set before calling sync.
let _apiBase = '';
let _token   = '';

export function configureSync(apiBase, token) {
  _apiBase = apiBase;
  _token   = token;
}

let _syncing = false;
let _onlineHandler = null;
let _syncCallbacks = [];

export function onSyncStatusChange(fn) { _syncCallbacks.push(fn); }
function emit(status, pendingCount) { _syncCallbacks.forEach(fn => fn(status, pendingCount)); }

async function apiRequest(method, path, body) {
  const res = await fetch(`${_apiBase}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${_token}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${text}`);
  }
  return res.status === 204 ? null : res.json();
}

export async function syncNow() {
  if (_syncing || !_apiBase || !_token) return;
  _syncing = true;

  const pending = await DB.getPendingSyncItems();
  if (!pending.length) {
    emit('synced', 0);
    _syncing = false;
    return;
  }

  emit('syncing', pending.length);

  let failed = 0;
  for (const item of pending) {
    try {
      if (item.action === 'put') {
        await apiRequest('PUT', `/api/${item.store}/${item.record.id}`, item.record);
      } else if (item.action === 'delete') {
        await apiRequest('DELETE', `/api/${item.store}/${item.id}`);
      }
      await DB.markSyncItemDone(item.id);
    } catch (err) {
      await DB.markSyncItemFailed(item.id, err.message);
      failed++;
    }
  }

  await DB.kvSet('last_sync', new Date().toISOString());
  const remaining = await DB.getPendingSyncCount();
  emit(remaining > 0 ? 'pending' : 'synced', remaining);
  if (failed > 0) showToast(`${failed} item(s) failed to sync`, 'error');
  _syncing = false;
}

export function startAutoSync(intervalMs = 30000) {
  // Sync on reconnect
  _onlineHandler = () => {
    if (navigator.onLine) syncNow();
  };
  window.addEventListener('online', _onlineHandler);

  // Periodic sync
  const interval = setInterval(() => {
    if (navigator.onLine) syncNow();
  }, intervalMs);

  // Initial sync
  if (navigator.onLine) syncNow();

  return () => {
    window.removeEventListener('online', _onlineHandler);
    clearInterval(interval);
  };
}

export function isOnline() { return navigator.onLine; }

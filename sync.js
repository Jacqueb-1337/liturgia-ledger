/**
 * Liturgia Ledger — Sync Engine
 * Automatic online sync with conflict resolution (last-write-wins by updated_at).
 * Requires a backend REST API at LEDGER_API_BASE.
 *
 * Sync modes:
 *   push  — flush the local sync_queue to the server (PUT for new/full, PATCH for field-level)
 *   pull  — GET /api/{store}?eventId=X&since=<last_pull> and merge into IDB
 *   poll  — start/stop a 15-second polling loop for a specific server event
 *   upload — bulk-PUT all records of a local event to promote it to server scope
 *   fetchServerEvents — GET /api/events?scope=server to populate local event list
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

// Set to true when server returns 401/403 — stops all further sync attempts
let _authFailed = false;

export function resetAuthFailure() { _authFailed = false; }

async function apiRequest(method, path, body) {
  const res = await fetch(`${_apiBase}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${_token}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401 || res.status === 403) {
    _authFailed = true;
    _token = '';
    throw new Error(`AUTH_FAILED:${res.status}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}: ${text}`);
  }
  return res.status === 204 ? null : res.json();
}

// ── Push: flush sync_queue outward ────────────────────────────────────────────
export async function syncNow() {
  if (_syncing || !_apiBase || !_token || _authFailed) return;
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
      } else if (item.action === 'patch') {
        await apiRequest('PATCH', `/api/${item.store}/${item.id}`, item.patch);
      } else if (item.action === 'delete') {
        await apiRequest('DELETE', `/api/${item.store}/${item.id}`);
      }
      await DB.markSyncItemDone(item.id);
    } catch (err) {
      if (err.message.startsWith('AUTH_FAILED')) {
        _syncing = false;
        emit('pending', pending.length);
        return;
      }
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

// ── Pull: fetch server changes since last pull and merge into IDB ─────────────
const EVENT_STORES = ['attendees', 'rooms', 'room_occupants', 'purchases', 'prefab_items'];

export async function pullChanges(eventId, onMerged) {
  if (!_apiBase || !_token || _authFailed) return false;
  const sinceKey = `last_pull_${eventId}`;
  const since    = await DB.kvGet(sinceKey) || '1970-01-01T00:00:00.000Z';
  const now      = new Date().toISOString();
  let changed    = false;

  for (const storeName of EVENT_STORES) {
    try {
      const records = await apiRequest('GET',
        `/api/${storeName}?eventId=${encodeURIComponent(eventId)}&since=${encodeURIComponent(since)}`);
      if (records && records.length) {
        await DB.mergeRemoteRecords(storeName, records);
        changed = true;
      }
    } catch (err) {
      if (err.message.startsWith('AUTH_FAILED')) return false;
      // Non-fatal: log and continue
      console.warn(`[sync] pull ${storeName}:`, err.message);
    }
  }

  await DB.kvSet(sinceKey, now);
  if (changed && onMerged) onMerged();
  return changed;
}

// ── Poll: 15-second pull loop for an active server event ─────────────────────
let _pollInterval  = null;
let _pollEventId   = null;

export function startEventPolling(eventId, onMerged) {
  stopEventPolling();
  _pollEventId = eventId;
  // Immediate pull on entry
  pullChanges(eventId, onMerged);
  _pollInterval = setInterval(() => {
    if (navigator.onLine) pullChanges(eventId, onMerged);
  }, 15000);
}

export function stopEventPolling() {
  if (_pollInterval) {
    clearInterval(_pollInterval);
    _pollInterval = null;
    _pollEventId  = null;
  }
}

// ── Upload: promote a local event to server scope ─────────────────────────────
// Sends every record for the event then changes scope to 'server' on success.
export async function uploadLocalEvent(event, { attendees, rooms, occupants, purchases, prefabItems }) {
  if (!_apiBase || !_token) throw new Error('Not connected to server');
  if (_authFailed)           throw new Error('Authentication failed — re-connect in Settings');

  // Upload the event record itself
  await apiRequest('PUT', `/api/events/${event.id}`, { ...event, scope: 'server' });

  const allRecords = [
    ...attendees.map(r  => ({ store: 'attendees',      record: r })),
    ...rooms.map(r      => ({ store: 'rooms',           record: r })),
    ...occupants.map(r  => ({ store: 'room_occupants',  record: r })),
    ...purchases.map(r  => ({ store: 'purchases',       record: r })),
    ...prefabItems.map(r => ({ store: 'prefab_items',   record: r })),
  ];

  for (const { store, record } of allRecords) {
    await apiRequest('PUT', `/api/${store}/${record.id}`, record);
  }

  return allRecords.length;
}

// ── Fetch server events list (for Refresh button) ────────────────────────────
export async function fetchServerEvents() {
  if (!_apiBase || !_token || _authFailed) return [];
  return apiRequest('GET', '/api/events?scope=server');
}
// ── Pull global stores: churches + members (not event-scoped) ────────────
export async function pullGlobalStores() {
  if (!_apiBase || !_token || _authFailed) return false;
  const since    = await DB.kvGet('last_pull_global') || '1970-01-01T00:00:00.000Z';
  const now      = new Date().toISOString();
  let changed    = false;
  for (const storeName of ['churches', 'members']) {
    try {
      const records = await apiRequest('GET',
        `/api/${storeName}?since=${encodeURIComponent(since)}`);
      if (records && records.length) {
        await DB.mergeRemoteRecords(storeName, records);
        changed = true;
      }
    } catch (err) {
      if (err.message.startsWith('AUTH_FAILED')) return false;
      console.warn(`[sync] pull ${storeName}:`, err.message);
    }
  }
  await DB.kvSet('last_pull_global', now);
  return changed;
}
// ── Auto-sync lifecycle ───────────────────────────────────────────────────────
export function startAutoSync(intervalMs = 30000) {
  _onlineHandler = () => {
    if (navigator.onLine) syncNow();
  };
  window.addEventListener('online', _onlineHandler);

  const interval = setInterval(() => {
    if (navigator.onLine) syncNow();
  }, intervalMs);

  if (navigator.onLine) syncNow();

  return () => {
    window.removeEventListener('online', _onlineHandler);
    clearInterval(interval);
    stopEventPolling();
  };
}

export function isOnline() { return navigator.onLine; }


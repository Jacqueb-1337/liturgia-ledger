/**
 * Liturgia Ledger — Local Database (IndexedDB)
 * Full offline-first storage with sync queue.
 */

const DB_NAME = 'liturgia-ledger';
const DB_VERSION = 6; // bumped: added memberNumber index on members

const STORES = {
  events:        { keyPath: 'id' },
  churches:      { keyPath: 'id' },
  attendees:     { keyPath: 'id', indices: [{ name: 'eventId', unique: false }, { name: 'churchId', unique: false }] },
  rooms:         { keyPath: 'id', indices: [{ name: 'eventId', unique: false }] },
  room_occupants:{ keyPath: 'id', indices: [{ name: 'roomId', unique: false }, { name: 'attendeeId', unique: false }] },
  purchases:     { keyPath: 'id', indices: [{ name: 'eventId', unique: false }, { name: 'attendeeId', unique: false }] },
  prefab_items:  { keyPath: 'id', indices: [{ name: 'eventId', unique: false }, { name: 'roomId', unique: false }] },
  members:       { keyPath: 'id', indices: [{ name: 'churchId', unique: false }, { name: 'memberNumber', unique: false }] },
  sync_queue:    { keyPath: 'id', indices: [{ name: 'created_at', unique: false }] },
  kv:            { keyPath: 'key' },
};

let _db = null;

export async function openDB() {
  if (_db) return _db;
  const MAX_TRIES = 5;
  const DELAY_MS  = 600;
  let lastErr;
  for (let i = 0; i < MAX_TRIES; i++) {
    try {
      _db = await _openOnce();
      return _db;
    } catch (e) {
      lastErr = e;
      // "UnknownError: Internal error" happens when Chromium's quota DB is
      // still locked by a previous instance.  Wait and retry.
      if (i < MAX_TRIES - 1) await new Promise(r => setTimeout(r, DELAY_MS * (i + 1)));
    }
  }
  throw lastErr;
}

function _openOnce() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db  = e.target.result;
      const txn = e.target.transaction;
      for (const [name, cfg] of Object.entries(STORES)) {
        let store;
        if (!db.objectStoreNames.contains(name)) {
          store = db.createObjectStore(name, { keyPath: cfg.keyPath });
        } else {
          // Get existing store from the upgrade transaction
          store = txn.objectStore(name);
        }
        // Remove obsolete indices (e.g. old snake_case names from v1)
        const wanted = new Set((cfg.indices || []).map(i => i.name));
        Array.from(store.indexNames).forEach(existing => {
          if (!wanted.has(existing)) store.deleteIndex(existing);
        });
        // Add any missing indices
        (cfg.indices || []).forEach(idx => {
          if (!store.indexNames.contains(idx.name)) {
            store.createIndex(idx.name, idx.name, { unique: idx.unique });
          }
        });
      }
    };
    req.onsuccess = (e) => { resolve(e.target.result); };
    req.onerror   = () => reject(req.error);
  });
}

function tx(storeName, mode = 'readonly') {
  return _db.transaction(storeName, mode).objectStore(storeName);
}

function promisify(req) {
  return new Promise((res, rej) => {
    req.onsuccess = () => res(req.result);
    req.onerror   = () => rej(req.error);
  });
}

// ── Generic CRUD ────────────────────────────────────────────────────────────

export async function getAll(store) {
  await openDB();
  return promisify(tx(store).getAll());
}

export async function getById(store, id) {
  await openDB();
  return promisify(tx(store).get(id));
}

export async function getAllByIndex(store, indexName, value) {
  await openDB();
  const s = tx(store);
  return promisify(s.index(indexName).getAll(value));
}

export async function put(store, record) {
  await openDB();
  record.updated_at = record.updated_at || new Date().toISOString();
  return promisify(tx(store, 'readwrite').put(record));
}

export async function remove(store, id) {
  await openDB();
  return promisify(tx(store, 'readwrite').delete(id));
}

// ── Key-Value store (for settings, last-sync, etc.) ─────────────────────────

export async function kvGet(key) {
  await openDB();
  const r = await promisify(tx('kv').get(key));
  return r ? r.value : undefined;
}

export async function kvSet(key, value) {
  await openDB();
  return promisify(tx('kv', 'readwrite').put({ key, value }));
}

// ── ID generator ─────────────────────────────────────────────────────────────

export function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// ── Sync queue ───────────────────────────────────────────────────────────────

export async function enqueueSync(operation) {
  // operation: { store, action: 'put'|'delete', record?, id? }
  await put('sync_queue', {
    id: newId(),
    created_at: new Date().toISOString(),
    status: 'pending',
    ...operation,
  });
}

export async function getPendingSyncItems() {
  await openDB();
  const all = await getAll('sync_queue');
  return all.filter(i => i.status === 'pending').sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export async function markSyncItemDone(id) {
  await openDB();
  const item = await getById('sync_queue', id);
  if (item) {
    item.status = 'done';
    await put('sync_queue', item);
  }
}

export async function markSyncItemFailed(id, error) {
  await openDB();
  const item = await getById('sync_queue', id);
  if (item) {
    item.status = 'failed';
    item.error = String(error);
    await put('sync_queue', item);
  }
}

export async function getPendingSyncCount() {
  const items = await getPendingSyncItems();
  return items.length;
}

// ── Higher level helpers ──────────────────────────────────────────────────────

async function mutate(store, record) {
  record.updated_at = new Date().toISOString();
  record.sync_status = 'pending';
  await put(store, record);
  await enqueueSync({ store, action: 'put', record });
  return record;
}

// Enqueue a field-level patch (only the listed fields + updated_at are sent to server).
// Uses the same sync_queue table; action='patch'.
export async function enqueuePatch(store, id, fields) {
  const patch = { ...fields, id, updated_at: new Date().toISOString() };
  // Also update IDB with the same values so local state is consistent
  const current = await getById(store, id);
  if (current) {
    await put(store, { ...current, ...patch, sync_status: 'pending' });
  }
  await enqueueSync({ store, action: 'patch', id, patch });
}

async function deleteRecord(store, id) {
  await remove(store, id);
  await enqueueSync({ store, action: 'delete', id });
}

// ── Events ───────────────────────────────────────────────────────────────────

export async function listEvents() {
  const events = await getAll('events');
  return events.sort((a, b) => (b.start_date || '').localeCompare(a.start_date || ''));
}

export async function saveEvent(event) {
  if (!event.id) event.id = newId();
  if (!event.created_at) event.created_at = new Date().toISOString();
  if (!event.scope) event.scope = 'local'; // default: not synced to server
  return mutate('events', event);
}

export async function deleteEvent(id) { return deleteRecord('events', id); }

// ── Churches ──────────────────────────────────────────────────────────────────

export async function listChurches() {
  const churches = await getAll('churches');
  return churches.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
}

export async function saveChurch(church) {
  if (!church.id) church.id = newId();
  if (!church.created_at) church.created_at = new Date().toISOString();
  return mutate('churches', church);
}

export async function deleteChurch(id) { return deleteRecord('churches', id); }

// ── Members (church roster, persistent across events) ────────────────────────

export async function listMembers(churchId) {
  const all = await getAllByIndex('members', 'churchId', churchId);
  return all.sort((a, b) => `${a.lastName}${a.firstName}`.localeCompare(`${b.lastName}${b.firstName}`));
}

export async function listAllMembers() {
  const all = await getAll('members');
  return all.sort((a, b) => `${a.lastName}${a.firstName}`.localeCompare(`${b.lastName}${b.firstName}`));
}

export async function getNextMemberNumber() {
  const current = (await kvGet('next_member_number')) ?? 1000;
  const claimed = Number(current) + 1;
  await kvSet('next_member_number', claimed);
  return claimed;
}

export async function getMemberByNumber(num) {
  await openDB();
  const all = await getAll('members');
  return all.find(m => String(m.memberNumber) === String(num)) || null;
}

export async function saveMember(member) {
  if (!member.id) member.id = newId();
  if (!member.created_at) member.created_at = new Date().toISOString();
  if (!member.memberNumber) member.memberNumber = await getNextMemberNumber();
  return mutate('members', member);
}

export async function deleteMember(id) { return deleteRecord('members', id); }

// ── Attendees ─────────────────────────────────────────────────────────────────

export async function listAttendees(eventId) {
  return getAllByIndex('attendees', 'eventId', eventId);
}

export async function saveAttendee(attendee) {
  if (!attendee.id) attendee.id = newId();
  if (!attendee.created_at) attendee.created_at = new Date().toISOString();
  return mutate('attendees', attendee);
}

export async function deleteAttendee(id) { return deleteRecord('attendees', id); }

/**
 * Cascade-delete an attendee plus all their purchases and room assignments.
 * Every deletion is queued for sync individually.
 */
export async function cascadeDeleteAttendee(attendeeId) {
  // Delete all purchases belonging to this attendee
  const purchases = await getPurchasesByAttendee(attendeeId);
  for (const p of purchases) await deleteRecord('purchases', p.id);

  // Delete all room occupant entries for this attendee
  const occupants = await getOccupantsByAttendee(attendeeId);
  for (const o of occupants) await deleteRecord('room_occupants', o.id);

  // Delete the attendee record itself
  await deleteRecord('attendees', attendeeId);
}

// ── Rooms ─────────────────────────────────────────────────────────────────────

export async function listRooms(eventId) {
  return getAllByIndex('rooms', 'eventId', eventId);
}

export async function saveRoom(room) {
  if (!room.id) room.id = newId();
  if (!room.created_at) room.created_at = new Date().toISOString();
  return mutate('rooms', room);
}

export async function deleteRoom(id) { return deleteRecord('rooms', id); }

// ── Room occupants ────────────────────────────────────────────────────────────

export async function getOccupantsByRoom(roomId) {
  return getAllByIndex('room_occupants', 'roomId', roomId);
}

export async function getOccupantsByAttendee(attendeeId) {
  return getAllByIndex('room_occupants', 'attendeeId', attendeeId);
}

export async function saveOccupant(occ) {
  if (!occ.id) occ.id = newId();
  if (!occ.created_at) occ.created_at = new Date().toISOString();
  return mutate('room_occupants', occ);
}

export async function removeOccupant(id) { return deleteRecord('room_occupants', id); }

// ── Purchases ─────────────────────────────────────────────────────────────────

export async function listPurchases(eventId) {
  return getAllByIndex('purchases', 'eventId', eventId);
}

export async function getPurchasesByAttendee(attendeeId) {
  return getAllByIndex('purchases', 'attendeeId', attendeeId);
}

export async function savePurchase(purchase) {
  if (!purchase.id) purchase.id = newId();
  if (!purchase.created_at) purchase.created_at = new Date().toISOString();
  if (!purchase.timestamp) purchase.timestamp = new Date().toISOString();
  return mutate('purchases', purchase);
}

export async function deletePurchase(id) { return deleteRecord('purchases', id); }

// ── Prefab items ──────────────────────────────────────────────────────────────

export async function listPrefabItems(eventId) {
  return getAllByIndex('prefab_items', 'eventId', eventId);
}

export async function getPrefabItemByRoom(roomId) {
  const results = await getAllByIndex('prefab_items', 'roomId', roomId);
  return results[0] ?? null;
}

export async function savePrefabItem(item) {
  if (!item.id) item.id = newId();
  if (!item.created_at) item.created_at = new Date().toISOString();
  return mutate('prefab_items', item);
}

export async function deletePrefabItem(id) { return deleteRecord('prefab_items', id); }

// ── Remote merge (incoming from server poll) ─────────────────────────────────
// Writes the record directly to IDB without adding to the sync queue.
// Only applies the remote record if it is strictly newer than what is stored locally.
export async function mergeRemoteRecord(storeName, record) {
  await openDB();
  const local = await getById(storeName, record.id);
  if (!local || (record.updated_at && (!local.updated_at || record.updated_at > local.updated_at))) {
    await put(storeName, { ...record, sync_status: 'synced' });
  }
}

// Convenience: merge an array of remote records into one store.
export async function mergeRemoteRecords(storeName, records) {
  for (const r of records) await mergeRemoteRecord(storeName, r);
}

// ── Event totals (computed, not stored) ──────────────────────────────────────

export async function computeEventTotals(eventId) {
  const [attendees, purchases] = await Promise.all([
    listAttendees(eventId),
    listPurchases(eventId),
  ]);

  const total        = attendees.length;
  const checkedIn    = attendees.filter(a => a.checkedIn).length;
  const ticketPaid   = attendees.filter(a => a.ticketPaid).length;
  const roomReq      = attendees.filter(a => a.roomRequested).length;
  const roomPaid     = attendees.filter(a => a.roomPaid).length;
  const purchaseTotal = purchases.reduce((sum, p) => sum + (Number(p.amount) * Number(p.quantity || 1)), 0);
  const purchaseCount = purchases.length;

  return { total, checkedIn, ticketPaid, roomReq, roomPaid, purchaseTotal, purchaseCount };
}

/**
 * Liturgia Ledger — Local Database (IndexedDB)
 * Full offline-first storage with sync queue.
 */

const DB_NAME = 'liturgia-ledger';
const DB_VERSION = 1;

const STORES = {
  events:       { keyPath: 'id' },
  churches:     { keyPath: 'id' },
  attendees:    { keyPath: 'id', indices: [{ name: 'event_id', unique: false }, { name: 'church_id', unique: false }] },
  rooms:        { keyPath: 'id', indices: [{ name: 'event_id', unique: false }] },
  room_occupants:{ keyPath: 'id', indices: [{ name: 'room_id', unique: false }, { name: 'attendee_id', unique: false }] },
  purchases:    { keyPath: 'id', indices: [{ name: 'event_id', unique: false }, { name: 'attendee_id', unique: false }] },
  prefab_items: { keyPath: 'id', indices: [{ name: 'event_id', unique: false }] },
  sync_queue:   { keyPath: 'id', indices: [{ name: 'created_at', unique: false }] },
  kv:           { keyPath: 'key' },
};

let _db = null;

export async function openDB() {
  if (_db) return _db;
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      for (const [name, cfg] of Object.entries(STORES)) {
        if (!db.objectStoreNames.contains(name)) {
          const store = db.createObjectStore(name, { keyPath: cfg.keyPath });
          (cfg.indices || []).forEach(idx => {
            store.createIndex(idx.name, idx.name, { unique: idx.unique });
          });
        }
      }
    };
    req.onsuccess = (e) => { _db = e.target.result; resolve(_db); };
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

// ── Attendees ─────────────────────────────────────────────────────────────────

export async function listAttendees(eventId) {
  return getAllByIndex('attendees', 'event_id', eventId);
}

export async function saveAttendee(attendee) {
  if (!attendee.id) attendee.id = newId();
  if (!attendee.created_at) attendee.created_at = new Date().toISOString();
  return mutate('attendees', attendee);
}

export async function deleteAttendee(id) { return deleteRecord('attendees', id); }

// ── Rooms ─────────────────────────────────────────────────────────────────────

export async function listRooms(eventId) {
  return getAllByIndex('rooms', 'event_id', eventId);
}

export async function saveRoom(room) {
  if (!room.id) room.id = newId();
  if (!room.created_at) room.created_at = new Date().toISOString();
  return mutate('rooms', room);
}

export async function deleteRoom(id) { return deleteRecord('rooms', id); }

// ── Room occupants ────────────────────────────────────────────────────────────

export async function getOccupantsByRoom(roomId) {
  return getAllByIndex('room_occupants', 'room_id', roomId);
}

export async function getOccupantsByAttendee(attendeeId) {
  return getAllByIndex('room_occupants', 'attendee_id', attendeeId);
}

export async function saveOccupant(occ) {
  if (!occ.id) occ.id = newId();
  if (!occ.created_at) occ.created_at = new Date().toISOString();
  return mutate('room_occupants', occ);
}

export async function removeOccupant(id) { return deleteRecord('room_occupants', id); }

// ── Purchases ─────────────────────────────────────────────────────────────────

export async function listPurchases(eventId) {
  return getAllByIndex('purchases', 'event_id', eventId);
}

export async function getPurchasesByAttendee(attendeeId) {
  return getAllByIndex('purchases', 'attendee_id', attendeeId);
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
  return getAllByIndex('prefab_items', 'event_id', eventId);
}

export async function savePrefabItem(item) {
  if (!item.id) item.id = newId();
  if (!item.created_at) item.created_at = new Date().toISOString();
  return mutate('prefab_items', item);
}

export async function deletePrefabItem(id) { return deleteRecord('prefab_items', id); }

// ── Event totals (computed, not stored) ──────────────────────────────────────

export async function computeEventTotals(eventId) {
  const [attendees, purchases] = await Promise.all([
    listAttendees(eventId),
    listPurchases(eventId),
  ]);

  const total     = attendees.length;
  const checkedIn = attendees.filter(a => a.checked_in).length;
  const ticketPaid = attendees.filter(a => a.ticket_paid).length;
  const roomReq   = attendees.filter(a => a.room_requested).length;
  const roomPaid  = attendees.filter(a => a.room_paid).length;
  const purchaseTotal = purchases.reduce((sum, p) => sum + (Number(p.price) * Number(p.quantity || 1)), 0);
  const purchaseCount = purchases.length;

  return { total, checkedIn, ticketPaid, roomReq, roomPaid, purchaseTotal, purchaseCount };
}

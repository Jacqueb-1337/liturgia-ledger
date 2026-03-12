/**
 * Liturgia Ledger — Application Controller
 */

import * as DB from './db.js';
import * as Sync from './sync.js';
import * as Export from './export.js';
import {
  showToast, showModal, confirmDialog, makeToggle,
  badge, checkedInBadge, paidBadge, roomBadge,
  showScreen, setNavActive,
  fmtCurrency, fmtDate, fmtDateRange,
  updateSyncPill, filterList
} from './ui.js';
import {
  ensureAuth, requestMagicLink, validateManualToken,
  storeToken, clearToken, getServerUrl, waitForDeepLinkToken,
} from './auth.js';

// ── State ─────────────────────────────────────────────────────────────────────
const state = {
  currentEvent: null,        // full event object when on dashboard
  events: [],
  churches: [],
  attendees: [],
  rooms: [],
  occupants: [],
  purchases: [],
  prefabItems: [],
  attendeeToggles: {},       // { id: { ticket, room, roomPaid, checkedIn } }
};

// Active attendee for room/purchase flows
let _activeAttendeeId = null;

// ── Screen routing ─────────────────────────────────────────────────────────────
const SCREEN_IDS = ['events', 'event-dashboard', 'churches', 'settings'];

function navigate(screenId, ctx) {
  for (const id of SCREEN_IDS) {
    document.getElementById('screen-' + id)?.classList.toggle('active', id === screenId);
  }
  setNavActive(screenId === 'event-dashboard' ? 'events' : screenId);
  updateBreadcrumb(screenId, ctx);
  // Stop any active event polling when we leave the dashboard
  if (screenId !== 'event-dashboard') Sync.stopEventPolling();
  if (screenId === 'events')           renderEventList();
  if (screenId === 'event-dashboard')  renderDashboard(ctx);
  if (screenId === 'churches')         renderChurches();
  if (screenId === 'settings')         renderSettings();
}

function updateBreadcrumb(screenId, ctx) {
  const el = document.getElementById('breadcrumb');
  if (!el) return;
  if (screenId === 'event-dashboard' && ctx) {
    el.innerHTML = `<span class="crumb-link" data-nav="events">Events</span><span class="crumb-sep">/</span><span>${ctx.name || 'Event'}</span>`;
  } else {
    const labels = { events: 'Events', churches: 'Churches', settings: 'Settings' };
    el.innerHTML = `<span>${labels[screenId] || screenId}</span>`;
  }
}

// ── Dashboard helpers ─────────────────────────────────────────────────────────
function currentEventId() { return state.currentEvent?.id; }

async function loadEventData(eventId) {
  const [attendees, rooms, purchases, prefabItems] = await Promise.all([
    DB.listAttendees(eventId),
    DB.listRooms(eventId),
    DB.listPurchases(eventId),
    DB.listPrefabItems(eventId),
  ]);
  // Collect all occupants for the rooms in this event
  const occupantGroups = await Promise.all(rooms.map(r => DB.getOccupantsByRoom(r.id)));
  state.attendees = attendees;
  state.rooms = rooms;
  state.purchases = purchases;
  state.prefabItems = prefabItems;
  state.occupants = occupantGroups.flat();
}

// ── Stat cards ────────────────────────────────────────────────────────────────
async function refreshStats() {
  const totals = await DB.computeEventTotals(currentEventId());
  document.getElementById('stat-total').querySelector('.stat-value').textContent     = totals.total;
  document.getElementById('stat-checkedin').querySelector('.stat-value').textContent = `${totals.checkedIn}/${totals.total}`;
  document.getElementById('stat-ticket-paid').querySelector('.stat-value').textContent = `${totals.ticketPaid}/${totals.total}`;
  document.getElementById('stat-room').querySelector('.stat-value').textContent      = totals.roomReq;
  document.getElementById('stat-room-paid').querySelector('.stat-value').textContent = `${totals.roomPaid}/${totals.roomReq}`;
  document.getElementById('stat-purchases').querySelector('.stat-value').textContent = fmtCurrency(totals.purchaseTotal);
}

// ── SCREEN: Event list ─────────────────────────────────────────────────────────
async function renderEventList() {
  state.events = await DB.listEvents();
  const q = document.getElementById('events-search')?.value || '';
  const filtered = filterList(state.events, q, ['name', 'location']);
  const list = document.getElementById('events-list');
  const empty = document.getElementById('events-empty');
  if (!list) return;
  if (!filtered.length) {
    list.innerHTML = '';
    empty?.classList.remove('hidden');
    return;
  }
  empty?.classList.add('hidden');
  list.innerHTML = filtered.map(ev => {
    const isServer = ev.scope === 'server';
    return `
    <div class="event-card" data-id="${ev.id}">
      <div class="event-card-name">
        ${ev.name}
        <span class="scope-badge ${isServer ? 'server' : 'local'}">${isServer ? 'Server' : 'Local'}</span>
      </div>
      <div class="event-card-meta">
        ${ev.location ? `<span>${ev.location}</span>` : ''}
        ${ev.startDate ? `<span>${fmtDateRange(ev.startDate, ev.endDate)}</span>` : ''}
      </div>
      <div class="event-card-actions">
        <button class="btn btn-sm ghost" data-action="edit-event" data-id="${ev.id}">Edit</button>
        <button class="btn btn-sm ghost" data-action="clone-event" data-id="${ev.id}">Duplicate</button>
        ${!isServer ? `<button class="btn btn-sm ghost" data-action="upload-event" data-id="${ev.id}">Upload to Server</button>` : ''}
        <button class="btn btn-sm danger" data-action="delete-event" data-id="${ev.id}">Delete</button>
        <button class="btn btn-sm primary" data-action="open-event" data-id="${ev.id}">Open</button>
      </div>
    </div>`;
  }).join('');
}

// ── SCREEN: Dashboard ─────────────────────────────────────────────────────────
async function refreshDashboard() {
  await loadEventData(currentEventId());
  renderAttendeesTab();
  renderRoomsTab();
  renderPurchasesTab();
  await refreshStats();
}

async function renderDashboard(ev) {
  state.currentEvent = ev;
  await loadEventData(ev.id);
  await refreshStats();
  renderAttendeesTab();
  renderRoomsTab();
  renderPurchasesTab();

  // Show scope badge in dashboard if present
  const badge = document.getElementById('dashboard-scope-badge');
  if (badge) {
    const isServer = ev.scope === 'server';
    badge.textContent = isServer ? 'Server Event' : 'Local Event';
    badge.className = `scope-badge ${isServer ? 'server' : 'local'}`;
    badge.classList.remove('hidden');
  }

  // Start live polling for server events
  if (ev.scope === 'server') {
    Sync.startEventPolling(ev.id, async () => {
      await loadEventData(ev.id);
      renderAttendeesTab();
      renderRoomsTab();
      renderPurchasesTab();
      await refreshStats();
    });
  }
}

// ── Tab: Attendees ────────────────────────────────────────────────────────────
function getAttendeeChurch(a) {
  return state.churches.find(c => c.id === a.churchId)?.name || '';
}

function renderAttendeesTab() {
  const q = document.getElementById('attendees-search')?.value || '';
  const churchFilter = document.getElementById('attendees-church-filter')?.value || '';
  let list = filterList(state.attendees, q, ['firstName', 'lastName', 'email', 'phone'], getAttendeeChurch);
  if (churchFilter) list = list.filter(a => a.churchId === churchFilter);

  // Church filter dropdown
  const cf = document.getElementById('attendees-church-filter');
  if (cf) {
    const current = cf.value;
    cf.innerHTML = '<option value="">All churches</option>' +
      state.churches.map(c => `<option value="${c.id}" ${c.id === current ? 'selected' : ''}>${c.name}</option>`).join('');
    cf.value = current;
  }

  const tbody = document.getElementById('attendees-tbody');
  const empty = document.getElementById('attendees-empty');
  if (!tbody) return;
  if (!list.length) {
    tbody.innerHTML = '';
    empty?.classList.remove('hidden');
    return;
  }
  empty?.classList.add('hidden');
  tbody.innerHTML = list.map(a => `
    <tr data-attendee-id="${a.id}"${a.isPlaceholder ? ' class="placeholder-row"' : ''}>
      <td>
        ${a.memberNumber ? `<span class="member-num-badge">#${a.memberNumber}</span> ` : ''}
        ${a.firstName} ${a.lastName}
        ${a.isPlaceholder ? '<span class="ph-badge">PH</span>' : ''}
      </td>
      <td>${getAttendeeChurch(a)}</td>
      <td>
        <button class="badge-btn ${a.ticketPaid ? 'green' : 'yellow'}" data-action="toggle-ticket" data-id="${a.id}" title="Toggle ticket paid">
          ${a.ticketPaid ? 'Paid' : 'Unpaid'}
        </button>
      </td>
      <td>${a.roomRequested
        ? `<button class="badge-btn ${a.roomPaid ? 'green' : 'yellow'}" data-action="toggle-room-paid" data-id="${a.id}" title="Toggle room paid">${a.roomPaid ? 'Room Paid' : 'Room Pending'}</button>`
        : `<button class="badge-btn grey" data-action="toggle-room-req" data-id="${a.id}" title="Toggle room requested">No Room</button>`
      }</td>
      <td>${checkedInBadge(a.checkedIn)}</td>
      <td class="row-actions">
        <button class="btn btn-sm ghost" data-action="checkin" data-id="${a.id}">${a.checkedIn ? 'Undo' : 'Check In'}</button>
        <button class="btn btn-sm ghost" data-action="assign-room" data-id="${a.id}">Room</button>
        <button class="btn btn-sm ghost" data-action="add-purchase-for" data-id="${a.id}">Purchase</button>
        <button class="btn btn-sm ghost" data-action="edit-attendee" data-id="${a.id}">Edit</button>
        <button class="btn btn-sm danger" data-action="delete-attendee" data-id="${a.id}">Delete</button>
      </td>
    </tr>
  `).join('');
}

// ── Tab: Rooms ────────────────────────────────────────────────────────────────
function getRoomOccupants(roomId) {
  return state.occupants.filter(o => o.roomId === roomId).map(o => {
    const a = state.attendees.find(x => x.id === o.attendeeId);
    return a ? `${a.firstName} ${a.lastName}` : '?';
  });
}

function renderRoomsTab() {
  const grid = document.getElementById('rooms-grid');
  const empty = document.getElementById('rooms-empty');
  if (!grid) return;
  if (!state.rooms.length) {
    grid.innerHTML = '';
    empty?.classList.remove('hidden');
    return;
  }
  empty?.classList.add('hidden');
  grid.innerHTML = state.rooms.map(r => {
    const occupants = getRoomOccupants(r.id);
    const pct = r.capacity ? Math.round((occupants.length / r.capacity) * 100) : 0;
    const full = r.capacity && occupants.length >= r.capacity;
    return `
      <div class="room-card ${full ? 'full' : ''}" data-room-id="${r.id}">
        <div class="room-card-name">${r.name}${r.type ? ` <span class="room-type">${r.type}</span>` : ''}</div>
        <div class="room-card-capacity">${occupants.length}${r.capacity ? ' / ' + r.capacity : ''} occupied</div>
        <div class="room-occupants">${occupants.length ? occupants.map(n => `<span class="occupant-chip">${n}</span>`).join('') : '<span class="no-occupants">Empty</span>'}</div>
        <div class="row-actions" style="margin-top:8px">
          <button class="btn btn-sm ghost" data-action="edit-room" data-id="${r.id}">Edit</button>
          <button class="btn btn-sm danger" data-action="delete-room" data-id="${r.id}">Delete</button>
        </div>
      </div>
    `;
  }).join('');
}

// ── Tab: Purchases ────────────────────────────────────────────────────────────
function getAttendeeName(id) {
  const a = state.attendees.find(x => x.id === id);
  return a ? `${a.firstName} ${a.lastName}` : '';
}

// Groups collapsed by ID; all start expanded (empty set = none collapsed)
const _collapsedPurchaseGroups = new Set();

function renderPurchasesTab() {
  const tbody = document.getElementById('purchases-tbody');
  const empty = document.getElementById('purchases-empty');
  if (!tbody) return;

  const ev = state.currentEvent;
  const ticketPrice = ev?.ticketPrice || 0;
  const roomPrice   = ev?.roomPrice   || 0;

  const generalPurchases = state.purchases.filter(p => !p.attendeeId);
  const hasContent = state.attendees.length > 0 || generalPurchases.length > 0;

  if (!hasContent) {
    tbody.innerHTML = '';
    empty?.classList.remove('hidden');
    return;
  }
  empty?.classList.add('hidden');

  const rows = [];

  // ── One group per attendee ────────────────────────────────────────────────
  for (const a of state.attendees) {
    const gid = a.id;
    const collapsed = _collapsedPurchaseGroups.has(gid);
    const realPurchases = state.purchases.filter(p => p.attendeeId === a.id);

    // Summary counts
    let itemCount = 1; // always has a ticket
    let unpaidCount = a.ticketPaid ? 0 : 1;
    let totalAmount = ticketPrice;
    if (a.roomRequested) {
      itemCount++;
      totalAmount += roomPrice;
      if (!a.roomPaid) unpaidCount++;
    }
    for (const p of realPurchases) {
      itemCount++;
      totalAmount += (p.amount || 0) * (p.quantity || 1);
      if (!p.paid) unpaidCount++;
    }

    rows.push(`
      <tr class="purchase-group-hdr">
        <td colspan="5">
          <button class="expand-btn" data-action="toggle-group" data-id="${gid}" title="${collapsed ? 'Expand' : 'Collapse'}">${collapsed ? '&#9654;' : '&#9660;'}</button>
          <span class="group-label">${a.firstName} ${a.lastName}</span>
          <span class="group-meta">${itemCount} item${itemCount !== 1 ? 's' : ''} &middot; ${fmtCurrency(totalAmount)}${unpaidCount > 0 ? ` &middot; <span class="unpaid-highlight">${unpaidCount} unpaid</span>` : ''}</span>
          <button class="btn btn-sm ghost group-add-btn" data-action="add-purchase-for" data-id="${gid}">+ Add</button>
        </td>
      </tr>`);

    if (!collapsed) {
      // Virtual: Ticket
      rows.push(`
      <tr class="purchase-sub-row">
        <td class="sub-item">Ticket</td>
        <td>${ticketPrice > 0 ? fmtCurrency(ticketPrice) : badge('&mdash;', 'grey')}</td>
        <td><button class="badge-btn ${a.ticketPaid ? 'green' : 'yellow'}" data-action="toggle-ticket" data-id="${a.id}">${a.ticketPaid ? 'Paid' : 'Unpaid'}</button></td>
        <td></td>
        <td></td>
      </tr>`);

      // Virtual: Room (only when requested)
      if (a.roomRequested) {
        rows.push(`
      <tr class="purchase-sub-row">
        <td class="sub-item">Room</td>
        <td>${roomPrice > 0 ? fmtCurrency(roomPrice) : badge('&mdash;', 'grey')}</td>
        <td><button class="badge-btn ${a.roomPaid ? 'green' : 'yellow'}" data-action="toggle-room-paid" data-id="${a.id}">${a.roomPaid ? 'Paid' : 'Unpaid'}</button></td>
        <td></td>
        <td></td>
      </tr>`);
      }

      // Real purchase rows
      for (const p of realPurchases) {
        rows.push(`
      <tr class="purchase-sub-row">
        <td class="sub-item">${p.item || ''}</td>
        <td>${p.quantity && p.quantity > 1 ? `${p.quantity} &times; ` : ''}${fmtCurrency(p.amount)}</td>
        <td><button class="badge-btn ${p.paid ? 'green' : 'yellow'}" data-action="toggle-purchase-paid" data-id="${p.id}">${p.paid ? 'Paid' : 'Unpaid'}</button></td>
        <td>${fmtDate(p.date)}</td>
        <td class="row-actions">
          <button class="btn btn-sm ghost" data-action="edit-purchase" data-id="${p.id}">Edit</button>
          <button class="btn btn-sm danger" data-action="delete-purchase" data-id="${p.id}">Delete</button>
        </td>
      </tr>`);
      }
    }
  }

  // ── General / event-level purchases ──────────────────────────────────────
  if (generalPurchases.length) {
    const gid = '__general__';
    const collapsed = _collapsedPurchaseGroups.has(gid);
    let totalAmount = 0, unpaidCount = 0;
    for (const p of generalPurchases) {
      totalAmount += (p.amount || 0) * (p.quantity || 1);
      if (!p.paid) unpaidCount++;
    }
    rows.push(`
      <tr class="purchase-group-hdr">
        <td colspan="5">
          <button class="expand-btn" data-action="toggle-group" data-id="${gid}">${collapsed ? '&#9654;' : '&#9660;'}</button>
          <span class="group-label">General (Event)</span>
          <span class="group-meta">${generalPurchases.length} item${generalPurchases.length !== 1 ? 's' : ''} &middot; ${fmtCurrency(totalAmount)}${unpaidCount > 0 ? ` &middot; <span class="unpaid-highlight">${unpaidCount} unpaid</span>` : ''}</span>
          <button class="btn btn-sm ghost group-add-btn" data-action="add-purchase-general">+ Add</button>
        </td>
      </tr>`);
    if (!collapsed) {
      for (const p of generalPurchases) {
        rows.push(`
      <tr class="purchase-sub-row">
        <td class="sub-item">${p.item || ''}</td>
        <td>${p.quantity && p.quantity > 1 ? `${p.quantity} &times; ` : ''}${fmtCurrency(p.amount)}</td>
        <td><button class="badge-btn ${p.paid ? 'green' : 'yellow'}" data-action="toggle-purchase-paid" data-id="${p.id}">${p.paid ? 'Paid' : 'Unpaid'}</button></td>
        <td>${fmtDate(p.date)}</td>
        <td class="row-actions">
          <button class="btn btn-sm ghost" data-action="edit-purchase" data-id="${p.id}">Edit</button>
          <button class="btn btn-sm danger" data-action="delete-purchase" data-id="${p.id}">Delete</button>
        </td>
      </tr>`);
      }
    }
  }

  tbody.innerHTML = rows.join('');
}

// ── SCREEN: Churches ──────────────────────────────────────────────────────────
async function renderChurches() {
  state.churches = await DB.listChurches();
  const allMembers = await DB.listAllMembers();
  const memberCounts = {};
  allMembers.forEach(m => { memberCounts[m.churchId] = (memberCounts[m.churchId] || 0) + 1; });
  const q = document.getElementById('churches-search')?.value || '';
  const filtered = filterList(state.churches, q, ['name', 'city', 'contact']);
  const tbody = document.getElementById('churches-tbody');
  const empty = document.getElementById('churches-empty');
  if (!tbody) return;
  if (!filtered.length) {
    tbody.innerHTML = '';
    empty?.classList.remove('hidden');
    return;
  }
  empty?.classList.add('hidden');
  tbody.innerHTML = filtered.map(c => `
    <tr>
      <td>${c.name}</td>
      <td>${c.city || ''}</td>
      <td>${c.contact || ''}</td>
      <td>${memberCounts[c.id] || 0}</td>
      <td class="row-actions">
        <button class="btn btn-sm ghost" data-action="manage-members" data-id="${c.id}">Members</button>
        <button class="btn btn-sm ghost" data-action="edit-church" data-id="${c.id}">Edit</button>
        <button class="btn btn-sm danger" data-action="delete-church" data-id="${c.id}">Delete</button>
      </td>
    </tr>
  `).join('');
}

// ── SCREEN: Settings ──────────────────────────────────────────────────────────
async function renderSettings() {
  const token = await window.ledgerBridge?.getToken() || await DB.kvGet('auth_token') || '';
  const emailEl = document.getElementById('account-email');
  const planEl  = document.getElementById('account-plan');
  if (emailEl) {
    if (token) {
      try {
        const payload = JSON.parse(atob(token.split('.')[1]));
        emailEl.textContent = payload.email || payload.sub || 'Signed in';
        if (planEl) planEl.textContent = payload.plan || '';
      } catch {
        emailEl.textContent = 'Signed in';
      }
    } else {
      emailEl.textContent = 'Not signed in';
    }
  }
  const darkNow = document.body.classList.contains('dark-theme');
  const tog = document.getElementById('toggle-dark-mode');
  if (tog) tog.classList.toggle('on', darkNow);
}

// ── Modal helpers ─────────────────────────────────────────────────────────────
function openModal(id) { document.getElementById(id)?.classList.remove('hidden'); }
function closeModal(id) { document.getElementById(id)?.classList.add('hidden'); }

// ── Event CRUD ────────────────────────────────────────────────────────────────
function openNewEventModal() {
  document.getElementById('modal-event-title').textContent = 'New Event';
  document.getElementById('event-id').value = '';
  document.getElementById('event-name').value = '';
  document.getElementById('event-start').value = '';
  document.getElementById('event-end').value = '';
  document.getElementById('event-location').value = '';
  document.getElementById('event-ticket-price').value = '';
  document.getElementById('event-room-price').value = '';
  document.getElementById('event-notes').value = '';
  openModal('modal-event');
}

function openEditEventModal(ev) {
  document.getElementById('modal-event-title').textContent = 'Edit Event';
  document.getElementById('event-id').value        = ev.id;
  document.getElementById('event-name').value      = ev.name || '';
  document.getElementById('event-start').value     = ev.startDate || '';
  document.getElementById('event-end').value       = ev.endDate || '';
  document.getElementById('event-location').value  = ev.location || '';
  document.getElementById('event-ticket-price').value = ev.ticketPrice != null ? ev.ticketPrice : '';
  document.getElementById('event-room-price').value   = ev.roomPrice   != null ? ev.roomPrice   : '';
  document.getElementById('event-notes').value     = ev.notes || '';
  openModal('modal-event');
}

async function saveEvent() {
  const name = document.getElementById('event-name').value.trim();
  if (!name) { showToast('Event name is required', 'error'); return; }
  const isNew = !document.getElementById('event-id').value;
  const ev = {
    id:          document.getElementById('event-id').value || DB.newId(),
    name,
    startDate:   document.getElementById('event-start').value || null,
    endDate:     document.getElementById('event-end').value || null,
    location:    document.getElementById('event-location').value.trim() || null,
    ticketPrice: parseFloat(document.getElementById('event-ticket-price').value) || 0,
    roomPrice:   parseFloat(document.getElementById('event-room-price').value) || 0,
    notes:       document.getElementById('event-notes').value.trim() || null,
  };
  await DB.saveEvent(ev);
  // Auto-create ticket / room prefab items so the purchase picker is pre-populated
  if (isNew) {
    if (ev.ticketPrice > 0)
      await DB.savePrefabItem({ id: DB.newId(), eventId: ev.id, name: 'Ticket', price: ev.ticketPrice });
    if (ev.roomPrice > 0)
      await DB.savePrefabItem({ id: DB.newId(), eventId: ev.id, name: 'Room', price: ev.roomPrice });
  }
  closeModal('modal-event');
  showToast('Event saved', 'success');
  renderEventList();
}

async function deleteEvent(id) {
  const ok = await confirmDialog('Delete this event and all its data? This cannot be undone.', { dangerous: true });
  if (!ok) return;
  await DB.deleteEvent(id);
  showToast('Event deleted');
  renderEventList();
}

// ── Upload local event to server ──────────────────────────────────────────────
async function promoteEventToServer(eventId) {
  const ev = state.events.find(x => x.id === eventId);
  if (!ev) return;
  if (ev.scope === 'server') { showToast('Already a server event', 'info'); return; }

  const ok = await confirmDialog('Upload this event and all its data to the server?');
  if (!ok) return;

  try {
    const updated = { ...ev, scope: 'server' };
    const [attendees, rooms, purchases, prefabItems] = await Promise.all([
      DB.listAttendees(eventId),
      DB.listRooms(eventId),
      DB.listPurchases(eventId),
      DB.listPrefabItems(eventId),
    ]);
    // Gather occupants across all rooms
    const occupants = (await Promise.all(rooms.map(r => DB.getOccupantsByRoom(r.id)))).flat();
    await Sync.uploadLocalEvent(updated, { attendees, rooms, occupants, purchases, prefabItems });
    await DB.saveEvent(updated);
    const idx = state.events.findIndex(x => x.id === eventId);
    if (idx !== -1) state.events[idx] = updated;
    renderEventList();
    showToast('Event uploaded to server');
  } catch (e) {
    console.error('Upload failed', e);
    showToast('Upload failed: ' + e.message, 'error');
  }
}

// ── Pull server events ────────────────────────────────────────────────────────
async function pullServerEvents() {
  const btn = document.getElementById('btn-refresh-events');
  if (btn) btn.disabled = true;
  try {
    const serverEvents = await Sync.fetchServerEvents();
    await DB.mergeRemoteRecords('events', serverEvents);
    state.events = await DB.listEvents();
    renderEventList();
    showToast(`${serverEvents.length} server event(s) refreshed`);
  } catch (e) {
    console.error('Pull server events failed', e);
    showToast('Refresh failed: ' + e.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ── Clone / duplicate event ───────────────────────────────────────────────────
let _cloneSourceEvent = null;

function openCloneEventModal(ev) {
  _cloneSourceEvent = ev;
  document.getElementById('clone-event-name').value  = ev.name + ' (Copy)';
  document.getElementById('clone-event-start').value = '';
  document.getElementById('clone-event-end').value   = '';
  document.getElementById('clone-copy-attendees').checked  = true;
  document.getElementById('clone-copy-prefabs').checked    = true;
  document.getElementById('clone-copy-rooms').checked      = false;
  openModal('modal-clone-event');
  setTimeout(() => {
    const n = document.getElementById('clone-event-name');
    n.focus();
    n.select();
  }, 60);
}

async function confirmCloneEvent() {
  const name = document.getElementById('clone-event-name').value.trim();
  if (!name) { showToast('Event name is required', 'error'); return; }
  const src = _cloneSourceEvent;
  const newEventId = DB.newId();
  const newEvent = {
    ...src,
    id:        newEventId,
    name,
    startDate: document.getElementById('clone-event-start').value || null,
    endDate:   document.getElementById('clone-event-end').value   || null,
  };
  await DB.saveEvent(newEvent);

  const copyAttendees = document.getElementById('clone-copy-attendees').checked;
  const copyPrefabs   = document.getElementById('clone-copy-prefabs').checked;
  const copyRooms     = document.getElementById('clone-copy-rooms').checked;

  // Always load source data in parallel
  const [srcAttendees, srcPrefabs, srcRooms] = await Promise.all([
    copyAttendees || copyRooms ? DB.listAttendees(src.id) : Promise.resolve([]),
    copyPrefabs   ? DB.listPrefabItems(src.id) : Promise.resolve([]),
    copyRooms     ? DB.listRooms(src.id)       : Promise.resolve([]),
  ]);

  if (copyAttendees) {
    for (const a of srcAttendees) {
      await DB.saveAttendee({
        ...a,
        id:            DB.newId(),
        eventId:       newEventId,
        ticketPaid:    false,
        roomPaid:      false,
        checkedIn:     false,
      });
    }
  }

  if (copyPrefabs) {
    for (const p of srcPrefabs) {
      await DB.savePrefabItem({ ...p, id: DB.newId(), eventId: newEventId });
    }
  }

  if (copyRooms) {
    for (const r of srcRooms) {
      await DB.saveRoom({ ...r, id: DB.newId(), eventId: newEventId });
    }
  }

  closeModal('modal-clone-event');
  const count = (copyAttendees ? srcAttendees.length : 0) + (copyPrefabs ? srcPrefabs.length : 0) + (copyRooms ? srcRooms.length : 0);
  showToast(`Event duplicated with ${count} records copied`, 'success');
  renderEventList();
}

// ── Church CRUD ───────────────────────────────────────────────────────────────
function openNewChurchModal() {
  document.getElementById('modal-church-title').textContent = 'New Church';
  document.getElementById('church-id').value      = '';
  document.getElementById('church-name').value    = '';
  document.getElementById('church-city').value    = '';
  document.getElementById('church-contact').value = '';
  document.getElementById('church-email').value   = '';
  document.getElementById('church-phone').value   = '';
  document.getElementById('church-notes').value   = '';
  openModal('modal-church');
}

function openEditChurchModal(c) {
  document.getElementById('modal-church-title').textContent = 'Edit Church';
  document.getElementById('church-id').value      = c.id;
  document.getElementById('church-name').value    = c.name || '';
  document.getElementById('church-city').value    = c.city || '';
  document.getElementById('church-contact').value = c.contact || '';
  document.getElementById('church-email').value   = c.email || '';
  document.getElementById('church-phone').value   = c.phone || '';
  document.getElementById('church-notes').value   = c.notes || '';
  openModal('modal-church');
}

async function saveChurch() {
  const name = document.getElementById('church-name').value.trim();
  if (!name) { showToast('Church name is required', 'error'); return; }
  const c = {
    id:      document.getElementById('church-id').value || DB.newId(),
    name,
    city:    document.getElementById('church-city').value.trim() || null,
    contact: document.getElementById('church-contact').value.trim() || null,
    email:   document.getElementById('church-email').value.trim() || null,
    phone:   document.getElementById('church-phone').value.trim() || null,
    notes:   document.getElementById('church-notes').value.trim() || null,
  };
  await DB.saveChurch(c);
  closeModal('modal-church');
  showToast('Church saved', 'success');
  state.churches = await DB.listChurches();
  renderChurches();
  Sync.syncNow();
}

async function deleteChurch(id) {
  const ok = await confirmDialog('Delete this church?', { dangerous: true });
  if (!ok) return;
  await DB.deleteChurch(id);
  showToast('Church deleted');
  renderChurches();
}

// ── Members CRUD ─────────────────────────────────────────────────────────────
let _membersChurchId = null;

async function openMembersModal(churchId) {
  const church = state.churches.find(c => c.id === churchId);
  if (!church) return;
  _membersChurchId = churchId;
  document.getElementById('modal-church-members-title').textContent = `Members — ${church.name}`;
  document.getElementById('members-church-id').value = churchId;
  document.getElementById('members-search').value = '';
  closeMemberAddForm();
  await renderMemberList('');
  openModal('modal-church-members');
}

function closeMemberAddForm() {
  document.getElementById('member-add-form').classList.add('hidden');
  document.getElementById('member-id').value    = '';
  document.getElementById('member-first').value = '';
  document.getElementById('member-last').value  = '';
  document.getElementById('member-email').value = '';
  document.getElementById('member-phone').value = '';
  const mnRow = document.getElementById('member-number-row');
  if (mnRow) mnRow.classList.add('hidden');
}

async function renderMemberList(query) {
  const members = await DB.listMembers(_membersChurchId);
  const q = (query || '').toLowerCase();
  const filtered = filterList(members, q, ['memberNumber', 'firstName', 'lastName', 'email', 'phone']);
  const list  = document.getElementById('member-list');
  const empty = document.getElementById('members-empty');
  if (!list) return;
  if (!filtered.length) {
    list.innerHTML = '';
    empty?.classList.remove('hidden');
    return;
  }
  empty?.classList.add('hidden');
  list.innerHTML = filtered.map(m => `
    <div class="member-row">
      <div class="member-info">
        <div class="member-name">
          ${m.memberNumber ? `<span class="member-num-badge">#${m.memberNumber}</span> ` : ''}${m.firstName} ${m.lastName}
        </div>
        <div class="member-meta">${[m.email, m.phone].filter(Boolean).join(' · ')}</div>
      </div>
      <div class="member-row-actions">
        <button class="btn btn-sm ghost" data-action="edit-member" data-id="${m.id}">Edit</button>
        <button class="btn btn-sm danger" data-action="delete-member" data-id="${m.id}">Remove</button>
      </div>
    </div>
  `).join('');
}

async function saveMemberFromModal() {
  const first = document.getElementById('member-first').value.trim();
  const last  = document.getElementById('member-last').value.trim();
  if (!first || !last) { showToast('First and last name are required', 'error'); return; }
  const isNew = !document.getElementById('member-id').value;
  // Duplicate check for new members
  if (isNew) {
    const existing = await DB.listMembers(_membersChurchId);
    const dupe = existing.find(
      m => m.firstName?.toLowerCase() === first.toLowerCase() &&
           m.lastName?.toLowerCase()  === last.toLowerCase()
    );
    if (dupe) {
      const ok = await confirmDialog(`A member named "${first} ${last}" already exists in this church. Save anyway?`);
      if (!ok) return;
    }
  }
  const member = {
    id:        document.getElementById('member-id').value || DB.newId(),
    churchId:  _membersChurchId,
    firstName: first,
    lastName:  last,
    email:     document.getElementById('member-email').value.trim() || null,
    phone:     document.getElementById('member-phone').value.trim() || null,
  };
  await DB.saveMember(member);
  closeMemberAddForm();
  state._allMembers = null; // invalidate cache
  await renderMemberList(document.getElementById('members-search').value);
  await renderChurches();
  showToast('Member saved', 'success');
  Sync.syncNow();
}

async function editMemberInModal(memberId) {
  const members = await DB.listMembers(_membersChurchId);
  const m = members.find(x => x.id === memberId);
  if (!m) return;
  document.getElementById('member-id').value    = m.id;
  document.getElementById('member-first').value = m.firstName || '';
  document.getElementById('member-last').value  = m.lastName  || '';
  document.getElementById('member-email').value = m.email     || '';
  document.getElementById('member-phone').value = m.phone     || '';
  const mnRow = document.getElementById('member-number-row');
  if (mnRow) {
    if (m.memberNumber) {
      document.getElementById('member-number-display').textContent = `#${m.memberNumber}`;
      mnRow.classList.remove('hidden');
    } else {
      mnRow.classList.add('hidden');
    }
  }
  document.getElementById('member-add-form').classList.remove('hidden');
  document.getElementById('member-first').focus();
}

async function deleteMemberFromModal(memberId) {
  const ok = await confirmDialog('Remove this member from the church roster?', { dangerous: true });
  if (!ok) return;
  await DB.deleteMember(memberId);
  state._allMembers = null;
  await renderMemberList(document.getElementById('members-search').value);
  await renderChurches();
  showToast('Member removed');
}

// ── Attendee CRUD ─────────────────────────────────────────────────────────────
function populateChurchSelect(selectId, selectedId) {
  const sel = document.getElementById(selectId);
  if (!sel) return;
  sel.innerHTML = '<option value="">-- No church --</option>' +
    state.churches.map(c => `<option value="${c.id}" ${c.id === selectedId ? 'selected' : ''}>${c.name}</option>`).join('');
}

// inline toggles for the attendee modal
let _attendeeModalToggles = {};

function openNewAttendeeModal() {
  document.getElementById('modal-attendee-title').textContent = 'Add Attendee';
  document.getElementById('attendee-id').value          = '';
  document.getElementById('attendee-member-id').value   = '';
  document.getElementById('attendee-first').value       = '';
  document.getElementById('attendee-last').value        = '';
  document.getElementById('attendee-email').value       = '';
  document.getElementById('attendee-phone').value       = '';
  document.getElementById('attendee-notes').value       = '';
  document.getElementById('attendee-member-num-row').classList.add('hidden');
  document.getElementById('attendee-placeholder-notice').classList.add('hidden');
  populateChurchSelect('attendee-church', null);
  _attendeeModalToggles = {
    ticket:   makeToggle(document.getElementById('attendee-toggle-ticket'),    false, () => {}),
    room:     makeToggle(document.getElementById('attendee-toggle-room'),      false, () => {}),
    roomPaid: makeToggle(document.getElementById('attendee-toggle-room-paid'), false, () => {}),
    checkedIn:makeToggle(document.getElementById('attendee-toggle-checkedin'), false, () => {}),
  };
  switchAttendeeTab('manual');
  openModal('modal-attendee');
}

function openEditAttendeeModal(a) {
  document.getElementById('modal-attendee-title').textContent = a.isPlaceholder ? 'Update Placeholder' : 'Edit Attendee';
  document.getElementById('attendee-id').value          = a.id;
  document.getElementById('attendee-member-id').value   = a.memberId || '';
  document.getElementById('attendee-first').value       = a.isPlaceholder ? '' : (a.firstName || '');
  document.getElementById('attendee-last').value        = a.isPlaceholder ? '' : (a.lastName  || '');
  document.getElementById('attendee-email').value       = a.email || '';
  document.getElementById('attendee-phone').value       = a.phone || '';
  document.getElementById('attendee-notes').value       = a.notes || '';
  // Member number display
  const mnRow = document.getElementById('attendee-member-num-row');
  if (a.memberNumber && !a.isPlaceholder) {
    document.getElementById('attendee-member-num-display').textContent = `#${a.memberNumber}`;
    mnRow.classList.remove('hidden');
  } else {
    mnRow.classList.add('hidden');
  }
  // Placeholder resolution notice
  document.getElementById('attendee-placeholder-notice').classList.toggle('hidden', !a.isPlaceholder);
  populateChurchSelect('attendee-church', a.churchId);
  _attendeeModalToggles = {
    ticket:   makeToggle(document.getElementById('attendee-toggle-ticket'),    !!a.ticketPaid,    () => {}),
    room:     makeToggle(document.getElementById('attendee-toggle-room'),      !!a.roomRequested, () => {}),
    roomPaid: makeToggle(document.getElementById('attendee-toggle-room-paid'), !!a.roomPaid,      () => {}),
    checkedIn:makeToggle(document.getElementById('attendee-toggle-checkedin'), !!a.checkedIn,     () => {}),
  };
  switchAttendeeTab('manual');
  openModal('modal-attendee');
}

// ── Attendee modal tabs ──────────────────────────────────────────────────────────
function switchAttendeeTab(name) {
  document.querySelectorAll('[data-atab]').forEach(b => b.classList.toggle('active', b.dataset.atab === name));
  document.getElementById('atab-manual')?.classList.toggle('hidden', name !== 'manual');
  document.getElementById('atab-from-members')?.classList.toggle('hidden', name !== 'from-members');
}

async function renderAttendeeFromMembersList(query) {
  if (!state._allMembers) state._allMembers = await DB.listAllMembers();
  const q = (query || '').toLowerCase();
  const filtered = filterList(
    state._allMembers, q,
    ['memberNumber', 'firstName', 'lastName', 'email', 'phone'],
    m => state.churches.find(x => x.id === m.churchId)?.name || ''
  );
  const el = document.getElementById('attendee-member-list');
  if (!el) return;
  if (!filtered.length) {
    el.innerHTML = '<p class="empty-text" style="margin:12px 0;">No members found.</p>';
    return;
  }
  el.innerHTML = filtered.map(m => {
    const c = state.churches.find(x => x.id === m.churchId);
    return `
      <div class="member-select-row">
        <div class="member-select-info">
          <div class="member-name">
            ${m.memberNumber ? `<span class="member-num-badge">#${m.memberNumber}</span> ` : ''}${m.firstName} ${m.lastName}
          </div>
          ${c ? `<div class="member-church">${c.name}</div>` : ''}
        </div>
        <button class="btn btn-sm ghost" data-action="select-member" data-member-id="${m.id}">Select</button>
      </div>
    `;
  }).join('');
}

function selectMemberForAttendee(memberId) {
  const m = (state._allMembers || []).find(x => x.id === memberId);
  if (!m) return;
  document.getElementById('attendee-first').value      = m.firstName || '';
  document.getElementById('attendee-last').value       = m.lastName  || '';
  document.getElementById('attendee-email').value      = m.email     || '';
  document.getElementById('attendee-phone').value      = m.phone     || '';
  document.getElementById('attendee-member-id').value  = m.id;
  const sel = document.getElementById('attendee-church');
  if (sel && m.churchId) sel.value = m.churchId;
  switchAttendeeTab('manual');
}

async function saveAttendee() {
  const first = document.getElementById('attendee-first').value.trim();
  const last  = document.getElementById('attendee-last').value.trim();
  if (!first || !last) { showToast('First and last name are required', 'error'); return; }

  const isEdit     = !!document.getElementById('attendee-id').value;
  const existingA  = isEdit ? state.attendees.find(x => x.id === document.getElementById('attendee-id').value) : null;

  // Duplicate name check for new (non-placeholder) entries
  if (!isEdit) {
    const nameLow = `${first} ${last}`.toLowerCase();
    const dupe = state.attendees.find(x => !x.isPlaceholder && `${x.firstName} ${x.lastName}`.toLowerCase() === nameLow);
    if (dupe) {
      const ok = await confirmDialog(`An attendee named "${first} ${last}" is already in this event. Add anyway?`);
      if (!ok) return;
    }
  }

  const a = {
    id:           document.getElementById('attendee-id').value || DB.newId(),
    eventId:      currentEventId(),
    memberId:     document.getElementById('attendee-member-id').value || null,
    firstName:    first,
    lastName:     last,
    churchId:     document.getElementById('attendee-church').value || null,
    email:        document.getElementById('attendee-email').value.trim() || null,
    phone:        document.getElementById('attendee-phone').value.trim() || null,
    notes:        document.getElementById('attendee-notes').value.trim() || null,
    ticketPaid:   _attendeeModalToggles.ticket?.get()    || false,
    roomRequested:_attendeeModalToggles.room?.get()      || false,
    roomPaid:     _attendeeModalToggles.roomPaid?.get()  || false,
    checkedIn:    _attendeeModalToggles.checkedIn?.get() || false,
    isPlaceholder: false, // saving real data always clears placeholder flag
  };
  // Preserve memberNumber from the existing record if not being changed
  if (existingA?.memberNumber) a.memberNumber = existingA.memberNumber;

  await DB.saveAttendee(a);

  // If a church is chosen, upsert this person as a member of that church.
  if (a.churchId && a.firstName && a.lastName) {
    let memberId = a.memberId;
    if (!memberId) {
      const churchMembers = await DB.listMembers(a.churchId);
      const match = churchMembers.find(
        m => m.firstName?.toLowerCase() === a.firstName.toLowerCase() &&
             m.lastName?.toLowerCase()  === a.lastName.toLowerCase()
      );
      memberId = match?.id || null;
    }
    // Load existing member record to preserve memberNumber and other fields
    const existingMember = memberId ? (await DB.getById('members', memberId)) : null;
    const member = {
      ...(existingMember || {}),
      id:        memberId || DB.newId(),
      churchId:  a.churchId,
      firstName: a.firstName,
      lastName:  a.lastName,
      email:     a.email  || null,
      phone:     a.phone  || null,
    };
    const savedMember = await DB.saveMember(member);
    // Back-link and copy memberNumber
    if (!a.memberId || !a.memberNumber) {
      await DB.saveAttendee({ ...a, memberId: savedMember.id, memberNumber: savedMember.memberNumber });
    }
  }

  closeModal('modal-attendee');
  showToast('Attendee saved', 'success');
  state.attendees = await DB.listAttendees(currentEventId());
  renderAttendeesTab();
  refreshStats();
  Sync.syncNow();
}

async function deleteAttendee(id) {
  const ok = await confirmDialog('Remove this attendee? Their purchases and room assignment will also be deleted.', { dangerous: true });
  if (!ok) return;
  await DB.cascadeDeleteAttendee(id);
  const eid = currentEventId();
  state.attendees  = await DB.listAttendees(eid);
  state.purchases  = await DB.listPurchases(eid);
  const groups     = await Promise.all(state.rooms.map(r => DB.getOccupantsByRoom(r.id)));
  state.occupants  = groups.flat();
  renderAttendeesTab();
  renderPurchasesTab();
  renderRoomsTab();
  refreshStats();
  showToast('Attendee removed');
  Sync.syncNow();
}

async function toggleCheckin(id) {
  const a = state.attendees.find(x => x.id === id);
  if (!a) return;
  const newVal = !a.checkedIn;
  await DB.enqueuePatch('attendees', id, { checkedIn: newVal });
  a.checkedIn = newVal;  // optimistic local update
  renderAttendeesTab();
  refreshStats();
  Sync.syncNow();
}

async function toggleAttendeePaid(id, field) {
  const a = state.attendees.find(x => x.id === id);
  if (!a) return;
  const newVal = !a[field];
  await DB.enqueuePatch('attendees', id, { [field]: newVal });
  a[field] = newVal;  // optimistic local update
  renderAttendeesTab();
  refreshStats();
  Sync.syncNow();
}

async function togglePurchasePaid(id) {
  const p = state.purchases.find(x => x.id === id);
  if (!p) return;
  const newVal = !p.paid;
  await DB.enqueuePatch('purchases', id, { paid: newVal });
  p.paid = newVal;  // optimistic local update
  renderPurchasesTab();
  refreshStats();
  Sync.syncNow();
}

// ── Room CRUD ─────────────────────────────────────────────────────────────────
function openNewRoomModal() {
  document.getElementById('modal-room-title').textContent = 'Add Room';
  document.getElementById('room-id').value       = '';
  document.getElementById('room-name').value     = '';
  document.getElementById('room-capacity').value = '';
  document.getElementById('room-type').value     = '';
  document.getElementById('room-price').value    = '';
  document.getElementById('room-notes').value    = '';
  openModal('modal-room');
}

function openEditRoomModal(r) {
  document.getElementById('modal-room-title').textContent = 'Edit Room';
  document.getElementById('room-id').value       = r.id;
  document.getElementById('room-name').value     = r.name || '';
  document.getElementById('room-capacity').value = r.capacity || '';
  document.getElementById('room-type').value     = r.type || '';
  document.getElementById('room-price').value    = r.price != null ? r.price : '';
  document.getElementById('room-notes').value    = r.notes || '';
  openModal('modal-room');
}

async function saveRoom() {
  const name = document.getElementById('room-name').value.trim();
  if (!name) { showToast('Room name is required', 'error'); return; }
  const price = parseFloat(document.getElementById('room-price').value) || 0;
  const r = {
    id:       document.getElementById('room-id').value || DB.newId(),
    eventId:  currentEventId(),
    name,
    price,
    capacity: parseInt(document.getElementById('room-capacity').value) || null,
    type:     document.getElementById('room-type').value.trim() || null,
    notes:    document.getElementById('room-notes').value.trim() || null,
  };
  await DB.saveRoom(r);

  // Keep a prefab item in sync with this room so it can be selected as a purchase product.
  // Look up by roomId first (handles renames correctly), fall back to name scan.
  const existingByRoom = await DB.getPrefabItemByRoom(r.id);
  const prefab = {
    id:      existingByRoom?.id || DB.newId(),
    eventId: currentEventId(),
    roomId:  r.id,
    name,
    price,
  };
  await DB.savePrefabItem(prefab);

  closeModal('modal-room');
  showToast('Room saved', 'success');
  state.rooms        = await DB.listRooms(currentEventId());
  state.prefabItems  = await DB.listPrefabItems(currentEventId());
  renderRoomsTab();
  renderPrefabTable?.();
  Sync.syncNow();
}

async function deleteRoom(id) {
  const ok = await confirmDialog('Delete this room?', { dangerous: true });
  if (!ok) return;
  await DB.deleteRoom(id);
  state.rooms = await DB.listRooms(currentEventId());
  const groups = await Promise.all(state.rooms.map(r => DB.getOccupantsByRoom(r.id)));
  state.occupants = groups.flat();
  renderRoomsTab();
  showToast('Room deleted');
}

// ── Room assignment ───────────────────────────────────────────────────────────
async function openRoomAssignModal(attendeeId) {
  _activeAttendeeId = attendeeId;
  const a = state.attendees.find(x => x.id === attendeeId);
  document.getElementById('assign-attendee-id').value = attendeeId;
  document.getElementById('assign-attendee-name').textContent =
    a ? `${a.firstName} ${a.lastName}` : '';

  // Current room
  const currentOccupancy = state.occupants.find(o => o.attendeeId === attendeeId);

  const sel = document.getElementById('assign-room-select');
  sel.innerHTML = '<option value="">-- Unassigned --</option>' +
    state.rooms.map(r => {
      const occ = getRoomOccupants(r.id).length;
      const full = r.capacity && occ >= r.capacity && r.id !== currentOccupancy?.roomId;
      return `<option value="${r.id}" ${currentOccupancy?.roomId === r.id ? 'selected' : ''} ${full ? 'disabled' : ''}>${r.name}${r.capacity ? ` (${occ}/${r.capacity})` : ''}</option>`;
    }).join('');
  openModal('modal-assign-room');
}

async function confirmRoomAssign() {
  const attendeeId = document.getElementById('assign-attendee-id').value;
  const roomId     = document.getElementById('assign-room-select').value;
  // Remove any existing occupancy for this attendee
  const existing = state.occupants.find(o => o.attendeeId === attendeeId);
  if (existing) await DB.removeOccupant(existing.id);
  if (roomId) {
    await DB.saveOccupant({ id: DB.newId(), roomId, attendeeId, eventId: currentEventId() });
  }
  closeModal('modal-assign-room');
  const groups = await Promise.all(state.rooms.map(r => DB.getOccupantsByRoom(r.id)));
  state.occupants = groups.flat();
  renderRoomsTab();
  showToast('Room assignment saved', 'success');
}

// ── Purchase CRUD ─────────────────────────────────────────────────────────────
function populatePrefabPicker() {
  const picker = document.getElementById('prefab-picker');
  if (!picker) return;
  picker.innerHTML = state.prefabItems.map(item =>
    `<button type="button" class="prefab-chip" data-name="${item.name}" data-price="${item.price || 0}">${item.name}</button>`
  ).join('');
}

function populateAttendeeSelect(selectId, selectedId) {
  const sel = document.getElementById(selectId);
  if (!sel) return;
  sel.innerHTML = '<option value="">-- General / Event --</option>' +
    state.attendees.map(a => `<option value="${a.id}" ${a.id === selectedId ? 'selected' : ''}>${a.firstName} ${a.lastName}</option>`).join('');
}

// inline toggle for the purchase modal
let _purchasePaidToggle = null;

function openNewPurchaseModal(attendeeId) {
  document.getElementById('modal-purchase-title').textContent = 'Add Purchase';
  document.getElementById('purchase-id').value      = '';
  document.getElementById('purchase-item').value    = '';
  document.getElementById('purchase-amount').value  = '';
  document.getElementById('purchase-quantity').value = '1';
  document.getElementById('purchase-date').value    = new Date().toISOString().slice(0, 10);
  document.getElementById('purchase-notes').value   = '';
  _purchasePaidToggle = makeToggle(document.getElementById('purchase-toggle-paid'), false, () => {});
  populateAttendeeSelect('purchase-attendee', attendeeId || null);
  populatePrefabPicker();
  openModal('modal-purchase');
}

function openEditPurchaseModal(p) {
  document.getElementById('modal-purchase-title').textContent = 'Edit Purchase';
  document.getElementById('purchase-id').value      = p.id;
  document.getElementById('purchase-item').value    = p.item || '';
  document.getElementById('purchase-amount').value  = p.amount != null ? p.amount : '';
  document.getElementById('purchase-quantity').value = p.quantity || 1;
  document.getElementById('purchase-date').value    = p.date || '';
  document.getElementById('purchase-notes').value   = p.notes || '';
  _purchasePaidToggle = makeToggle(document.getElementById('purchase-toggle-paid'), !!p.paid, () => {});
  populateAttendeeSelect('purchase-attendee', p.attendeeId);
  populatePrefabPicker();
  openModal('modal-purchase');
}

async function savePurchase() {
  const amount = parseFloat(document.getElementById('purchase-amount').value);
  if (isNaN(amount) || amount < 0) { showToast('Valid amount is required', 'error'); return; }
  const p = {
    id:         document.getElementById('purchase-id').value || DB.newId(),
    eventId:    currentEventId(),
    attendeeId: document.getElementById('purchase-attendee').value || null,
    item:       document.getElementById('purchase-item').value.trim() || null,
    amount,
    quantity:   parseInt(document.getElementById('purchase-quantity').value, 10) || 1,
    paid:       _purchasePaidToggle?.get() || false,
    date:       document.getElementById('purchase-date').value || null,
    notes:      document.getElementById('purchase-notes').value.trim() || null,
  };
  await DB.savePurchase(p);
  closeModal('modal-purchase');
  showToast('Purchase saved', 'success');
  state.purchases = await DB.listPurchases(currentEventId());
  renderPurchasesTab();
  refreshStats();
  Sync.syncNow();
}

async function deletePurchase(id) {
  const ok = await confirmDialog('Delete this purchase?', { dangerous: true });
  if (!ok) return;
  await DB.deletePurchase(id);
  state.purchases = await DB.listPurchases(currentEventId());
  renderPurchasesTab();
  refreshStats();
  showToast('Purchase deleted');
}

// ── Prefab items ──────────────────────────────────────────────────────────────
async function renderPrefabTable() {
  const tbody = document.getElementById('prefab-tbody');
  if (!tbody) return;
  tbody.innerHTML = state.prefabItems.map(item => `
    <tr>
      <td>${item.name}</td>
      <td>${item.price != null ? fmtCurrency(item.price) : ''}</td>
      <td class="row-actions">
        <button class="btn btn-sm ghost" data-action="edit-prefab" data-id="${item.id}">Edit</button>
        <button class="btn btn-sm danger" data-action="delete-prefab" data-id="${item.id}">Delete</button>
      </td>
    </tr>
  `).join('');
}

function openNewPrefabModal() {
  document.getElementById('modal-prefab-item-title').textContent = 'Add Item';
  document.getElementById('prefab-item-id').value    = '';
  document.getElementById('prefab-item-name').value  = '';
  document.getElementById('prefab-item-price').value = '';
  openModal('modal-prefab-item');
}

function openEditPrefabModal(item) {
  document.getElementById('modal-prefab-item-title').textContent = 'Edit Item';
  document.getElementById('prefab-item-id').value    = item.id;
  document.getElementById('prefab-item-name').value  = item.name || '';
  document.getElementById('prefab-item-price').value = item.price != null ? item.price : '';
  openModal('modal-prefab-item');
}

async function savePrefabItem() {
  const name = document.getElementById('prefab-item-name').value.trim();
  if (!name) { showToast('Item name is required', 'error'); return; }
  const item = {
    id:      document.getElementById('prefab-item-id').value || DB.newId(),
    eventId: currentEventId(),
    name,
    price:   parseFloat(document.getElementById('prefab-item-price').value) || 0,
  };
  await DB.savePrefabItem(item);
  closeModal('modal-prefab-item');
  showToast('Item saved', 'success');
  state.prefabItems = await DB.listPrefabItems(currentEventId());
  renderPrefabTable();
  Sync.syncNow();
}

async function deletePrefabItem(id) {
  const ok = await confirmDialog('Delete this item?', { dangerous: true });
  if (!ok) return;
  await DB.deletePrefabItem(id);
  state.prefabItems = await DB.listPrefabItems(currentEventId());
  renderPrefabTable();
}

// ── Export ────────────────────────────────────────────────────────────────────
async function doExportExcel() {
  if (!state.currentEvent) return;
  try {
    await Export.exportEventToExcel(
      state.currentEvent,
      state.attendees,
      state.churches,
      state.purchases,
      state.rooms,
      state.occupants
    );
    showToast('Excel export downloaded', 'success');
  } catch (e) {
    showToast('Export failed: ' + e.message, 'error');
  }
}

async function doExportCSV() {
  if (!state.currentEvent) return;
  Export.exportAttendeesCSV(state.currentEvent, state.attendees, state.churches);
  showToast('CSV export downloaded', 'success');
}

// ── Dark mode ─────────────────────────────────────────────────────────────────
async function applyDarkMode(on) {
  document.documentElement.classList.toggle('dark-theme', on);
  document.body.classList.toggle('dark-theme', on);
  localStorage.setItem('dark_mode', on ? '1' : '0');
  try { await DB.kvSet('dark_mode', on ? '1' : '0'); } catch { /* DB may not be ready */ }
}

// ── Bulk add attendees from church members ───────────────────────────────────────
let _bulkMembersByChurch = {};
let _bulkExistingMemberIds = new Set();
let _bulkToggles = {};

async function openBulkAddModal() {
  const allMembers = await DB.listAllMembers();
  _bulkMembersByChurch = {};
  allMembers.forEach(m => {
    if (!_bulkMembersByChurch[m.churchId]) _bulkMembersByChurch[m.churchId] = [];
    _bulkMembersByChurch[m.churchId].push(m);
  });
  const withMembers = state.churches.filter(c => (_bulkMembersByChurch[c.id] || []).length > 0);
  if (!withMembers.length) {
    showToast('No church members found. Add members to a church first.', 'info', 5000);
    return;
  }
  const existing = await DB.listAttendees(currentEventId());
  _bulkExistingMemberIds = new Set(existing.filter(a => a.memberId).map(a => a.memberId));
  const list = document.getElementById('bulk-church-list');
  list.innerHTML = withMembers.map(c => {
    const count = (_bulkMembersByChurch[c.id] || []).length;
    return `
      <label class="bulk-check-row">
        <input type="checkbox" class="bulk-church-check" data-church-id="${c.id}" />
        <span class="bulk-church-name">${c.name}</span>
        <span class="bulk-church-count">${count} member${count !== 1 ? 's' : ''}</span>
      </label>
    `;
  }).join('');
  _bulkToggles = {
    ticket: makeToggle(document.getElementById('bulk-ticket-paid'), false, () => {}),
    room:   makeToggle(document.getElementById('bulk-room-req'),    false, () => {}),
  };
  document.getElementById('bulk-select-all').checked = false;
  document.getElementById('btn-confirm-bulk-add').textContent = 'Add Attendees';
  updateBulkPreview();
  openModal('modal-bulk-attendees');
}

function getCheckedChurchIds() {
  return Array.from(document.querySelectorAll('.bulk-church-check:checked')).map(cb => cb.dataset.churchId);
}

function updateBulkPreview() {
  const selected = getCheckedChurchIds();
  let total = 0, alreadyIn = 0;
  selected.forEach(cid => {
    (_bulkMembersByChurch[cid] || []).forEach(m => {
      total++;
      if (_bulkExistingMemberIds.has(m.id)) alreadyIn++;
    });
  });
  const toAdd = total - alreadyIn;
  const el = document.getElementById('bulk-preview');
  if (el) el.textContent = selected.length === 0
    ? 'Select churches above'
    : `${toAdd} member${toAdd !== 1 ? 's' : ''} will be added${alreadyIn > 0 ? ` (${alreadyIn} already in event)` : ''}`;
  const btn = document.getElementById('btn-confirm-bulk-add');
  if (btn) btn.textContent = toAdd > 0 ? `Add ${toAdd} Attendee${toAdd !== 1 ? 's' : ''}` : 'No new attendees';
}

async function confirmBulkAdd() {
  const selected  = getCheckedChurchIds();
  const eventId   = currentEventId();
  const ticketPaid    = _bulkToggles.ticket?.get() || false;
  const roomRequested = _bulkToggles.room?.get()   || false;
  let added = 0;
  for (const cid of selected) {
    for (const m of (_bulkMembersByChurch[cid] || [])) {
      if (_bulkExistingMemberIds.has(m.id)) continue;
      await DB.saveAttendee({
        id: DB.newId(), eventId, memberId: m.id,
        firstName: m.firstName, lastName: m.lastName,
        email: m.email || null, phone: m.phone || null,
        churchId: m.churchId, ticketPaid, roomRequested,
        roomPaid: false, checkedIn: false,
      });
      added++;
    }
  }
  closeModal('modal-bulk-attendees');
  if (added > 0) {
    showToast(`${added} attendee${added !== 1 ? 's' : ''} added`, 'success');
    state.attendees = await DB.listAttendees(eventId);
    renderAttendeesTab();
    refreshStats();
  } else {
    showToast('No new attendees to add', 'info');
  }
}

// ── Barcode / ID scan check-in ────────────────────────────────────────────────
async function handleScanCheckin(query) {
  query = query.trim();
  if (!query) return;
  const norm = query.toLowerCase();

  // 1. Match existing attendee in this event by memberNumber, id, or full name
  let attendee = state.attendees.find(a =>
    (a.memberNumber && String(a.memberNumber) === query) ||
    a.id === query ||
    `${a.firstName} ${a.lastName}`.toLowerCase() === norm
  );

  if (attendee) {
    if (!attendee.checkedIn) {
      await DB.enqueuePatch('attendees', attendee.id, { checkedIn: true });
      attendee.checkedIn = true;
      renderAttendeesTab();
      await refreshStats();
      Sync.syncNow();
      showToast(`Checked in: ${attendee.firstName} ${attendee.lastName}`, 'success');
    } else {
      showToast(`${attendee.firstName} ${attendee.lastName} is already checked in`, 'info');
    }
    return;
  }

  // 2. Look up a member by memberNumber and add them to the event
  const member = await DB.getMemberByNumber(query);
  if (member) {
    const a = {
      id: DB.newId(), eventId: currentEventId(),
      memberId: member.id, memberNumber: member.memberNumber,
      firstName: member.firstName, lastName: member.lastName,
      email: member.email || null, phone: member.phone || null,
      churchId: member.churchId || null,
      ticketPaid: false, roomRequested: false, roomPaid: false, checkedIn: true,
      isPlaceholder: false,
    };
    await DB.saveAttendee(a);
    state.attendees = await DB.listAttendees(currentEventId());
    renderAttendeesTab();
    await refreshStats();
    Sync.syncNow();
    showToast(`Added and checked in: ${member.firstName} ${member.lastName}`, 'success');
    return;
  }

  showToast(`No match found for "${query}"`, 'error');
}

// ── Placeholder attendees ─────────────────────────────────────────────────────
let _placeholderToggles = {};

function openPlaceholderModal() {
  const sel = document.getElementById('placeholder-church');
  sel.innerHTML = '<option value="">-- No church --</option>' +
    state.churches.map(c => `<option value="${c.id}">${c.name}</option>`).join('');
  document.getElementById('placeholder-count').value = '1';
  _placeholderToggles = {
    ticket: makeToggle(document.getElementById('placeholder-toggle-ticket'), false, () => {}),
    room:   makeToggle(document.getElementById('placeholder-toggle-room'),   false, () => {}),
  };
  openModal('modal-placeholder');
}

async function confirmAddPlaceholders() {
  const count   = Math.max(1, Math.min(50, parseInt(document.getElementById('placeholder-count').value, 10) || 1));
  const churchId = document.getElementById('placeholder-church').value || null;
  const ticketPaid    = _placeholderToggles.ticket?.get() || false;
  const roomRequested = _placeholderToggles.room?.get()   || false;
  const church  = churchId ? state.churches.find(c => c.id === churchId) : null;
  const prefix  = church ? church.name : 'Placeholder';
  const existing = state.attendees.filter(a => a.isPlaceholder && a.churchId === (churchId || null));
  const startNum = existing.length + 1;

  for (let i = 0; i < count; i++) {
    await DB.saveAttendee({
      id: DB.newId(), eventId: currentEventId(),
      firstName: prefix, lastName: `#${startNum + i}`,
      churchId: churchId || null,
      ticketPaid, roomRequested, roomPaid: false, checkedIn: false,
      isPlaceholder: true,
    });
  }
  closeModal('modal-placeholder');
  showToast(`${count} placeholder${count !== 1 ? 's' : ''} added`, 'success');
  state.attendees = await DB.listAttendees(currentEventId());
  renderAttendeesTab();
  refreshStats();
}

// ── Export members CSV ────────────────────────────────────────────────────────
async function exportMembersCSV() {
  const allMembers  = await DB.listAllMembers();
  if (!allMembers.length) { showToast('No members to export', 'info'); return; }
  const churches = state.churches.length ? state.churches : await DB.listChurches();
  const churchMap = Object.fromEntries(churches.map(c => [c.id, c.name]));
  const header = ['MemberNumber', 'FirstName', 'LastName', 'Email', 'Phone', 'Church'];
  const rows = allMembers.map(m => [
    m.memberNumber || '', m.firstName || '', m.lastName || '',
    m.email || '', m.phone || '', churchMap[m.churchId] || '',
  ]);
  const csv = [header, ...rows].map(r =>
    r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')
  ).join('\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url; a.download = 'members.csv'; a.click();
  URL.revokeObjectURL(url);
  showToast('Members CSV downloaded', 'success');
}

// ── Event delegation ──────────────────────────────────────────────────────────
function delegate(root, attr, map) {
  root.addEventListener('click', async (e) => {
    const btn = e.target.closest(`[${attr}]`);
    if (!btn) return;
    const action = btn.getAttribute(attr);
    if (map[action]) map[action](btn);
  });
}

// ── Wire up all interactions ──────────────────────────────────────────────────
function wireEvents() {
  // Sidebar nav
  document.querySelectorAll('.nav-item[data-screen]').forEach(el => {
    el.addEventListener('click', () => navigate(el.dataset.screen));
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') navigate(el.dataset.screen); });
  });

  // Breadcrumb back links
  document.getElementById('breadcrumb').addEventListener('click', (e) => {
    const link = e.target.closest('.crumb-link');
    if (link?.dataset.nav) navigate(link.dataset.nav);
  });

  // Generic modal close buttons (data-close attribute)
  document.querySelectorAll('[data-close]').forEach(btn => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });
  // Close on backdrop click
  document.querySelectorAll('.modal-backdrop').forEach(bd => {
    bd.addEventListener('mousedown', (e) => { if (e.target === bd) closeModal(bd.id); });
  });

  // ── Events screen ──
  document.getElementById('btn-new-event').addEventListener('click', openNewEventModal);
  document.getElementById('btn-new-event-empty')?.addEventListener('click', openNewEventModal);
  document.getElementById('events-search').addEventListener('input', renderEventList);
  document.getElementById('btn-save-event').addEventListener('click', saveEvent);

  delegate(document.getElementById('events-list'), 'data-action', {
    'open-event': btn => {
      const ev = state.events.find(x => x.id === btn.dataset.id);
      if (ev) navigate('event-dashboard', ev);
    },
    'edit-event': btn => {
      const ev = state.events.find(x => x.id === btn.dataset.id);
      if (ev) openEditEventModal(ev);
    },
    'delete-event': btn => deleteEvent(btn.dataset.id),
    'clone-event':  btn => {
      const ev = state.events.find(x => x.id === btn.dataset.id);
      if (ev) openCloneEventModal(ev);
    },
    'upload-event': btn => promoteEventToServer(btn.dataset.id),
  });

  // ── Refresh server events ──
  document.getElementById('btn-refresh-events')?.addEventListener('click', pullServerEvents);

  // ── Clone event modal ──
  document.getElementById('btn-confirm-clone-event').addEventListener('click', confirmCloneEvent);

  // ── Dashboard tabs ──
  document.querySelectorAll('.tab-btn[data-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById('tab-' + btn.dataset.tab)?.classList.add('active');
    });
  });

  // ── Attendees ──
  document.getElementById('btn-add-attendee-empty')?.addEventListener('click', openNewAttendeeModal);
  document.getElementById('attendees-search').addEventListener('input', renderAttendeesTab);
  document.getElementById('attendees-church-filter').addEventListener('change', renderAttendeesTab);
  document.getElementById('btn-save-attendee').addEventListener('click', saveAttendee);

  delegate(document.getElementById('attendees-tbody'), 'data-action', {
    'checkin':             btn => toggleCheckin(btn.dataset.id),
    'toggle-ticket':       btn => toggleAttendeePaid(btn.dataset.id, 'ticketPaid'),
    'toggle-room-paid':    btn => toggleAttendeePaid(btn.dataset.id, 'roomPaid'),
    'toggle-room-req':     btn => toggleAttendeePaid(btn.dataset.id, 'roomRequested'),
    'edit-attendee':    btn => {
      const a = state.attendees.find(x => x.id === btn.dataset.id);
      if (a) openEditAttendeeModal(a);
    },
    'delete-attendee':  btn => deleteAttendee(btn.dataset.id),
    'assign-room':      btn => openRoomAssignModal(btn.dataset.id),
    'add-purchase-for': btn => openNewPurchaseModal(btn.dataset.id),
  });

  // ── Rooms ──
  document.getElementById('btn-add-room').addEventListener('click', openNewRoomModal);
  document.getElementById('btn-add-room-empty')?.addEventListener('click', openNewRoomModal);
  document.getElementById('btn-save-room').addEventListener('click', saveRoom);
  document.getElementById('btn-confirm-room-assign').addEventListener('click', confirmRoomAssign);

  delegate(document.getElementById('rooms-grid'), 'data-action', {
    'edit-room':   btn => {
      const r = state.rooms.find(x => x.id === btn.dataset.id);
      if (r) openEditRoomModal(r);
    },
    'delete-room': btn => deleteRoom(btn.dataset.id),
  });

  // ── Purchases ──
  document.getElementById('btn-add-purchase').addEventListener('click', () => openNewPurchaseModal(null));
  document.getElementById('btn-save-purchase').addEventListener('click', savePurchase);
  document.getElementById('btn-manage-prefab').addEventListener('click', async () => {
    state.prefabItems = await DB.listPrefabItems(currentEventId());
    await renderPrefabTable();
    openModal('modal-prefab');
  });

  delegate(document.getElementById('purchases-tbody'), 'data-action', {
    'toggle-group': btn => {
      const id = btn.dataset.id;
      _collapsedPurchaseGroups.has(id) ? _collapsedPurchaseGroups.delete(id) : _collapsedPurchaseGroups.add(id);
      renderPurchasesTab();
    },
    'toggle-ticket':    btn => toggleAttendeePaid(btn.dataset.id, 'ticketPaid'),
    'toggle-room-paid': btn => toggleAttendeePaid(btn.dataset.id, 'roomPaid'),
    'add-purchase-for':      btn => openNewPurchaseModal(btn.dataset.id),
    'add-purchase-general':  ()  => openNewPurchaseModal(null),
    'edit-purchase':   btn => {
      const p = state.purchases.find(x => x.id === btn.dataset.id);
      if (p) openEditPurchaseModal(p);
    },
    'delete-purchase': btn => deletePurchase(btn.dataset.id),
    'toggle-purchase-paid': btn => togglePurchasePaid(btn.dataset.id),
  });

  // Prefab picker inside purchase modal
  document.getElementById('prefab-picker').addEventListener('click', (e) => {
    const chip = e.target.closest('.prefab-chip');
    if (!chip) return;
    document.getElementById('purchase-item').value   = chip.dataset.name;
    document.getElementById('purchase-amount').value = chip.dataset.price;
  });

  // ── Prefab manager ──
  document.getElementById('btn-add-prefab-item').addEventListener('click', openNewPrefabModal);
  document.getElementById('btn-save-prefab-item').addEventListener('click', savePrefabItem);

  delegate(document.getElementById('prefab-tbody'), 'data-action', {
    'edit-prefab':   btn => {
      const item = state.prefabItems.find(x => x.id === btn.dataset.id);
      if (item) openEditPrefabModal(item);
    },
    'delete-prefab': btn => deletePrefabItem(btn.dataset.id),
  });

  // ── Export ──
  document.getElementById('btn-export-excel').addEventListener('click', doExportExcel);
  document.getElementById('btn-export-csv').addEventListener('click', doExportCSV);
  document.getElementById('btn-export-members-csv')?.addEventListener('click', exportMembersCSV);

  // ── Scan check-in ──
  document.getElementById('checkin-scan')?.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    const val = e.target.value.trim();
    e.target.value = '';
    await handleScanCheckin(val);
  });

  // ── Churches screen ──
  document.getElementById('btn-new-church').addEventListener('click', openNewChurchModal);
  document.getElementById('btn-new-church-empty')?.addEventListener('click', openNewChurchModal);
  document.getElementById('churches-search').addEventListener('input', renderChurches);
  document.getElementById('btn-save-church').addEventListener('click', saveChurch);

  delegate(document.getElementById('churches-tbody'), 'data-action', {
    'manage-members': btn => openMembersModal(btn.dataset.id),
    'edit-church':   btn => {
      const c = state.churches.find(x => x.id === btn.dataset.id);
      if (c) openEditChurchModal(c);
    },
    'delete-church': btn => deleteChurch(btn.dataset.id),
  });

  // ── Members modal ──
  document.getElementById('btn-toggle-add-member').addEventListener('click', () => {
    const form = document.getElementById('member-add-form');
    if (form.classList.contains('hidden')) {
      closeMemberAddForm();
      form.classList.remove('hidden');
      document.getElementById('member-first').focus();
    } else {
      closeMemberAddForm();
    }
  });
  document.getElementById('btn-cancel-add-member').addEventListener('click', closeMemberAddForm);
  document.getElementById('btn-save-member').addEventListener('click', saveMemberFromModal);
  document.getElementById('members-search').addEventListener('input', e => renderMemberList(e.target.value));
  delegate(document.getElementById('member-list'), 'data-action', {
    'edit-member':   btn => editMemberInModal(btn.dataset.id),
    'delete-member': btn => deleteMemberFromModal(btn.dataset.id),
  });

  // ── Attendee modal tabs ──
  document.getElementById('btn-add-attendee').addEventListener('click', openNewAttendeeModal);
  document.getElementById('modal-attendee').addEventListener('click', e => {
    const tab = e.target.closest('[data-atab]');
    if (tab) {
      switchAttendeeTab(tab.dataset.atab);
      if (tab.dataset.atab === 'from-members') {
        state._allMembers = null; // always refresh list
        renderAttendeeFromMembersList(document.getElementById('attendee-member-search').value);
      }
      return;
    }
    const sel = e.target.closest('[data-action="select-member"]');
    if (sel) selectMemberForAttendee(sel.dataset.memberId);
  });
  document.getElementById('attendee-member-search').addEventListener('input', e => renderAttendeeFromMembersList(e.target.value));

  document.getElementById('btn-sync-members').addEventListener('click', async () => {
    const btn = document.getElementById('btn-sync-members');
    btn.disabled = true;
    btn.textContent = 'Syncing...';
    try {
      const changed = await Sync.pullGlobalStores();
      state.churches    = await DB.listChurches();
      state._allMembers = null; // bust cache so list re-fetches
      await renderAttendeeFromMembersList(document.getElementById('attendee-member-search').value);
      showToast(changed ? 'Members updated' : 'Already up to date');
    } catch (e) {
      showToast('Sync failed: ' + e.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sync';
    }
  });

  // ── Bulk add ──
  document.getElementById('btn-add-by-church').addEventListener('click', openBulkAddModal);
  document.getElementById('bulk-church-list').addEventListener('change', e => {
    if (e.target.classList.contains('bulk-church-check')) updateBulkPreview();
  });
  document.getElementById('bulk-select-all').addEventListener('change', e => {
    document.querySelectorAll('.bulk-church-check').forEach(cb => { cb.checked = e.target.checked; });
    updateBulkPreview();
  });
  document.getElementById('btn-confirm-bulk-add').addEventListener('click', confirmBulkAdd);

  // ── Placeholders ──
  document.getElementById('btn-add-placeholders')?.addEventListener('click', openPlaceholderModal);
  document.getElementById('btn-confirm-placeholders')?.addEventListener('click', confirmAddPlaceholders);

  // ── Export members ──
  document.getElementById('btn-export-members-modal')?.addEventListener('click', exportMembersCSV);

  // ── Settings ──
  document.getElementById('btn-sign-in').addEventListener('click', async () => {
    const server = await getServerUrl();
    showAuthScreen(server, null);
  });

  document.getElementById('btn-sync-now').addEventListener('click', async () => {
    try { await Sync.syncNow(); showToast('Sync complete', 'success'); }
    catch (e) { showToast('Sync failed: ' + e.message, 'error'); }
  });

  document.getElementById('btn-sign-out').addEventListener('click', async () => {
    const ok = await confirmDialog('Sign out? You will need to sign in again.', { dangerous: true });
    if (!ok) return;
    await clearToken();
    showToast('Signed out', 'info');
    setTimeout(() => location.reload(), 800);
  });

  document.getElementById('toggle-dark-mode').addEventListener('click', () => {
    const on = !document.body.classList.contains('dark-theme');
    applyDarkMode(on);
  });

  document.getElementById('btn-clear-data').addEventListener('click', async () => {
    const ok = await confirmDialog('Clear ALL local data? This cannot be undone.', { dangerous: true });
    if (!ok) return;
    indexedDB.deleteDatabase('liturgia-ledger');
    showToast('Local data cleared. Reload to start fresh.', 'info', 5000);
  });

}

// ── Sync status pill ──────────────────────────────────────────────────────────
function wireSyncPill() {
  Sync.onSyncStatusChange((status, count) => updateSyncPill(status, count));
}

// ── Auth screen controller ────────────────────────────────────────────────────
let _authResolve = null;

function showAuthScreen(server, prefillEmail) {
  const screen = document.getElementById('auth-screen');
  screen.classList.remove('hidden');

  // Reset status text and steps
  document.getElementById('auth-status-top').textContent = 'Sign in to continue';
  document.getElementById('auth-step-email').classList.remove('hidden');
  document.getElementById('auth-step-waiting').classList.add('hidden');
  document.getElementById('auth-error').classList.add('hidden');
  document.getElementById('auth-error').textContent = '';
  if (prefillEmail) document.getElementById('auth-email').value = prefillEmail;

  // Show worship hint if no worship token was found
  document.getElementById('auth-worship-hint').classList.remove('hidden');

  // Return a promise that resolves when auth succeeds
  return new Promise((resolve) => { _authResolve = resolve; });
}

function dismissAuthScreen(token, server) {
  document.getElementById('auth-screen').classList.add('hidden');
  if (_authResolve) { _authResolve({ token, server }); _authResolve = null; }
}

function wireAuthScreen() {
  let _currentServer = '';

  async function resolveServer() {
    _currentServer = await getServerUrl();
    return _currentServer;
  }

  // Send magic link
  document.getElementById('btn-send-magic').addEventListener('click', async () => {
    const email = document.getElementById('auth-email').value.trim();
    if (!email) {
      showAuthError('Please enter your email address.');
      return;
    }
    const server = await resolveServer();
    setAuthLoading(true);
    try {
      const result = await requestMagicLink(email, server);
      if (result.ok) {
        // Transition to waiting step
        document.getElementById('auth-step-email').classList.add('hidden');
        document.getElementById('auth-step-waiting').classList.remove('hidden');
        document.getElementById('auth-waiting-email').textContent = email;
        // Listen for deep-link token arriving
        waitForDeepLinkToken().then(token => onTokenReceived(token, server));
      } else {
        showAuthError('Could not send magic link. Check the server URL in Settings or try pasting a token below.');
      }
    } catch {
      showAuthError('Network error. Try pasting a token manually below.');
    } finally {
      setAuthLoading(false);
    }
  });

  // Resend
  document.getElementById('btn-resend-magic').addEventListener('click', () => {
    document.getElementById('auth-step-email').classList.remove('hidden');
    document.getElementById('auth-step-waiting').classList.add('hidden');
  });

  // Manual token verify
  document.getElementById('btn-verify-token').addEventListener('click', async () => {
    const token  = document.getElementById('auth-token-input').value.trim();
    const server = await resolveServer();
    if (!token) { showAuthError('Please paste a token.'); return; }
    setAuthLoading(true);
    try {
      const status = await validateManualToken(token, server);
      if (status) {
        await onTokenReceived(token, server);
      } else {
        showAuthError('Token is invalid or expired.');
      }
    } catch {
      showAuthError('Could not verify token.');
    } finally {
      setAuthLoading(false);
    }
  });

  // Enter key on token input
  document.getElementById('auth-token-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') document.getElementById('btn-verify-token').click();
  });
  document.getElementById('auth-email').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') document.getElementById('btn-send-magic').click();
  });
}

async function onTokenReceived(token, server) {
  await storeToken(token, server);
  Sync.configureSync(server, token);
  Sync.startAutoSync(60000);
  dismissAuthScreen(token, server);
  showToast('Signed in', 'success');
}

function showAuthError(msg) {
  const el = document.getElementById('auth-error');
  el.textContent = msg;
  el.classList.remove('hidden');
}

function setAuthLoading(on) {
  document.getElementById('btn-send-magic').disabled    = on;
  document.getElementById('btn-verify-token').disabled  = on;
}

// ── Bootstrap ────────────────────────────────────────────────────────────────
async function init() {
  // Apply dark mode instantly from localStorage — no DB wait needed
  // The <head> inline script already sets html.dark-theme; mirror it to body
  if (localStorage.getItem('dark_mode') === '1') {
    document.documentElement.classList.add('dark-theme');
    document.body.classList.add('dark-theme');
  }

  // Wire all UI immediately so buttons work regardless of DB state
  wireSyncPill();
  wireEvents();
  wireAuthScreen();

  // Wire deep-link token handler (for re-auth from magic link)
  window.ledgerBridge?.onDeepLinkToken?.(async ({ token }) => {
    const server = await getServerUrl();
    await onTokenReceived(token, server);
  });

  // Open IndexedDB with retry — non-fatal if it fails
  try {
    await DB.openDB();
    // Sync dark mode pref from DB (may differ if changed from another install)
    const dm = await DB.kvGet('dark_mode');
    if (dm !== null) {
      document.body.classList.toggle('dark-theme', dm === '1');
      localStorage.setItem('dark_mode', dm);
    }
  } catch (err) {
    console.error('IndexedDB unavailable:', err);
    showToast('Local storage unavailable — data will not persist this session.', 'error', 8000);
  }

  // Load churches globally (needed by attendee forms everywhere)
  try { state.churches = await DB.listChurches(); } catch { state.churches = []; }

  // ── LOCAL FIRST: go straight to the app — no auth required ──────────────────
  navigate('events');
  window.ledgerBridge?.splashDone?.();

  // Auth in background — only needed for optional cloud sync
  _tryAuthSilently();
}

/**
 * Silently attempt to find a stored or worship-inherited token.
 * If found, configure sync.  Never blocks the UI or shows a login screen.
 */
async function _tryAuthSilently() {
  try {
    const authResult = await ensureAuth({
      onProgress: () => {},  // no UI progress; this runs after app is already visible
      onNeedLogin: () => {},  // do not show login screen automatically
    });
    if (!authResult?.token) return;
    // Seed dark mode from worship on first run
    if (authResult.fromWorship && authResult.darkTheme && localStorage.getItem('dark_mode') === null) {
      await applyDarkMode(true);
    }
    Sync.configureSync(authResult.server, authResult.token);
    Sync.startAutoSync(60000);
  } catch (err) {
    console.error('Background auth failed:', err);
  }
}

init().catch(err => {
  console.error('Ledger init failed:', err);
  window.ledgerBridge?.splashDone?.(); // ensure splash closes even on crash
  try { navigate('events'); } catch { /* ignore */ }
});

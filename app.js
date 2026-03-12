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
const SCREENS = {
  events:          document.getElementById('screen-events'),
  'event-dashboard': document.getElementById('screen-event-dashboard'),
  churches:        document.getElementById('screen-churches'),
  settings:        document.getElementById('screen-settings'),
};

function navigate(screenId, ctx) {
  for (const [id, el] of Object.entries(SCREENS)) el.classList.toggle('active', id === screenId);
  setNavActive(screenId === 'event-dashboard' ? 'events' : screenId);
  updateBreadcrumb(screenId, ctx);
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
  list.innerHTML = filtered.map(ev => `
    <div class="event-card" data-id="${ev.id}">
      <div class="event-card-name">${ev.name}</div>
      <div class="event-card-meta">
        ${ev.location ? `<span>${ev.location}</span>` : ''}
        ${ev.startDate ? `<span>${fmtDateRange(ev.startDate, ev.endDate)}</span>` : ''}
      </div>
      <div class="event-card-actions">
        <button class="btn btn-sm ghost" data-action="edit-event" data-id="${ev.id}">Edit</button>
        <button class="btn btn-sm danger" data-action="delete-event" data-id="${ev.id}">Delete</button>
        <button class="btn btn-sm primary" data-action="open-event" data-id="${ev.id}">Open</button>
      </div>
    </div>
  `).join('');
}

// ── SCREEN: Dashboard ─────────────────────────────────────────────────────────
async function renderDashboard(ev) {
  state.currentEvent = ev;
  await loadEventData(ev.id);
  await refreshStats();
  renderAttendeesTab();
  renderRoomsTab();
  renderPurchasesTab();
}

// ── Tab: Attendees ────────────────────────────────────────────────────────────
function getAttendeeChurch(a) {
  return state.churches.find(c => c.id === a.churchId)?.name || '';
}

function renderAttendeesTab() {
  const q = document.getElementById('attendees-search')?.value || '';
  const churchFilter = document.getElementById('attendees-church-filter')?.value || '';
  let list = filterList(state.attendees, q, ['firstName', 'lastName', 'email']);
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
    <tr data-attendee-id="${a.id}">
      <td>${a.firstName} ${a.lastName}</td>
      <td>${getAttendeeChurch(a)}</td>
      <td>${paidBadge(a.ticketPaid)}</td>
      <td>${roomBadge(a.roomRequested, a.roomPaid)}</td>
      <td>${a.roomRequested ? paidBadge(a.roomPaid) : badge('N/A', 'grey')}</td>
      <td>${checkedInBadge(a.checkedIn)}</td>
      <td class="row-actions">
        <button class="btn btn-sm ghost" data-action="checkin" data-id="${a.id}" title="${a.checkedIn ? 'Undo check-in' : 'Check in'}">${a.checkedIn ? 'Undo' : 'Check In'}</button>
        <button class="btn btn-sm ghost" data-action="assign-room" data-id="${a.id}" title="Assign room">Room</button>
        <button class="btn btn-sm ghost" data-action="add-purchase-for" data-id="${a.id}" title="Add purchase">Purchase</button>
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

function renderPurchasesTab() {
  const tbody = document.getElementById('purchases-tbody');
  const empty = document.getElementById('purchases-empty');
  if (!tbody) return;
  if (!state.purchases.length) {
    tbody.innerHTML = '';
    empty?.classList.remove('hidden');
    return;
  }
  empty?.classList.add('hidden');
  tbody.innerHTML = state.purchases.map(p => `
    <tr>
      <td>${p.attendeeId ? getAttendeeName(p.attendeeId) : badge('Event', 'blue')}</td>
      <td>${p.item || ''}</td>
      <td>${fmtCurrency(p.amount)}</td>
      <td>${fmtDate(p.date)}</td>
      <td class="row-actions">
        <button class="btn btn-sm ghost" data-action="edit-purchase" data-id="${p.id}">Edit</button>
        <button class="btn btn-sm danger" data-action="delete-purchase" data-id="${p.id}">Delete</button>
      </td>
    </tr>
  `).join('');
}

// ── SCREEN: Churches ──────────────────────────────────────────────────────────
async function renderChurches() {
  state.churches = await DB.listChurches();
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
      <td>–</td>
      <td class="row-actions">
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
  renderChurches();
}

async function deleteChurch(id) {
  const ok = await confirmDialog('Delete this church?', { dangerous: true });
  if (!ok) return;
  await DB.deleteChurch(id);
  showToast('Church deleted');
  renderChurches();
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
  document.getElementById('attendee-id').value        = '';
  document.getElementById('attendee-first').value     = '';
  document.getElementById('attendee-last').value      = '';
  document.getElementById('attendee-email').value     = '';
  document.getElementById('attendee-phone').value     = '';
  document.getElementById('attendee-notes').value     = '';
  populateChurchSelect('attendee-church', null);
  _attendeeModalToggles = {
    ticket:   makeToggle(document.getElementById('attendee-toggle-ticket'),    false, () => {}),
    room:     makeToggle(document.getElementById('attendee-toggle-room'),      false, () => {}),
    roomPaid: makeToggle(document.getElementById('attendee-toggle-room-paid'), false, () => {}),
    checkedIn:makeToggle(document.getElementById('attendee-toggle-checkedin'), false, () => {}),
  };
  openModal('modal-attendee');
}

function openEditAttendeeModal(a) {
  document.getElementById('modal-attendee-title').textContent = 'Edit Attendee';
  document.getElementById('attendee-id').value        = a.id;
  document.getElementById('attendee-first').value     = a.firstName || '';
  document.getElementById('attendee-last').value      = a.lastName || '';
  document.getElementById('attendee-email').value     = a.email || '';
  document.getElementById('attendee-phone').value     = a.phone || '';
  document.getElementById('attendee-notes').value     = a.notes || '';
  populateChurchSelect('attendee-church', a.churchId);
  _attendeeModalToggles = {
    ticket:   makeToggle(document.getElementById('attendee-toggle-ticket'),    !!a.ticketPaid,    () => {}),
    room:     makeToggle(document.getElementById('attendee-toggle-room'),      !!a.roomRequested, () => {}),
    roomPaid: makeToggle(document.getElementById('attendee-toggle-room-paid'), !!a.roomPaid,      () => {}),
    checkedIn:makeToggle(document.getElementById('attendee-toggle-checkedin'), !!a.checkedIn,     () => {}),
  };
  openModal('modal-attendee');
}

async function saveAttendee() {
  const first = document.getElementById('attendee-first').value.trim();
  const last  = document.getElementById('attendee-last').value.trim();
  if (!first || !last) { showToast('First and last name are required', 'error'); return; }
  const a = {
    id:           document.getElementById('attendee-id').value || DB.newId(),
    eventId:      currentEventId(),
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
  };
  await DB.saveAttendee(a);
  closeModal('modal-attendee');
  showToast('Attendee saved', 'success');
  state.attendees = await DB.listAttendees(currentEventId());
  renderAttendeesTab();
  refreshStats();
}

async function deleteAttendee(id) {
  const ok = await confirmDialog('Remove this attendee?', { dangerous: true });
  if (!ok) return;
  await DB.deleteAttendee(id);
  state.attendees = await DB.listAttendees(currentEventId());
  renderAttendeesTab();
  refreshStats();
  showToast('Attendee removed');
}

async function toggleCheckin(id) {
  const a = state.attendees.find(x => x.id === id);
  if (!a) return;
  await DB.saveAttendee({ ...a, checkedIn: !a.checkedIn });
  state.attendees = await DB.listAttendees(currentEventId());
  renderAttendeesTab();
  refreshStats();
}

// ── Room CRUD ─────────────────────────────────────────────────────────────────
function openNewRoomModal() {
  document.getElementById('modal-room-title').textContent = 'Add Room';
  document.getElementById('room-id').value       = '';
  document.getElementById('room-name').value     = '';
  document.getElementById('room-capacity').value = '';
  document.getElementById('room-type').value     = '';
  document.getElementById('room-notes').value    = '';
  openModal('modal-room');
}

function openEditRoomModal(r) {
  document.getElementById('modal-room-title').textContent = 'Edit Room';
  document.getElementById('room-id').value       = r.id;
  document.getElementById('room-name').value     = r.name || '';
  document.getElementById('room-capacity').value = r.capacity || '';
  document.getElementById('room-type').value     = r.type || '';
  document.getElementById('room-notes').value    = r.notes || '';
  openModal('modal-room');
}

async function saveRoom() {
  const name = document.getElementById('room-name').value.trim();
  if (!name) { showToast('Room name is required', 'error'); return; }
  const r = {
    id:       document.getElementById('room-id').value || DB.newId(),
    eventId:  currentEventId(),
    name,
    capacity: parseInt(document.getElementById('room-capacity').value) || null,
    type:     document.getElementById('room-type').value.trim() || null,
    notes:    document.getElementById('room-notes').value.trim() || null,
  };
  await DB.saveRoom(r);
  closeModal('modal-room');
  showToast('Room saved', 'success');
  state.rooms = await DB.listRooms(currentEventId());
  renderRoomsTab();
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

function openNewPurchaseModal(attendeeId) {
  document.getElementById('modal-purchase-title').textContent = 'Add Purchase';
  document.getElementById('purchase-id').value     = '';
  document.getElementById('purchase-item').value   = '';
  document.getElementById('purchase-amount').value = '';
  document.getElementById('purchase-date').value   = new Date().toISOString().slice(0, 10);
  document.getElementById('purchase-notes').value  = '';
  populateAttendeeSelect('purchase-attendee', attendeeId || null);
  populatePrefabPicker();
  openModal('modal-purchase');
}

function openEditPurchaseModal(p) {
  document.getElementById('modal-purchase-title').textContent = 'Edit Purchase';
  document.getElementById('purchase-id').value     = p.id;
  document.getElementById('purchase-item').value   = p.item || '';
  document.getElementById('purchase-amount').value = p.amount != null ? p.amount : '';
  document.getElementById('purchase-date').value   = p.date || '';
  document.getElementById('purchase-notes').value  = p.notes || '';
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
    date:       document.getElementById('purchase-date').value || null,
    notes:      document.getElementById('purchase-notes').value.trim() || null,
  };
  await DB.savePurchase(p);
  closeModal('modal-purchase');
  showToast('Purchase saved', 'success');
  state.purchases = await DB.listPurchases(currentEventId());
  renderPurchasesTab();
  refreshStats();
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
  document.body.classList.toggle('dark-theme', on);
  await DB.kvSet('dark_mode', on ? '1' : '0');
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
  });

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
  document.getElementById('btn-add-attendee').addEventListener('click', openNewAttendeeModal);
  document.getElementById('btn-add-attendee-empty')?.addEventListener('click', openNewAttendeeModal);
  document.getElementById('attendees-search').addEventListener('input', renderAttendeesTab);
  document.getElementById('attendees-church-filter').addEventListener('change', renderAttendeesTab);
  document.getElementById('btn-save-attendee').addEventListener('click', saveAttendee);

  delegate(document.getElementById('attendees-tbody'), 'data-action', {
    'checkin':          btn => toggleCheckin(btn.dataset.id),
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
    'edit-purchase':   btn => {
      const p = state.purchases.find(x => x.id === btn.dataset.id);
      if (p) openEditPurchaseModal(p);
    },
    'delete-purchase': btn => deletePurchase(btn.dataset.id),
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

  // ── Churches screen ──
  document.getElementById('btn-new-church').addEventListener('click', openNewChurchModal);
  document.getElementById('btn-new-church-empty')?.addEventListener('click', openNewChurchModal);
  document.getElementById('churches-search').addEventListener('input', renderChurches);
  document.getElementById('btn-save-church').addEventListener('click', saveChurch);

  delegate(document.getElementById('churches-tbody'), 'data-action', {
    'edit-church':   btn => {
      const c = state.churches.find(x => x.id === btn.dataset.id);
      if (c) openEditChurchModal(c);
    },
    'delete-church': btn => deleteChurch(btn.dataset.id),
  });

  // ── Settings ──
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

  // Reset to email step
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
  await DB.openDB();

  // Dark mode first (before any UI renders)
  const dm = await DB.kvGet('dark_mode');
  if (dm === '1') document.body.classList.add('dark-theme');

  wireSyncPill();
  wireEvents();
  wireAuthScreen();

  // Wire deep-link token handler (for re-auth after expiry)
  window.ledgerBridge?.onDeepLinkToken?.(async ({ token }) => {
    const server = await getServerUrl();
    await onTokenReceived(token, server);
  });

  // Auth check: own token → worship token → show login
  const authResult = await ensureAuth({
    onProgress: (msg) => {
      document.getElementById('auth-status-top').textContent = msg;
      document.getElementById('auth-screen').classList.remove('hidden');
    },
    onNeedLogin: (server, prefillEmail) => {
      // Will be resolved when wireAuthScreen completes login
    },
  });

  if (!authResult) {
    // No stored/worship token — show login screen and wait
    const server = await getServerUrl();
    const { token: newToken, server: newServer } = await showAuthScreen(server, null);
    Sync.configureSync(newServer, newToken);
    Sync.startAutoSync(60000);
  } else {
    // Dismiss any progress overlay, configure sync
    document.getElementById('auth-screen').classList.add('hidden');
    Sync.configureSync(authResult.server, authResult.token);
    Sync.startAutoSync(60000);
    if (authResult.fromWorship) {
      showToast('Signed in via Liturgia', 'success');
    }
  }

  // Load churches globally (needed by attendee forms everywhere)
  state.churches = await DB.listChurches();

  navigate('events');
}

init().catch(err => {
  console.error('Ledger init failed:', err);
});

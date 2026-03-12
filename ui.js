/**
 * Liturgia Ledger — UI Helpers
 */

// ── Toast ─────────────────────────────────────────────────────────────────────

let _toastContainer = null;
function getToastContainer() {
  if (!_toastContainer) {
    _toastContainer = document.getElementById('toast-container');
  }
  return _toastContainer;
}

export function showToast(message, type = 'info', duration = 3000) {
  const c = getToastContainer();
  if (!c) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  c.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(10px)';
    el.style.transition = 'opacity 0.25s, transform 0.25s';
    setTimeout(() => c.contains(el) && c.removeChild(el), 280);
  }, duration);
}

// ── Modal ─────────────────────────────────────────────────────────────────────

export function showModal(title, bodyHTML, { wide = false, narrow = false, onConfirm, confirmLabel = 'Save', confirmClass = 'primary', cancelLabel = 'Cancel', hideFooter = false } = {}) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';

    const sizeClass = wide ? 'wide' : narrow ? 'narrow' : '';
    backdrop.innerHTML = `
      <div class="modal ${sizeClass}" role="dialog" aria-modal="true">
        <div class="modal-header">
          <div class="modal-title">${title}</div>
          <button class="modal-close" aria-label="Close">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><line x1="2" y1="2" x2="14" y2="14" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><line x1="14" y1="2" x2="2" y2="14" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
          </button>
        </div>
        <div class="modal-body">${bodyHTML}</div>
        ${hideFooter ? '' : `
        <div class="modal-footer">
          <button class="btn btn-cancel">${cancelLabel}</button>
          <button class="btn ${confirmClass} btn-confirm">${confirmLabel}</button>
        </div>`}
      </div>
    `;

    const close = (result) => {
      backdrop.remove();
      resolve(result);
    };

    backdrop.querySelector('.modal-close').addEventListener('click', () => close(null));
    backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop) close(null); });
    backdrop.querySelector('.btn-cancel')?.addEventListener('click', () => close(null));
    backdrop.querySelector('.btn-confirm')?.addEventListener('click', () => {
      const result = onConfirm ? onConfirm(backdrop.querySelector('.modal-body')) : true;
      if (result !== false) close(result);
    });
    document.addEventListener('keydown', function esc(e) {
      if (e.key === 'Escape') { close(null); document.removeEventListener('keydown', esc); }
    });

    document.body.appendChild(backdrop);
    // Focus first input if any
    setTimeout(() => backdrop.querySelector('input, select, textarea')?.focus(), 50);
  });
}

export function confirmDialog(message, { dangerous = false } = {}) {
  return showModal('Confirm', `<p>${message}</p>`, {
    narrow: true,
    confirmLabel: dangerous ? 'Delete' : 'OK',
    confirmClass: dangerous ? 'danger' : 'primary',
    onConfirm: () => true,
  });
}

// ── Toggle ────────────────────────────────────────────────────────────────────

export function makeToggle(el, initialValue, onChange) {
  let val = !!initialValue;
  const update = () => { el.classList.toggle('on', val); };
  update();
  el.addEventListener('click', () => {
    val = !val;
    update();
    onChange(val);
  });
  return { get: () => val, set: (v) => { val = !!v; update(); } };
}

// ── Render badge ──────────────────────────────────────────────────────────────

export function badge(text, color) {
  return `<span class="badge ${color}">${text}</span>`;
}

export function checkedInBadge(v) {
  return v ? badge('Checked In', 'green') : badge('Not In', 'grey');
}

export function paidBadge(v) {
  return v ? badge('Paid', 'green') : badge('Unpaid', 'yellow');
}

export function roomBadge(requested, paid) {
  if (!requested) return badge('No Room', 'grey');
  return paid ? badge('Room Paid', 'green') : badge('Room Pending', 'yellow');
}

// ── Screen router ─────────────────────────────────────────────────────────────

const _screens = {};
let _activeScreen = null;

export function registerScreen(id, el) { _screens[id] = el; }

export function showScreen(id, ctx) {
  for (const [k, el] of Object.entries(_screens)) {
    el.classList.toggle('active', k === id);
  }
  _activeScreen = id;
  window.dispatchEvent(new CustomEvent('ledger:screen', { detail: { id, ctx } }));
}

export function activeScreen() { return _activeScreen; }

// ── Navigation highlight ──────────────────────────────────────────────────────

export function setNavActive(screenId) {
  document.querySelectorAll('.nav-item').forEach(el => {
    el.classList.toggle('active', el.dataset.screen === screenId);
  });
}

// ── Format helpers ────────────────────────────────────────────────────────────

export function fmtCurrency(n) {
  return '$' + Number(n || 0).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function fmtDate(iso) {
  if (!iso) return '';
  try { return new Date(iso).toLocaleDateString(); } catch { return iso; }
}

export function fmtDateRange(start, end) {
  if (!start) return '';
  const s = fmtDate(start);
  const e = end && end !== start ? fmtDate(end) : null;
  return e ? `${s} – ${e}` : s;
}

// ── Sync pill update ──────────────────────────────────────────────────────────

export function updateSyncPill(status, pendingCount) {
  const pill = document.getElementById('sync-pill');
  if (!pill) return;
  pill.className = 'sync-pill ' + status;
  if (status === 'synced')  pill.innerHTML = '<span class="dot"></span>Synced';
  else if (status === 'syncing') pill.innerHTML = '<span class="dot"></span>Syncing…';
  else if (status === 'pending') pill.innerHTML = `<span class="dot"></span>${pendingCount} pending`;
  else if (status === 'offline') pill.innerHTML = '<span class="dot"></span>Offline';
}

// ── Search filter ──────────────────────────────────────────────────────────────

export function filterList(list, query, fields, getExtra) {
  if (!query) return list;
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  return list.filter(item => {
    const parts = fields.map(f => String(item[f] ?? '').toLowerCase());
    if (getExtra) parts.push(String(getExtra(item) ?? '').toLowerCase());
    const hay = parts.join(' ');
    const hayDigits = hay.replace(/\D/g, '');
    return tokens.every(t => {
      const td = t.replace(/\D/g, '');
      return hay.includes(t) || (td.length >= 2 && hayDigits.includes(td));
    });
  });
}

/**
 * Liturgia Ledger — Excel/CSV Export
 * Uses SheetJS (CDN) for Excel export.
 * No server dependency — runs entirely in browser.
 */

// ── CSV helper ────────────────────────────────────────────────────────────────

function escapeCell(v) {
  const s = String(v === null || v === undefined ? '' : v);
  if (s.includes(',') || s.includes('"') || s.includes('\n')) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function toCSV(rows, headers) {
  const lines = [headers.map(escapeCell).join(',')];
  for (const row of rows) lines.push(headers.map(h => escapeCell(row[h])).join(','));
  return lines.join('\r\n');
}

function downloadText(filename, content, mime = 'text/csv') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(url); document.body.removeChild(a); }, 500);
}

// ── Excel helper (uses XLSX from CDN if available, falls back to CSV) ─────────

function xlsxAvailable() { return typeof window.XLSX !== 'undefined'; }

function toXLSX(sheets) {
  // sheets: [{ name, headers, rows }]
  const XLSX = window.XLSX;
  const wb = XLSX.utils.book_new();
  for (const { name, headers, rows } of sheets) {
    const data = [headers, ...rows.map(r => headers.map(h => r[h] ?? ''))];
    const ws = XLSX.utils.aoa_to_sheet(data);
    // Column widths
    ws['!cols'] = headers.map(h => ({ wch: Math.max(h.length + 2, 14) }));
    XLSX.utils.book_append_sheet(wb, ws, name.slice(0, 31));
  }
  XLSX.writeFile(wb, sheets[0].filename || 'ledger-export.xlsx');
}

// ── Public API ────────────────────────────────────────────────────────────────

export async function exportEventToExcel(event, attendees, churches, purchases, rooms, occupants) {
  const churchMap = Object.fromEntries((churches || []).map(c => [c.id, c.name]));
  const roomMap   = Object.fromEntries((rooms    || []).map(r => [r.id, r.room_name]));

  // Attendee room lookup
  const attendeeRoom = {};
  for (const occ of (occupants || [])) {
    attendeeRoom[occ.attendee_id] = roomMap[occ.room_id] || '';
  }

  // Attendee purchase totals
  const attendeePurchaseTotal = {};
  const attendeePurchaseCount = {};
  for (const p of (purchases || [])) {
    attendeePurchaseTotal[p.attendee_id] = (attendeePurchaseTotal[p.attendee_id] || 0) + Number(p.price) * Number(p.quantity || 1);
    attendeePurchaseCount[p.attendee_id] = (attendeePurchaseCount[p.attendee_id] || 0) + 1;
  }

  const attendeeHeaders = ['Name', 'Church', 'Checked In', 'Ticket Expected', 'Ticket Paid', 'Room Requested', 'Room Paid', 'Room Assigned', 'Purchase Total', 'Purchase Count', 'Notes'];
  const attendeeRows = attendees.map(a => ({
    'Name': a.name,
    'Church': churchMap[a.church_id] || '',
    'Checked In': a.checked_in ? 'Yes' : 'No',
    'Ticket Expected': a.ticket_expected ? 'Yes' : 'No',
    'Ticket Paid': a.ticket_paid ? 'Yes' : 'No',
    'Room Requested': a.room_requested ? 'Yes' : 'No',
    'Room Paid': a.room_paid ? 'Yes' : 'No',
    'Room Assigned': attendeeRoom[a.id] || '',
    'Purchase Total': (attendeePurchaseTotal[a.id] || 0).toFixed(2),
    'Purchase Count': attendeePurchaseCount[a.id] || 0,
    'Notes': a.notes || '',
  }));

  const purchaseHeaders = ['Attendee', 'Church', 'Item', 'Price', 'Qty', 'Total', 'Payment Method', 'Date'];
  const purchaseRows = purchases.map(p => {
    const att = attendees.find(a => a.id === p.attendee_id);
    return {
      'Attendee': att ? att.name : p.attendee_id,
      'Church': att ? (churchMap[att.church_id] || '') : '',
      'Item': p.item_name,
      'Price': Number(p.price).toFixed(2),
      'Qty': p.quantity || 1,
      'Total': (Number(p.price) * Number(p.quantity || 1)).toFixed(2),
      'Payment Method': p.payment_method || '',
      'Date': p.timestamp ? new Date(p.timestamp).toLocaleString() : '',
    };
  });

  const filename = `ledger-${(event.name || 'event').replace(/[^a-z0-9]/gi, '-').toLowerCase()}.xlsx`;

  if (xlsxAvailable()) {
    toXLSX([
      { name: 'Attendees', filename, headers: attendeeHeaders, rows: attendeeRows },
      { name: 'Purchases', headers: purchaseHeaders, rows: purchaseRows },
    ]);
  } else {
    // Fallback: download two CSVs
    downloadText(`${filename}-attendees.csv`, toCSV(attendeeRows, attendeeHeaders));
    setTimeout(() => downloadText(`${filename}-purchases.csv`, toCSV(purchaseRows, purchaseHeaders)), 500);
  }
}

export async function exportAttendeesCSV(event, attendees, churches) {
  const churchMap = Object.fromEntries((churches || []).map(c => [c.id, c.name]));
  const headers = ['Name', 'Church', 'Checked In', 'Ticket Paid', 'Room Requested', 'Notes'];
  const rows = attendees.map(a => ({
    'Name': a.name,
    'Church': churchMap[a.church_id] || '',
    'Checked In': a.checked_in ? 'Yes' : 'No',
    'Ticket Paid': a.ticket_paid ? 'Yes' : 'No',
    'Room Requested': a.room_requested ? 'Yes' : 'No',
    'Notes': a.notes || '',
  }));
  downloadText(`attendees-${(event.name || 'event').replace(/[^a-z0-9]/gi, '-')}.csv`, toCSV(rows, headers));
}

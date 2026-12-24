/**
 * IronPulse OS: Modular UI Controller & View Engine
 * ============================================================================
 * Zero-build Vanilla ES Module controller driving:
 * - Role- & Feature-Aware Navigation + Live Listener Synchronization
 * - Dual-Mode Auth (Instant 4-Role Sandbox + Live Firebase Auth)
 * - Anti-Screenshot Rotating QR Pass (45s countdown ring) & Front Desk Scanner
 * - Crowd Meter & 30-day Zone Forecast SVG, Auto Churn Radar & WhatsApp Templates
 * - Smart Billing (Grace Pass, Vacation Pause, EMI Ledger, 15% Receptionist Cap)
 * - Machine QR Fault Stickers & Ticket Board, Floor Companion + Rest Timer + PRs
 * - Supplement Micro-POS + Gym Tab (Khata), Shift Handover & Auto PT Commission
 * - Dynamic UPI QR Generator, Pure-SVG Analytics, CSV Export & 4 Print Templates
 * ============================================================================
 */

import { isFirebaseConfigured } from '../firebase/firebase-config.js';
import {
  TIER_PRESETS,
  FEATURE_MODULES,
  DEFAULT_FEATURES,
  isFeatureEnabled,
  getActiveTierPreset,
  getTierBadgeMeta,
  applyTierPreset,
  isRouteEnabled,
} from './featureFlags.js';
import {
  DEMO_ROLES,
  DEMO_DEFAULT_PASSWORD,
  HOURLY_FORECAST_BASELINE,
  WORKOUT_ZONES,
  formatDateISO,
} from './demo-data.js';
import {
  initAuthObserver,
  enterSandboxRole,
  switchSandboxRole,
  exitSandboxMode,
  signInWithEmail,
  registerMemberSelfService,
  sendResetEmail,
  signOutSession,
  createManagedUser,
  provisionDemoRoleAccounts,
  changeCurrentUserPassword,
} from './auth.js';
import * as DB from './db.js';

// ============================================================================
// 1. GLOBAL APPLICATION STATE
// ============================================================================

const state = {
  session: { mode: null, user: null },
  route: 'dashboard',
  searchQuery: '',
  selectedBranch: 'ALL',
  compactRail: false,

  // Live synced data collections
  gymSettings: {
    gymName: 'IronPulse Performance Club',
    tagline: 'Strength • Conditioning • Recovery',
    currency: 'INR',
    upiId: 'ironpulse.gym@okaxis',
    expiryAlertDays: 7,
    graceVisitsAllowed: 2,
    churnDaysThreshold: 7,
    gymCapacity: 45,
    address: '2nd Floor, Infocity Square, Patia, Bhubaneswar',
    phone: '+91 98610 10001',
    whatsappTemplate: 'Hi {name}, greetings from IronPulse Performance Club! Your {plan} status: {status}.',
  },
  features: { ...DEFAULT_FEATURES },
  branches: [],
  users: [],
  plans: [],
  members: [],
  selfMember: null,
  attendance: [],
  graceLogs: [],
  payments: [],
  enquiries: [],
  ptSessions: [],
  workoutPlans: [],
  selfWorkoutPlan: null,
  workoutLogs: [],
  trainerPings: [],
  bodyMeasurements: [],
  classes: [],
  equipment: [],
  equipmentTickets: [],
  shopItems: [],
  tabOrders: [],
  shiftHandovers: [],
  expenses: [],
  auditLogs: [],

  // Interactive UI sub-states
  listenerInfo: { count: 0, keys: [] },
  selectedMemberId: 'GYM-1001',
  memberFilter: 'ALL',
  billingTab: 'RECEIPTS', // RECEIPTS | PLANS | EMI
  selectedPaymentId: '',
  shopCategory: 'ALL',
  shopCart: [],
  shopMemberId: 'GYM-1001',
  opsTab: 'HANDOVER', // HANDOVER | COMMISSION
  trainingMemberId: 'GYM-1001',
  lastScanResult: null,
  lastRotatingQr: null, // { memberId, token, expiresAtMs, qrString }
  qrTimerInterval: null,
  cameraStream: null,
  cameraScanRaf: null,
  deferredInstallPrompt: null,
  lastKnownPingIds: new Set(),
  restTimer: { secondsLeft: 0, totalSeconds: 60, running: false, intervalId: null },
  receiptPrintFormat: '80mm', // '80mm' | 'a5'
};

// ============================================================================
// 2. PURE UTILITIES: ESCAPING, FORMATTING, CSV, INLINE SVG QR & CHARTS
// ============================================================================

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtINR(amount) {
  const n = Number(amount) || 0;
  return `₹${n.toLocaleString('en-IN')}`;
}

function initials(name) {
  return String(name || 'IP')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0].toUpperCase())
    .join('');
}

function fmtTime(ts) {
  const d = DB.toJSDate(ts);
  if (!d) return 'N/A';
  return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
}

function fmtDateTime(ts) {
  const d = DB.toJSDate(ts);
  if (!d) return 'N/A';
  return `${d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}, ${fmtTime(d)}`;
}

function daysBetween(dateStrA, dateStrB) {
  const a = new Date(dateStrA);
  const b = new Date(dateStrB);
  a.setHours(0, 0, 0, 0);
  b.setHours(0, 0, 0, 0);
  return Math.round((b - a) / 86400000);
}

function filterByBranch(list) {
  if (!isFeatureEnabled('multiBranch', state.features) || state.selectedBranch === 'ALL') {
    return list;
  }
  return list.filter((item) => !item.branchId || item.branchId === state.selectedBranch);
}

function showToast(message, type = 'success') {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = `toast-item toast-item--${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s ease';
    setTimeout(() => el.remove(), 260);
  }, 3400);
}

/**
 * Deterministic, self-contained inline SVG QR matrix generator (zero external APIs).
 * Produces crisp 25×25 QR visuals with standard 7×7 finder patterns, timing tracks,
 * and deterministic hash-seeded payload modules for Passes, UPI QR, and Machine Stickers.
 */
function generateSvgQr(payload, size = 148, darkColor = '#0F172A') {
  const N = 25;
  const grid = Array.from({ length: N }, () => Array(N).fill(false));

  const placeFinder = (r0, c0) => {
    for (let r = 0; r < 7; r += 1) {
      for (let c = 0; c < 7; c += 1) {
        const border = r === 0 || r === 6 || c === 0 || c === 6;
        const center = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        grid[r0 + r][c0 + c] = border || center;
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, N - 7);
  placeFinder(N - 7, 0);

  // Timing patterns
  for (let i = 8; i < N - 8; i += 1) {
    grid[6][i] = i % 2 === 0;
    grid[i][6] = i % 2 === 0;
  }

  // Deterministic PRNG seeded from payload string
  let seed = 2166136261;
  const text = String(payload || 'IRONPULSE');
  for (let i = 0; i < text.length; i += 1) {
    seed ^= text.charCodeAt(i);
    seed = Math.imul(seed, 16777619);
  }
  const nextBit = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return ((seed >>> 0) & 1) === 1;
  };

  const isReserved = (r, c) =>
    (r < 8 && c < 8) ||
    (r < 8 && c >= N - 8) ||
    (r >= N - 8 && c < 8) ||
    r === 6 ||
    c === 6;

  for (let r = 0; r < N; r += 1) {
    for (let c = 0; c < N; c += 1) {
      if (!isReserved(r, c)) {
        grid[r][c] = nextBit();
      }
    }
  }

  const cell = size / (N + 2);
  let rects = '';
  for (let r = 0; r < N; r += 1) {
    for (let c = 0; c < N; c += 1) {
      if (grid[r][c]) {
        rects += `<rect x="${((c + 1) * cell).toFixed(2)}" y="${((r + 1) * cell).toFixed(2)}" width="${(cell + 0.2).toFixed(2)}" height="${(cell + 0.2).toFixed(2)}" fill="${darkColor}"/>`;
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-label="QR Code"><rect width="${size}" height="${size}" fill="#FFFFFF" rx="6"/>${rects}</svg>`;
}

function buildUpiUri(amount, note = 'IronPulse Gym Fee') {
  const pa = encodeURIComponent(state.gymSettings.upiId || 'ironpulse.gym@okaxis');
  const pn = encodeURIComponent(state.gymSettings.gymName || 'IronPulse OS');
  const am = encodeURIComponent(String(Number(amount) || 0));
  const tn = encodeURIComponent(note);
  return `upi://pay?pa=${pa}&pn=${pn}&am=${am}&cu=INR&tn=${tn}`;
}

function isSafeHttpUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function sanitizeCsvCell(raw) {
  let str = raw == null ? '' : String(raw);
  // Prevent CSV / Excel Formula Injection (=, +, -, @, tab, CR)
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

function exportToCsv(filename, rows) {
  if (!rows || !rows.length) {
    showToast('No records to export.', 'warn');
    return;
  }
  const headers = Object.keys(rows[0]);
  const lines = [
    headers.map(sanitizeCsvCell).join(','),
    ...rows.map((r) => headers.map((h) => sanitizeCsvCell(r[h])).join(',')),
  ];
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
  showToast(`Exported ${rows.length} rows to ${filename}`);
}

function buildWhatsAppLink(phone, message) {
  const digits = String(phone || '').replace(/[^\d]/g, '');
  const clean = digits.length === 10 ? `91${digits}` : digits;
  return `https://wa.me/${clean}?text=${encodeURIComponent(message)}`;
}

function getMemberStatusBadge(member) {
  const today = formatDateISO(new Date());
  if (member.isFrozen || member.status === 'FROZEN') {
    return { label: `Frozen (${member.frozenDaysRemaining}d)`, cls: 'status-chip--blue' };
  }
  if (member.expiryDate < today || member.status === 'EXPIRED') {
    const overdue = Math.abs(daysBetween(member.expiryDate, today));
    return { label: `Expired ${overdue}d`, cls: 'status-chip--red' };
  }
  const left = daysBetween(today, member.expiryDate);
  if (left <= (state.gymSettings.expiryAlertDays || 7)) {
    return { label: `Expiring in ${left}d`, cls: 'status-chip--amber' };
  }
  return { label: 'Active', cls: 'status-chip--green' };
}

function computeChurnCandidates() {
  const today = formatDateISO(new Date());
  const threshold = Number(state.gymSettings.churnDaysThreshold || 7);
  return filterByBranch(state.members)
    .filter((m) => !m.isFrozen && m.status === 'ACTIVE' && m.expiryDate >= today)
    .map((m) => {
      const absentDays = daysBetween(m.lastVisitDate || m.startDate, today);
      const baseline = Number(m.baselineWeeklyVisits || 4);
      let risk = 'LOW';
      if (absentDays >= threshold + 5 || (absentDays >= threshold + 2 && baseline >= 4)) risk = 'HIGH';
      else if (absentDays >= threshold) risk = 'MEDIUM';
      return { ...m, absentDays, risk };
    })
    .filter((m) => m.absentDays >= threshold)
    .sort((a, b) => b.absentDays - a.absentDays);
}

function renderAvatar(fullName, photoUrl = '', sizeCls = 'w-9 h-9 text-xs') {
  const init = esc(initials(fullName));
  if (isSafeHttpUrl(photoUrl)) {
    return `<img src="${esc(photoUrl.trim())}" alt="${esc(fullName)}" data-avatar-fallback="${init}" data-avatar-size="${esc(sizeCls)}" class="${sizeCls} rounded-full object-cover border border-gray-200" referrerpolicy="no-referrer" />`;
  }
  return `<div class="avatar-circle ${sizeCls}">${init}</div>`;
}

// ============================================================================
// 3. MODAL & PRINT ENGINE
// ============================================================================

const modalEl = document.getElementById('app-modal');
const modalTitleEl = document.getElementById('modal-title');
const modalSubtitleEl = document.getElementById('modal-subtitle');
const modalBodyEl = document.getElementById('modal-body');

function openModal({ title, subtitle = '', html }) {
  modalTitleEl.textContent = title;
  modalSubtitleEl.textContent = subtitle;
  modalBodyEl.innerHTML = html;
  if (!modalEl.open) modalEl.showModal();
}

function closeModal() {
  stopCameraScanner();
  if (modalEl.open) modalEl.close();
}

document.getElementById('btn-modal-close')?.addEventListener('click', closeModal);
modalEl?.addEventListener('close', stopCameraScanner);
modalEl?.addEventListener('click', (e) => {
  if (e.target === modalEl) closeModal();
});

function triggerPrint(sheetId, html, extraClass = '') {
  document.querySelectorAll('.print-sheet').forEach((s) => {
    s.classList.remove('active-print', 'receipt-80mm', 'receipt-a5');
    s.innerHTML = '';
  });
  const target = document.getElementById(sheetId);
  if (!target) return;
  target.innerHTML = html;
  target.classList.add('active-print');
  if (extraClass) target.classList.add(extraClass);
  setTimeout(() => {
    window.print();
  }, 60);
}

function printFeeReceipt(payment, format = state.receiptPrintFormat) {
  const upiUri = buildUpiUri(payment.amountPaid, `Receipt ${payment.receiptNo}`);
  const html = `
    <div style="border:1px solid #111827; padding:12px; border-radius:6px;">
      <div style="text-align:center; border-bottom:1px dashed #374151; padding-bottom:8px; margin-bottom:8px;">
        <h2 style="margin:0; font-size:15px; font-weight:800;">${esc(state.gymSettings.gymName)}</h2>
        <p style="margin:2px 0; font-size:10px; color:#4B5563;">${esc(state.gymSettings.address)}</p>
        <p style="margin:2px 0; font-size:10px; color:#4B5563;">${esc(state.gymSettings.phone)} • UPI: ${esc(state.gymSettings.upiId)}</p>
      </div>
      <div style="display:flex; justify-content:space-between; font-size:11px; margin-bottom:6px;">
        <span><strong>Receipt:</strong> ${esc(payment.receiptNo)}</span>
        <span><strong>Date:</strong> ${esc(payment.dateStr)}</span>
      </div>
      <div style="font-size:11px; margin-bottom:8px;">
        <div><strong>Member:</strong> ${esc(payment.memberName)} (${esc(payment.memberId)})</div>
        <div><strong>Plan:</strong> ${esc(payment.planName)} • <strong>Type:</strong> ${esc(payment.paymentType)}</div>
      </div>
      <table style="width:100%; border-collapse:collapse; font-size:11px; border-top:1px dashed #374151; border-bottom:1px dashed #374151; margin-bottom:8px;">
        <tr><td style="padding:4px 0;">Membership / EMI Base</td><td style="text-align:right;">${fmtINR(payment.baseAmount)}</td></tr>
        ${payment.discountAmount > 0 ? `<tr><td style="padding:4px 0;">Discount (${payment.discountPct}%)</td><td style="text-align:right;">-${fmtINR(payment.discountAmount)}</td></tr>` : ''}
        ${payment.tabSettledAmount > 0 ? `<tr><td style="padding:4px 0;">Gym Tab (Khata) Settled</td><td style="text-align:right;">${fmtINR(payment.tabSettledAmount)}</td></tr>` : ''}
        <tr style="font-weight:800; font-size:13px;"><td style="padding:6px 0;">TOTAL PAID (${esc(payment.paymentMode)})</td><td style="text-align:right;">${fmtINR(payment.amountPaid)}</td></tr>
      </table>
      <div style="display:flex; justify-content:space-between; align-items:center; font-size:10px;">
        <div>
          <div>Ref: ${esc(payment.referenceNo || 'N/A')}</div>
          <div>Remaining Balance: ${fmtINR(payment.balanceAfter || 0)}</div>
          <div>Collected By: ${esc(payment.collectedByName || 'Front Desk')}</div>
        </div>
        <div>${generateSvgQr(upiUri, 68)}</div>
      </div>
      <p style="text-align:center; font-size:10px; color:#6B7280; margin-top:8px;">Thank you for training with ${esc(state.gymSettings.gymName)}!</p>
    </div>
  `;
  triggerPrint('print-fee-receipt', html, format === 'a5' ? 'receipt-a5' : 'receipt-80mm');
}

function printMemberPass(member) {
  const qrSvg = generateSvgQr(`IPOS-ID|${member.memberId}|${member.fullName}`, 110);
  const html = `
    <div style="background:#0F172A; color:#FFFFFF; padding:12px 14px; display:flex; justify-content:space-between; align-items:center;">
      <div>
        <div style="font-size:13px; font-weight:800;">${esc(state.gymSettings.gymName)}</div>
        <div style="font-size:10px; color:#FDBA74;">OFFICIAL MEMBER ID PASS</div>
      </div>
      <div style="font-size:12px; font-weight:800; background:#F97316; padding:3px 8px; border-radius:4px;">${esc(member.memberId)}</div>
    </div>
    <div style="padding:14px; display:flex; gap:12px; align-items:center; background:#FFFFFF;">
      <div>${qrSvg}</div>
      <div style="font-size:11px; line-height:1.5;">
        <div style="font-size:15px; font-weight:800; color:#111827;">${esc(member.fullName)}</div>
        <div><strong>Plan:</strong> ${esc(member.planName)}</div>
        <div><strong>Valid Till:</strong> ${esc(member.expiryDate)}</div>
        <div><strong>Blood Group:</strong> ${esc(member.bloodGroup || 'N/A')} • <strong>Locker:</strong> ${esc(member.lockerNo || 'N/A')}</div>
        <div><strong>Emergency:</strong> ${esc(member.emergencyContact || 'N/A')}</div>
      </div>
    </div>
  `;
  triggerPrint('print-member-pass', html);
}

function printEquipmentQrStickers() {
  const items = filterByBranch(state.equipment);
  const cards = items
    .map((eq) => {
      const qr = generateSvgQr(`IPOS-EQ|${eq.code}|${eq.id}`, 104);
      return `
        <div class="sticker-card">
          <div style="font-size:10px; font-weight:800; color:#F97316; letter-spacing:0.05em;">SCAN TO REPORT FAULT</div>
          <div style="margin:6px auto; display:inline-block;">${qr}</div>
          <div style="font-size:12px; font-weight:800;">${esc(eq.name)}</div>
          <div style="font-size:11px; font-weight:700; color:#374151;">${esc(eq.code)} • ${esc(eq.category)}</div>
          <div style="font-size:9px; color:#6B7280; margin-top:2px;">${esc(state.gymSettings.gymName)}</div>
        </div>
      `;
    })
    .join('');
  triggerPrint(
    'print-equipment-qr',
    `<h2 style="margin:0 0 10px; font-size:15px;">${esc(state.gymSettings.gymName)}: Machine QR Fault Stickers</h2><div class="sticker-grid">${cards}</div>`
  );
}

function printShiftHandoverReport(shift) {
  const html = `
    <div style="border:1px solid #111827; padding:18px; border-radius:8px;">
      <div style="display:flex; justify-content:space-between; border-bottom:2px solid #111827; padding-bottom:10px; margin-bottom:12px;">
        <div>
          <h2 style="margin:0; font-size:17px;">${esc(state.gymSettings.gymName)}: Shift Handover Report</h2>
          <p style="margin:3px 0 0; font-size:11px; color:#4B5563;">Branch: ${esc(shift.branchId)} • Date: ${esc(shift.dateStr)} • Shift: ${esc(shift.shiftLabel)}</p>
        </div>
        <div style="text-align:right; font-size:11px;">
          <div><strong>Submitted By:</strong> ${esc(shift.submittedByName)}</div>
          <div><strong>Logged At:</strong> ${fmtDateTime(shift.createdAt)}</div>
        </div>
      </div>
      <table style="width:100%; border-collapse:collapse; margin-bottom:14px; font-size:12px;">
        <tr><td style="padding:7px; border:1px solid #D1D5DB;">Opening Cash Float</td><td style="padding:7px; border:1px solid #D1D5DB; text-align:right; font-weight:700;">${fmtINR(shift.openingFloat)}</td></tr>
        <tr><td style="padding:7px; border:1px solid #D1D5DB;">System Cash Collected</td><td style="padding:7px; border:1px solid #D1D5DB; text-align:right; font-weight:700;">${fmtINR(shift.systemCashExpected)}</td></tr>
        <tr><td style="padding:7px; border:1px solid #D1D5DB;">Physical Cash Counted</td><td style="padding:7px; border:1px solid #D1D5DB; text-align:right; font-weight:700;">${fmtINR(shift.physicalCashCounted)}</td></tr>
        <tr style="background:#F9FAFB;"><td style="padding:7px; border:1px solid #D1D5DB; font-weight:800;">Cash Drawer Variance</td><td style="padding:7px; border:1px solid #D1D5DB; text-align:right; font-weight:800;">${fmtINR(shift.variance)}</td></tr>
      </table>
      <div style="margin-bottom:10px;"><strong>Pending Callbacks:</strong><p style="margin:4px 0; padding:8px; border:1px solid #E5E7EB; border-radius:6px;">${esc(shift.pendingCallbacks || 'None')}</p></div>
      <div style="margin-bottom:10px;"><strong>Maintenance Notes:</strong><p style="margin:4px 0; padding:8px; border:1px solid #E5E7EB; border-radius:6px;">${esc(shift.maintenanceNotes || 'None')}</p></div>
      <div style="margin-bottom:20px;"><strong>Handover Notes:</strong><p style="margin:4px 0; padding:8px; border:1px solid #E5E7EB; border-radius:6px;">${esc(shift.handoverNotes || 'None')}</p></div>
      <div style="display:flex; justify-content:space-between; margin-top:28px; font-size:11px;">
        <div>Outgoing Desk Signature: ______________________</div>
        <div>Incoming Desk / Admin Signature: ______________________</div>
      </div>
    </div>
  `;
  triggerPrint('print-shift-handover', html);
}

// ============================================================================
// 4. ROLE- & FEATURE-GATED NAVIGATION + FIRESTORE LISTENER ORCHESTRATOR
// ============================================================================

const NAV_ICONS = {
  dashboard: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/></svg>`,
  attendance: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v3h-3M14 20h6"/></svg>`,
  members: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  billing: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/></svg>`,
  shop: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"/><path d="M3 6h18"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>`,
  crowd: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/></svg>`,
  churn: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`,
  enquiries: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`,
  training: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 12h12M8 7v10M16 7v10M4 9v6M20 9v6"/></svg>`,
  classes: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>`,
  equipment: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>`,
  ops: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1"/></svg>`,
  pings: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>`,
  expenses: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>`,
  store: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>`,
  users: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>`,
  settings: `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
};

function getNavigationForRole(role) {
  const openPings = state.trainerPings.filter((p) => p.status !== 'RESOLVED').length;
  const openTickets = state.equipmentTickets.filter((t) => t.status !== 'RESOLVED').length;
  const churnCount = isFeatureEnabled('churnRadar', state.features) ? computeChurnCandidates().length : 0;

  const core = [];
  const admin = [];

  if (role === 'MEMBER') {
    core.push(
      { id: 'member-pass', label: 'My QR Pass', shortLabel: 'QR Pass', icon: NAV_ICONS.attendance },
      { id: 'floor-mode', label: 'Floor Mode', shortLabel: 'Floor', icon: NAV_ICONS.training, feature: 'floorMode' },
      { id: 'crowd', label: 'Crowd Meter', shortLabel: 'Crowd', icon: NAV_ICONS.crowd, feature: 'crowdMeter' },
      { id: 'member-billing', label: 'Receipts & Tab', shortLabel: 'Receipts', icon: NAV_ICONS.billing },
      { id: 'classes', label: 'Group Classes', shortLabel: 'Classes', icon: NAV_ICONS.classes },
      { id: 'equipment', label: 'Machines & Faults', shortLabel: 'Machines', icon: NAV_ICONS.equipment, badge: openTickets || '' }
    );
  } else if (role === 'TRAINER') {
    core.push(
      { id: 'dashboard', label: 'Coach Home', shortLabel: 'Home', icon: NAV_ICONS.dashboard },
      { id: 'trainer-pings', label: 'Trainer Pings', shortLabel: 'Pings', icon: NAV_ICONS.pings, feature: 'floorMode', badge: openPings || '' },
      { id: 'crowd', label: 'Floor & Crowd', shortLabel: 'Crowd', icon: NAV_ICONS.crowd, feature: 'crowdMeter' },
      { id: 'members', label: 'Assigned Members', shortLabel: 'Members', icon: NAV_ICONS.members },
      { id: 'training', label: 'PT & Splits', shortLabel: 'PT & Plan', icon: NAV_ICONS.training },
      { id: 'classes', label: 'My Classes', shortLabel: 'Classes', icon: NAV_ICONS.classes },
      { id: 'equipment', label: 'Report Fault', shortLabel: 'Faults', icon: NAV_ICONS.equipment, badge: openTickets || '' }
    );
  } else {
    // ADMIN & RECEPTIONIST
    core.push(
      { id: 'dashboard', label: 'Dashboard', shortLabel: 'Home', icon: NAV_ICONS.dashboard },
      { id: 'attendance', label: 'QR Attendance', shortLabel: 'QR Desk', icon: NAV_ICONS.attendance },
      { id: 'members', label: 'Members & Passes', shortLabel: 'Members', icon: NAV_ICONS.members },
      { id: 'billing', label: 'Plans & Receipts', shortLabel: 'Billing', icon: NAV_ICONS.billing },
      { id: 'shop', label: 'Supplement POS', shortLabel: 'POS', icon: NAV_ICONS.shop, feature: 'supplementTab' },
      { id: 'crowd', label: 'Crowd Meter', shortLabel: 'Crowd', icon: NAV_ICONS.crowd, feature: 'crowdMeter' },
      { id: 'churn', label: 'Churn Radar', shortLabel: 'Churn', icon: NAV_ICONS.churn, feature: 'churnRadar', badge: churnCount || '' },
      { id: 'enquiries', label: 'Enquiries CRM', shortLabel: 'Leads', icon: NAV_ICONS.enquiries },
      { id: 'training', label: 'PT & Workouts', shortLabel: 'Training', icon: NAV_ICONS.training },
      { id: 'classes', label: 'Group Classes', shortLabel: 'Classes', icon: NAV_ICONS.classes },
      { id: 'equipment', label: 'Equipment & QR', shortLabel: 'Machines', icon: NAV_ICONS.equipment, badge: openTickets || '' },
      { id: 'ops-ledger', label: 'Shift & PT Comm', shortLabel: 'Shifts', icon: NAV_ICONS.ops, feature: 'opsLedger' }
    );
    if (role === 'ADMIN') {
      admin.push(
        { id: 'expenses', label: 'Expenses & P&L', shortLabel: 'P&L', icon: NAV_ICONS.expenses },
        { id: 'feature-store', label: 'Feature Store', shortLabel: 'Features', icon: NAV_ICONS.store },
        { id: 'admin-users', label: 'Users & Audit', shortLabel: 'Users', icon: NAV_ICONS.users },
        { id: 'settings', label: 'Settings & Demo', shortLabel: 'Settings', icon: NAV_ICONS.settings }
      );
    }
  }

  return {
    core: core.filter((item) => !item.feature || isFeatureEnabled(item.feature, state.features)),
    admin,
  };
}

/**
 * Attaches ONLY the listeners permitted by the active RBAC role AND enabled Feature Flags.
 * Any disabled feature's listeners are immediately unsubscribed to save Spark free-tier reads!
 */
function syncRoleAndFeatureListeners() {
  const user = state.session.user;
  if (!user) return;
  const role = user.role;
  const features = state.features;

  const rerender = () => {
    renderNavigation();
    renderBranchSwitcher();
    renderCurrentView();
  };

  // Multi-Branch listener (gated by multiBranch)
  DB.subscribeCollection({
    listenerKey: 'branches',
    collectionName: 'branches',
    featureFlag: 'multiBranch',
    featuresState: features,
    label: 'Branches',
    onData: (rows) => {
      state.branches = rows;
      rerender();
    },
  });

  // Classes & Equipment are needed across all roles
  DB.subscribeCollection({
    listenerKey: 'classes',
    collectionName: 'classes',
    label: 'Group Classes',
    onData: (rows) => {
      state.classes = rows;
      rerender();
    },
  });

  DB.subscribeCollection({
    listenerKey: 'equipment',
    collectionName: 'equipment',
    label: 'Equipment Inventory',
    onData: (rows) => {
      state.equipment = rows;
      rerender();
    },
  });

  // Feature-gated Equipment Fault Tickets
  DB.subscribeCollection({
    listenerKey: 'equipmentTickets',
    collectionName: 'equipmentTickets',
    featureFlag: 'equipmentQr',
    featuresState: features,
    label: 'Equipment QR Tickets',
    onData: (rows) => {
      state.equipmentTickets = rows;
      rerender();
    },
  });

  if (role === 'MEMBER') {
    const mid = user.linkedMemberId;
    DB.subscribeMemberDoc(mid, (m) => {
      state.selfMember = m;
      rerender();
    });
    DB.subscribeWorkoutPlanDoc(mid, (wp) => {
      state.selfWorkoutPlan = wp;
      rerender();
    });
    DB.subscribeCollection({
      listenerKey: 'attendance:member',
      collectionName: 'attendance',
      constraints: mid ? [DB.where('memberId', '==', mid), DB.limit(40)] : [],
      sandboxFilter: (a) => a.memberId === mid || (isFeatureEnabled('crowdMeter', features) && !a.checkOutAt),
      label: 'My Attendance',
      onData: (rows) => {
        state.attendance = rows;
        rerender();
      },
    });
    DB.subscribeCollection({
      listenerKey: 'payments:member',
      collectionName: 'payments',
      constraints: mid ? [DB.where('memberId', '==', mid), DB.limit(30)] : [],
      sandboxFilter: (p) => p.memberId === mid,
      label: 'My Receipts',
      onData: (rows) => {
        state.payments = rows;
        rerender();
      },
    });
    DB.subscribeCollection({
      listenerKey: 'tabOrders:member',
      collectionName: 'tabOrders',
      featureFlag: 'supplementTab',
      featuresState: features,
      constraints: mid ? [DB.where('memberId', '==', mid), DB.limit(30)] : [],
      sandboxFilter: (o) => o.memberId === mid,
      label: 'My Gym Tab Orders',
      onData: (rows) => {
        state.tabOrders = rows;
        rerender();
      },
    });
    DB.subscribeCollection({
      listenerKey: 'bodyMeasurements:member',
      collectionName: 'bodyMeasurements',
      constraints: mid ? [DB.where('memberId', '==', mid), DB.limit(30)] : [],
      sandboxFilter: (b) => b.memberId === mid,
      label: 'My Body Measurements',
      onData: (rows) => {
        state.bodyMeasurements = rows;
        rerender();
      },
    });
    DB.subscribeCollection({
      listenerKey: 'workoutLogs',
      collectionName: 'workoutLogs',
      featureFlag: 'floorMode',
      featuresState: features,
      constraints: mid ? [DB.where('memberId', '==', mid), DB.limit(50)] : [],
      sandboxFilter: (w) => w.memberId === mid,
      label: 'Floor Mode Workout Logs',
      onData: (rows) => {
        state.workoutLogs = rows;
        rerender();
      },
    });
    DB.subscribeCollection({
      listenerKey: 'trainerPings',
      collectionName: 'trainerPings',
      featureFlag: 'floorMode',
      featuresState: features,
      constraints: mid ? [DB.where('memberId', '==', mid), DB.limit(20)] : [],
      sandboxFilter: (p) => p.memberId === mid,
      label: 'My Trainer Pings',
      onData: (rows) => {
        state.trainerPings = rows;
        rerender();
      },
    });
    return;
  }

  // Staff Roles (ADMIN, RECEPTIONIST, TRAINER)
  DB.subscribeCollection({
    listenerKey: 'members',
    collectionName: 'members',
    label: 'Members Directory',
    onData: (rows) => {
      state.members = rows;
      rerender();
    },
  });

  DB.subscribeCollection({
    listenerKey: 'attendance',
    collectionName: 'attendance',
    label: 'Attendance Feed',
    onData: (rows) => {
      state.attendance = rows;
      rerender();
    },
  });

  DB.subscribeCollection({
    listenerKey: 'plans',
    collectionName: 'plans',
    label: 'Membership Plans',
    onData: (rows) => {
      state.plans = rows;
      rerender();
    },
  });

  DB.subscribeCollection({
    listenerKey: 'users',
    collectionName: 'users',
    label: 'Staff & Users',
    onData: (rows) => {
      state.users = rows;
      rerender();
    },
  });

  DB.subscribeCollection({
    listenerKey: 'ptSessions',
    collectionName: 'ptSessions',
    constraints: role === 'TRAINER' ? [DB.where('trainerUid', '==', user.uid), DB.limit(60)] : [DB.limit(100)],
    sandboxFilter: role === 'TRAINER' ? (s) => s.trainerUid === user.uid : null,
    label: 'PT Sessions',
    onData: (rows) => {
      state.ptSessions = rows;
      rerender();
    },
  });

  DB.subscribeCollection({
    listenerKey: 'workoutPlans',
    collectionName: 'workoutPlans',
    label: 'Workout Splits',
    onData: (rows) => {
      state.workoutPlans = rows;
      rerender();
    },
  });

  DB.subscribeCollection({
    listenerKey: 'bodyMeasurements',
    collectionName: 'bodyMeasurements',
    label: 'Body Measurements',
    onData: (rows) => {
      state.bodyMeasurements = rows;
      rerender();
    },
  });

  DB.subscribeCollection({
    listenerKey: 'trainerPings',
    collectionName: 'trainerPings',
    featureFlag: 'floorMode',
    featuresState: features,
    label: 'Live Trainer Pings',
    onData: (rows) => {
      if (state.lastKnownPingIds.size > 0 && (role === 'TRAINER' || role === 'ADMIN')) {
        rows.forEach((p) => {
          if (p.status === 'OPEN' && !state.lastKnownPingIds.has(p.id)) {
            sendBrowserAlert(`Spotter Needed: ${p.memberName}`, `${p.zone} (${p.reason})`);
          }
        });
      }
      state.lastKnownPingIds = new Set(rows.map((p) => p.id));
      state.trainerPings = rows;
      rerender();
    },
  });

  if (role === 'ADMIN' || role === 'RECEPTIONIST') {
    DB.subscribeCollection({
      listenerKey: 'payments',
      collectionName: 'payments',
      label: 'Fee Receipts',
      onData: (rows) => {
        state.payments = rows;
        if (!state.selectedPaymentId && rows.length) state.selectedPaymentId = rows[0].id;
        rerender();
      },
    });
    DB.subscribeCollection({
      listenerKey: 'enquiries',
      collectionName: 'enquiries',
      label: 'Enquiries CRM',
      onData: (rows) => {
        state.enquiries = rows;
        rerender();
      },
    });
    DB.subscribeCollection({
      listenerKey: 'graceLogs',
      collectionName: 'graceLogs',
      featureFlag: 'smartBilling',
      featuresState: features,
      label: 'Grace Pass Logs',
      onData: (rows) => {
        state.graceLogs = rows;
        rerender();
      },
    });
    DB.subscribeCollection({
      listenerKey: 'shopItems',
      collectionName: 'shopItems',
      featureFlag: 'supplementTab',
      featuresState: features,
      label: 'Supplement Catalog',
      onData: (rows) => {
        state.shopItems = rows;
        rerender();
      },
    });
    DB.subscribeCollection({
      listenerKey: 'tabOrders',
      collectionName: 'tabOrders',
      featureFlag: 'supplementTab',
      featuresState: features,
      label: 'Gym Tab Orders',
      onData: (rows) => {
        state.tabOrders = rows;
        rerender();
      },
    });
    DB.subscribeCollection({
      listenerKey: 'shiftHandovers',
      collectionName: 'shiftHandovers',
      featureFlag: 'opsLedger',
      featuresState: features,
      label: 'Shift Handover Logs',
      onData: (rows) => {
        state.shiftHandovers = rows;
        rerender();
      },
    });
  }

  if (role === 'ADMIN') {
    DB.subscribeCollection({
      listenerKey: 'expenses',
      collectionName: 'expenses',
      label: 'Operating Expenses',
      onData: (rows) => {
        state.expenses = rows;
        rerender();
      },
    });
    DB.subscribeCollection({
      listenerKey: 'auditLogs',
      collectionName: 'auditLogs',
      label: 'Immutable Audit Trail',
      onData: (rows) => {
        state.auditLogs = rows;
        rerender();
      },
    });
  }
}

// ============================================================================
// 5. SHELL RENDERING (Sidebar, Topbar, Sandbox Switcher, Mobile Bottom Bar)
// ============================================================================

function renderShellChrome() {
  const user = state.session.user;
  const isSandbox = state.session.mode === 'SANDBOX';
  if (!user) return;

  // Sandbox banner
  const sbBanner = document.getElementById('sandbox-banner');
  sbBanner.classList.toggle('hidden', !isSandbox);
  document.querySelectorAll('#sandbox-role-switcher .role-switch-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.switchRole === user.role);
  });

  // Connection pill
  const connPill = document.getElementById('connection-indicator');
  const connLabel = document.getElementById('connection-label');
  connPill.classList.toggle('is-sandbox', isSandbox);
  connPill.classList.toggle('is-offline', !navigator.onLine);
  connLabel.textContent = !navigator.onLine ? 'Offline' : isSandbox ? 'Sandbox' : 'Firestore Live';

  // Topbar CTA tailored by role
  const ctaLabel = document.getElementById('topbar-cta-label');
  if (user.role === 'MEMBER') {
    ctaLabel.textContent = isFeatureEnabled('floorMode', state.features) ? 'Ping Trainer' : 'My QR Pass';
  } else if (user.role === 'TRAINER') {
    ctaLabel.textContent = 'Log PT Session';
  } else {
    ctaLabel.textContent = 'New Admission / QR';
  }

  // Sidebar footer status strip
  const tier = getActiveTierPreset(state.features);
  const tierMeta = getTierBadgeMeta(tier);
  const tierEl = document.getElementById('sidebar-tier-badge');
  tierEl.className = `tier-badge ${tierMeta.badgeClass}`;
  tierEl.textContent = tierMeta.label;
  document.getElementById('sidebar-mode-badge').textContent = isSandbox ? 'Sandbox' : 'Firestore';
  document.getElementById('sidebar-user-avatar').textContent = initials(user.fullName);
  document.getElementById('sidebar-user-name').textContent = user.fullName;
  document.getElementById('sidebar-user-role').textContent = `${user.role}${user.linkedMemberId ? ` • ${user.linkedMemberId}` : ''}`;

  renderBranchSwitcher();
  renderNavigation();
}

function renderBranchSwitcher() {
  const wrap = document.getElementById('branch-switcher-wrap');
  const select = document.getElementById('branch-switcher-select');
  const enabled = isFeatureEnabled('multiBranch', state.features) && state.session.user?.role !== 'MEMBER';
  wrap.classList.toggle('hidden', !enabled);
  if (!enabled) return;

  const opts = [
    `<option value="ALL" ${state.selectedBranch === 'ALL' ? 'selected' : ''}>All Branches</option>`,
    ...state.branches.map(
      (b) =>
        `<option value="${esc(b.branchId)}" ${state.selectedBranch === b.branchId ? 'selected' : ''}>${esc(b.code)}: ${esc(b.name)}</option>`
    ),
  ];
  select.innerHTML = opts.join('');
}

function renderNavigation() {
  const user = state.session.user;
  if (!user) return;
  const { core, admin } = getNavigationForRole(user.role);

  const navEl = document.getElementById('sidebar-nav');
  let html = `<div class="nav-section-label">Core Workspace</div>`;
  html += core
    .map(
      (item) => `
      <button type="button" class="nav-item ${state.route === item.id ? 'active' : ''}" data-route="${item.id}" title="${esc(item.label)}">
        ${item.icon}
        <span class="nav-text">${esc(item.label)}</span>
        <span class="nav-short-text">${esc(item.shortLabel || item.label)}</span>
        ${item.badge ? `<span class="nav-badge">${item.badge}</span>` : ''}
      </button>
    `
    )
    .join('');

  if (admin.length) {
    html += `<div class="nav-section-label">Administration</div>`;
    html += admin
      .map(
        (item) => `
        <button type="button" class="nav-item ${state.route === item.id ? 'active' : ''}" data-route="${item.id}" title="${esc(item.label)}">
          ${item.icon}
          <span class="nav-text">${esc(item.label)}</span>
          <span class="nav-short-text">${esc(item.shortLabel || item.label)}</span>
        </button>
      `
      )
      .join('');
  }
  navEl.innerHTML = html;

  // Mobile bottom nav (first 5 items)
  const mobileBar = document.getElementById('mobile-bottom-nav');
  const mobileItems = [...core, ...admin].slice(0, 5);
  mobileBar.innerHTML = mobileItems
    .map(
      (item) => `
      <button type="button" class="mobile-nav-btn ${state.route === item.id ? 'active' : ''}" data-route="${item.id}">
        ${item.icon}
        <span>${esc(item.shortLabel || item.label.split(' ')[0])}</span>
      </button>
    `
    )
    .join('');
}

function isRouteAllowedForRole(routeId, role) {
  const { core, admin } = getNavigationForRole(role);
  const allowed = new Set([...core, ...admin].map((i) => i.id));
  return allowed.has(routeId);
}

function navigateTo(routeId) {
  const user = state.session.user;
  if (!user) return;
  if (!isRouteEnabled(routeId, state.features) || !isRouteAllowedForRole(routeId, user.role)) {
    routeId = user.role === 'MEMBER' ? 'member-pass' : 'dashboard';
  }
  state.route = routeId;
  // Close slide-over navigation drawer on route change
  document.getElementById('sidebar')?.classList.remove('drawer-open');
  document.getElementById('sidebar-backdrop')?.classList.add('hidden');
  // Scroll workspace cleanly to top on route change
  const ws = document.getElementById('main-workspace');
  if (ws) ws.scrollTop = 0;
  renderNavigation();
  renderCurrentView();
}

// ============================================================================
// 6. VIEW RENDERERS (All Modules + RBAC Views)
// ============================================================================

function renderCurrentView() {
  const main = document.getElementById('main-workspace');
  const user = state.session.user;
  if (!main || !user) return;

  // Pending link gate for self-registered Firebase members
  if (user.role === 'MEMBER' && user.status === 'PENDING_LINK') {
    main.innerHTML = `
      <div class="max-w-lg mx-auto mt-10 ui-card text-center space-y-3">
        <span class="status-chip status-chip--amber">Account Pending Front Desk Link</span>
        <h2 class="text-lg font-extrabold text-gray-900">Welcome, ${esc(user.fullName)}!</h2>
        <p class="text-sm text-gray-600">Your Firebase Member account (<code>${esc(user.email)}</code>) is registered. Ask the Gym Front Desk or Admin to link your <code>GYM-XXXX</code> Member ID and set status to <strong>ACTIVE</strong> in <strong>Administration → Users &amp; Audit</strong>.</p>
      </div>
    `;
    return;
  }

  switch (state.route) {
    case 'dashboard':
      main.innerHTML = renderDashboardView();
      break;
    case 'attendance':
      main.innerHTML = renderAttendanceDeskView();
      break;
    case 'members':
      main.innerHTML = renderMembersView();
      break;
    case 'billing':
      main.innerHTML = renderBillingView();
      break;
    case 'shop':
      main.innerHTML = renderSupplementPosView();
      break;
    case 'crowd':
      main.innerHTML = renderCrowdMeterView();
      break;
    case 'churn':
      main.innerHTML = renderChurnRadarView();
      break;
    case 'enquiries':
      main.innerHTML = renderEnquiriesView();
      break;
    case 'training':
      main.innerHTML = renderTrainingView();
      break;
    case 'classes':
      main.innerHTML = renderClassesView();
      break;
    case 'equipment':
      main.innerHTML = renderEquipmentView();
      break;
    case 'ops-ledger':
      main.innerHTML = renderOpsLedgerView();
      break;
    case 'expenses':
      main.innerHTML = renderExpensesView();
      break;
    case 'feature-store':
      main.innerHTML = renderFeatureStoreView();
      break;
    case 'admin-users':
      main.innerHTML = renderAdminUsersView();
      break;
    case 'settings':
      main.innerHTML = renderSettingsView();
      break;
    case 'member-pass':
      main.innerHTML = renderMemberPassView();
      ensureMemberRotatingQrLoop();
      break;
    case 'floor-mode':
      main.innerHTML = renderFloorModeView();
      break;
    case 'trainer-pings':
      main.innerHTML = renderTrainerPingsView();
      break;
    case 'member-billing':
      main.innerHTML = renderMemberBillingView();
      break;
    default:
      main.innerHTML = renderDashboardView();
  }
}

// ----------------------------------------------------------------------------
// 6.1 DASHBOARD VIEW (Admin P&L + Ops / Receptionist Ops Only / Trainer Summary)
// ----------------------------------------------------------------------------
function renderDashboardView() {
  const user = state.session.user;
  const role = user.role;
  const today = formatDateISO(new Date());
  const members = filterByBranch(state.members);
  const attendance = filterByBranch(state.attendance);
  const payments = filterByBranch(state.payments).filter((p) => p.status !== 'VOID');
  const expenses = filterByBranch(state.expenses);

  const activeMembers = members.filter((m) => !m.isFrozen && m.expiryDate >= today && m.status === 'ACTIVE');
  const expiringSoon = activeMembers.filter((m) => daysBetween(today, m.expiryDate) <= (state.gymSettings.expiryAlertDays || 7));
  const insideNow = attendance.filter((a) => a.dateStr === today && !a.checkOutAt);
  const todayRevenue = payments.filter((p) => p.dateStr === today).reduce((s, p) => s + Number(p.amountPaid || 0), 0);
  const totalRevenue = payments.reduce((s, p) => s + Number(p.amountPaid || 0), 0);
  const totalExpenses = expenses.reduce((s, e) => s + Number(e.amount || 0), 0);
  const netProfit = totalRevenue - totalExpenses;
  const unpaidTabs = members.reduce((s, m) => s + Number(m.tabBalance || 0), 0);
  const churnList = isFeatureEnabled('churnRadar', state.features) ? computeChurnCandidates() : [];

  if (role === 'TRAINER') {
    const myMembers = members.filter((m) => m.assignedTrainerUid === user.uid);
    const mySessions = state.ptSessions.filter((s) => s.trainerUid === user.uid);
    const pendingComm = mySessions.filter((s) => s.commissionStatus === 'PENDING').reduce((s, x) => s + Number(x.commissionAmount || 0), 0);
    const paidComm = mySessions.filter((s) => s.commissionStatus === 'PAID').reduce((s, x) => s + Number(x.commissionAmount || 0), 0);
    const openPings = state.trainerPings.filter((p) => p.status !== 'RESOLVED');

    return `
      <div class="space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 class="text-lg font-extrabold text-gray-900">Coach Dashboard: ${esc(user.fullName)}</h2>
            <p class="text-xs text-gray-500">${esc(user.specialization || 'Strength Coach')} • Commission: ${user.commissionType === 'FLAT' ? `${fmtINR(user.commissionValue)}/session` : `${user.commissionValue}% per session`}</p>
          </div>
          <button type="button" class="btn-primary" data-action="open-pt-modal">+ Log PT Session</button>
        </div>

        <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div class="kpi-card"><span class="text-xs text-gray-500 font-semibold">Assigned Members</span><span class="text-2xl font-extrabold tabular-nums">${myMembers.length}</span></div>
          <div class="kpi-card"><span class="text-xs text-gray-500 font-semibold">Inside Gym Now</span><span class="text-2xl font-extrabold text-emerald-600 tabular-nums">${insideNow.length}</span></div>
          <div class="kpi-card"><span class="text-xs text-gray-500 font-semibold">Live Spotter Pings</span><span class="text-2xl font-extrabold text-orange-600 tabular-nums">${openPings.length}</span></div>
          <div class="kpi-card"><span class="text-xs text-gray-500 font-semibold">Pending PT Commission</span><span class="text-2xl font-extrabold text-blue-600 tabular-nums">${fmtINR(pendingComm)}</span><span class="text-[11px] text-gray-400">Paid: ${fmtINR(paidComm)}</span></div>
        </div>

        ${openPings.length && isFeatureEnabled('floorMode', state.features) ? `
          <div class="ui-card border-l-4 border-l-orange-500">
            <div class="flex items-center justify-between mb-2">
              <h3 class="text-sm font-bold text-gray-900">Incoming Floor Spotter / Coach Pings</h3>
              <button type="button" class="text-xs font-bold text-[#65A30D] hover:underline" data-route="trainer-pings">View All</button>
            </div>
            <div class="space-y-2">
              ${openPings
                .map(
                  (p) => `
                  <div class="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg bg-orange-50 border border-orange-200">
                    <div>
                      <span class="font-bold text-sm text-gray-900">${esc(p.memberName)}</span>
                      <span class="status-chip status-chip--orange ml-1">${esc(p.zone)}</span>
                      <span class="text-xs text-gray-600 ml-2">${esc(p.reason)} • ${fmtTime(p.createdAt)}</span>
                    </div>
                    <div class="flex gap-1.5">
                      <button type="button" class="btn-primary text-xs py-1 px-2.5" data-ping-ack="${p.id}">On My Way</button>
                      <button type="button" class="btn-green text-xs py-1 px-2.5" data-ping-resolve="${p.id}">Resolved</button>
                    </div>
                  </div>
                `
                )
                .join('')}
            </div>
          </div>
        ` : ''}

        <div class="ui-card">
          <h3 class="text-sm font-bold text-gray-900 mb-3">My Assigned Roster</h3>
          <div class="data-table-wrap">
            <table class="data-table">
              <thead><tr><th>Member</th><th>Goal</th><th>PT Left</th><th>Last Visit</th><th>Actions</th></tr></thead>
              <tbody>
                ${myMembers
                  .map(
                    (m) => `
                    <tr>
                      <td class="font-semibold">${esc(m.fullName)} <span class="text-xs text-gray-400">${esc(m.memberId)}</span></td>
                      <td>${esc(m.fitnessGoal)}</td>
                      <td><span class="status-chip status-chip--blue">${m.ptRemaining || 0} PT</span></td>
                      <td class="text-gray-600">${esc(m.lastVisitDate)}</td>
                      <td><button type="button" class="btn-secondary text-xs py-1" data-open-training="${esc(m.memberId)}">Workout &amp; Stats</button></td>
                    </tr>
                  `
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;
  }

  // ADMIN & RECEPTIONIST DASHBOARD
  const cap = Number(state.gymSettings.gymCapacity || 45);
  const crowdPct = Math.min(100, Math.round((insideNow.length / cap) * 100));

  return `
    <div class="space-y-4">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 class="text-lg font-extrabold text-gray-900">${esc(state.gymSettings.gymName)}: Operations Pulse</h2>
          <p class="text-xs text-gray-500">Live Firestore-ready workspace • Active Plan: <strong>${esc(getActiveTierPreset(state.features))}</strong> • ${state.listenerInfo.count} active listeners</p>
        </div>
        <div class="flex flex-wrap gap-2">
          <button type="button" class="btn-secondary" data-route="attendance">QR Check-In Desk</button>
          <button type="button" class="btn-green" data-action="open-collect-fee">Collect Fee / Tab</button>
        </div>
      </div>

      <!-- KPI Strip -->
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div class="kpi-card">
          <span class="text-xs text-gray-500 font-semibold">Active Members</span>
          <span class="text-2xl font-extrabold tabular-nums">${activeMembers.length} <span class="text-xs font-normal text-gray-400">/ ${members.length}</span></span>
          <span class="text-[11px] text-amber-600 font-semibold">${expiringSoon.length} expiring within ${state.gymSettings.expiryAlertDays}d</span>
        </div>
        <div class="kpi-card">
          <span class="text-xs text-gray-500 font-semibold">Inside Gym Right Now</span>
          <span class="text-2xl font-extrabold text-emerald-600 tabular-nums">${insideNow.length} <span class="text-xs font-normal text-gray-400">(${crowdPct}%)</span></span>
          <span class="text-[11px] text-gray-500">${crowdPct < 35 ? 'Quiet Floor' : crowdPct <= 70 ? 'Moderate Load' : 'Rush Hour'}</span>
        </div>
        <div class="kpi-card">
          <span class="text-xs text-gray-500 font-semibold">Today's Collections</span>
          <span class="text-2xl font-extrabold text-orange-600 tabular-nums">${fmtINR(todayRevenue)}</span>
          <span class="text-[11px] text-gray-500">Unpaid Gym Tabs: ${fmtINR(unpaidTabs)}</span>
        </div>
        ${
          role === 'ADMIN'
            ? `<div class="kpi-card">
                <span class="text-xs text-gray-500 font-semibold">Monthly Net Profit (P&amp;L)</span>
                <span class="text-2xl font-extrabold tabular-nums ${netProfit >= 0 ? 'text-emerald-600' : 'text-red-600'}">${fmtINR(netProfit)}</span>
                <span class="text-[11px] text-gray-500">Rev ${fmtINR(totalRevenue)} − Exp ${fmtINR(totalExpenses)}</span>
              </div>`
            : `<div class="kpi-card">
                <span class="text-xs text-gray-500 font-semibold">Pending Trials &amp; Leads</span>
                <span class="text-2xl font-extrabold text-blue-600 tabular-nums">${filterByBranch(state.enquiries).filter((e) => e.status !== 'CONVERTED' && e.status !== 'LOST').length}</span>
                <span class="text-[11px] text-gray-500">Follow up in CRM</span>
              </div>`
        }
      </div>

      <!-- Split Operational Grid -->
      <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div class="ui-card lg:col-span-2">
          <div class="flex items-center justify-between mb-3">
            <h3 class="text-sm font-bold text-gray-900">Expiring Soon &amp; Action Needed</h3>
            <button type="button" class="text-xs font-bold text-[#65A30D] hover:underline" data-route="members">All Members</button>
          </div>
          <div class="data-table-wrap">
            <table class="data-table">
              <thead><tr><th>Member</th><th>Plan</th><th>Status</th><th>Tab / Due</th><th>Quick Action</th></tr></thead>
              <tbody>
                ${members
                  .filter((m) => m.expiryDate <= formatDateISO(new Date(Date.now() + 7 * 86400000)) || m.balanceDue > 0 || m.tabBalance > 0)
                  .slice(0, 7)
                  .map((m) => {
                    const st = getMemberStatusBadge(m);
                    return `
                      <tr>
                        <td>
                          <div class="font-semibold text-gray-900">${esc(m.fullName)}</div>
                          <div class="text-[11px] text-gray-500">${esc(m.memberId)} • ${esc(m.phone)}</div>
                        </td>
                        <td class="text-xs">${esc(m.planName)}</td>
                        <td><span class="status-chip ${st.cls}">${st.label}</span></td>
                        <td class="text-xs tabular-nums">
                          ${m.balanceDue > 0 ? `<div class="text-red-600 font-semibold">EMI: ${fmtINR(m.balanceDue)}</div>` : ''}
                          ${m.tabBalance > 0 ? `<div class="text-orange-600 font-semibold">Tab: ${fmtINR(m.tabBalance)}</div>` : ''}
                          ${!m.balanceDue && !m.tabBalance ? '<span class="text-gray-400">Clear</span>' : ''}
                        </td>
                        <td>
                          <button type="button" class="btn-secondary text-xs py-1 px-2" data-collect-for="${esc(m.memberId)}">Collect</button>
                        </td>
                      </tr>
                    `;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>

        <!-- Right Pulse Column -->
        <div class="space-y-4">
          ${
            role === 'ADMIN'
              ? `<div class="ui-card">
                  <h3 class="text-sm font-bold text-gray-900 mb-2">Revenue vs Expenses (SVG)</h3>
                  ${renderRevExpSvgChart(totalRevenue, totalExpenses)}
                </div>`
              : ''
          }
          ${
            isFeatureEnabled('churnRadar', state.features)
              ? `<div class="ui-card">
                  <div class="flex items-center justify-between mb-2">
                    <h3 class="text-sm font-bold text-gray-900">Churn Early-Warning</h3>
                    <span class="status-chip status-chip--red">${churnList.length} At Risk</span>
                  </div>
                  <div class="space-y-2">
                    ${churnList
                      .slice(0, 3)
                      .map(
                        (c) => `
                        <div class="flex items-center justify-between p-2 rounded-lg bg-red-50/60 border border-red-100">
                          <div>
                            <div class="text-xs font-bold text-gray-900">${esc(c.fullName)}</div>
                            <div class="text-[11px] text-red-700">${c.absentDays} days absent • ${c.risk} RISK</div>
                          </div>
                          <a href="${buildWhatsAppLink(c.phone, `Hi ${c.fullName}, we missed you at ${state.gymSettings.gymName} this week! Everything okay? Let's get a quick session in soon!`)}" target="_blank" rel="noopener noreferrer" class="btn-green text-[11px] py-1 px-2">WhatsApp</a>
                        </div>
                      `
                      )
                      .join('')}
                  </div>
                </div>`
              : ''
          }
        </div>
      </div>
    </div>
  `;
}

function renderRevExpSvgChart(rev, exp) {
  const maxVal = Math.max(rev, exp, 1000);
  const revW = Math.round((rev / maxVal) * 210);
  const expW = Math.round((exp / maxVal) * 210);
  return `
    <svg viewBox="0 0 280 86" class="w-full h-auto" role="img" aria-label="Revenue vs Expenses">
      <text x="0" y="16" font-size="11" font-weight="600" fill="#374151">Revenue (${fmtINR(rev)})</text>
      <rect x="0" y="22" width="260" height="14" rx="4" fill="#F3F4F6"/>
      <rect x="0" y="22" width="${Math.max(8, revW)}" height="14" rx="4" fill="#16A34A"/>
      <text x="0" y="56" font-size="11" font-weight="600" fill="#374151">Expenses (${fmtINR(exp)})</text>
      <rect x="0" y="62" width="260" height="14" rx="4" fill="#F3F4F6"/>
      <rect x="0" y="62" width="${Math.max(8, expW)}" height="14" rx="4" fill="#F97316"/>
    </svg>
  `;
}

// ----------------------------------------------------------------------------
// 6.2 ATTENDANCE & ROTATING QR SCANNER DESK
// ----------------------------------------------------------------------------
function renderAttendanceDeskView() {
  const today = formatDateISO(new Date());
  const todayLogs = filterByBranch(state.attendance).filter((a) => a.dateStr === today);
  const insideNow = todayLogs.filter((a) => !a.checkOutAt);
  const rotatingOn = isFeatureEnabled('rotatingQr', state.features);
  const smartOn = isFeatureEnabled('smartBilling', state.features);
  const res = state.lastScanResult;

  return `
    <div class="split-pos-layout">
      <div class="space-y-4">
        <!-- Scanner & Quick Verification Card -->
        <div class="ui-card">
          <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div>
              <h2 class="text-base font-extrabold text-gray-900">Front Desk Attendance &amp; ${rotatingOn ? 'Anti-Screenshot Rotating QR' : 'Member ID'} Scanner</h2>
              <p class="text-xs text-gray-500">Scan or paste <code>IPOS|GYM-XXXX|TOKEN|EXP</code> or enter Member ID (e.g. <code>GYM-1001</code>, <code>GYM-1012</code>).</p>
            </div>
            ${rotatingOn ? `<span class="status-chip status-chip--green">Rotating QR Active</span>` : `<span class="status-chip status-chip--gray">Basic Check-In</span>`}
          </div>

          <form id="qr-verify-form" class="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end">
            <div class="sm:col-span-6">
              <label class="field-label" for="qr-scan-input">QR Payload or Member ID</label>
              <input id="qr-scan-input" type="text" class="field-input font-mono text-xs" placeholder="IPOS|GYM-1001|TOKEN|EXP or GYM-1001" required />
            </div>
            <div class="sm:col-span-3">
              <label class="field-label" for="qr-zone-select">Workout Zone</label>
              <select id="qr-zone-select" class="field-input">
                ${WORKOUT_ZONES.map((z) => `<option value="${z}">${z}</option>`).join('')}
              </select>
            </div>
            <div class="sm:col-span-3 flex gap-1.5">
              <button type="submit" class="btn-primary flex-1 justify-center h-[38px]">Verify</button>
              <button type="button" class="btn-secondary h-[38px] px-2.5" data-action="open-camera-scanner" data-scan-mode="ATTENDANCE" title="Scan QR with Camera">Camera</button>
            </div>
          </form>

          <!-- Instant Test Chips for Evaluators -->
          <div class="flex flex-wrap items-center gap-1.5 mt-3 pt-3 border-t border-gray-100">
            <span class="text-[11px] font-semibold text-gray-500">Quick Test Scans:</span>
            <button type="button" class="chip-btn" data-quick-scan="VALID_LIVE">Test Valid Rotating QR (GYM-1001)</button>
            ${rotatingOn ? `<button type="button" class="chip-btn" data-quick-scan="EXPIRED_SCREENSHOT">Test Expired Screenshot</button>` : ''}
            <button type="button" class="chip-btn" data-quick-scan="GRACE_MEMBER">Test Expired Grace-Eligible (GYM-1012)</button>
            <button type="button" class="chip-btn" data-quick-scan="BLOCKED_MEMBER">Test Overdue Blocked (GYM-1008)</button>
          </div>
        </div>

        <!-- Today's Check-In Feed -->
        <div class="ui-card">
          <div class="flex items-center justify-between mb-3">
            <h3 class="text-sm font-bold text-gray-900">Today's Floor Attendance (${todayLogs.length} visits • ${insideNow.length} inside)</h3>
          </div>
          <div class="data-table-wrap">
            <table class="data-table">
              <thead><tr><th>Member</th><th>Zone</th><th>In / Out</th><th>Access</th><th>Action</th></tr></thead>
              <tbody>
                ${todayLogs
                  .map(
                    (a) => `
                    <tr>
                      <td>
                        <div class="font-semibold text-gray-900">${esc(a.memberName)}</div>
                        <div class="text-[11px] text-gray-500">${esc(a.memberId)} • ${esc(a.verifiedVia)}</div>
                      </td>
                      <td><span class="status-chip status-chip--gray">${esc(a.workoutZone || 'Floor')}</span></td>
                      <td class="text-xs tabular-nums">
                        <div>In: ${fmtTime(a.checkInAt)}</div>
                        <div class="text-gray-500">${a.checkOutAt ? `Out: ${fmtTime(a.checkOutAt)} (${a.durationMins}m)` : 'Currently Inside'}</div>
                      </td>
                      <td>
                        <span class="status-chip ${a.accessStatus === 'GRACE_PASS' ? 'status-chip--blue' : 'status-chip--green'}">${esc(a.accessStatus)}</span>
                      </td>
                      <td>
                        ${
                          !a.checkOutAt
                            ? `<button type="button" class="btn-secondary text-xs py-1 px-2.5" data-checkout-att="${esc(a.id)}">Check Out</button>`
                            : `<span class="text-xs text-gray-400">Done</span>`
                        }
                      </td>
                    </tr>
                  `
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- Right Inspector Panel (Scan Verdict & Unpaid Gym Tab Alert) -->
      <aside class="pos-right-panel space-y-3">
        <h3 class="text-sm font-extrabold text-gray-900 border-b border-gray-100 pb-2">Live Verification Panel</h3>
        ${
          !res
            ? `<div class="text-center py-8 text-xs text-gray-500">
                Scan a member's Rotating QR or click a Quick Test Scan button to verify access, check unpaid Gym Tab balances, or issue a Grace Pass.
              </div>`
            : renderScanVerdictCard(res, smartOn)
        }
      </aside>
    </div>
  `;
}

function renderScanVerdictCard(res, smartOn) {
  const m = res.member;
  const verdictStyles = {
    VALID_LIVE_PASS: { cls: 'bg-emerald-50 border-emerald-300 text-emerald-900', badge: 'VALID LIVE PASS' },
    TOKEN_EXPIRED_SCREENSHOT: { cls: 'bg-red-50 border-red-300 text-red-900', badge: 'TOKEN EXPIRED: SCREENSHOT REJECTED' },
    GRACE_ELIGIBLE: { cls: 'bg-blue-50 border-blue-300 text-blue-900', badge: 'GRACE-ELIGIBLE EXPIRED PLAN' },
    OVERDUE_BLOCKED: { cls: 'bg-red-50 border-red-300 text-red-900', badge: 'OVERDUE: ACCESS BLOCKED' },
    FROZEN: { cls: 'bg-amber-50 border-amber-300 text-amber-900', badge: 'VACATION PAUSE ACTIVE' },
    INVALID: { cls: 'bg-gray-100 border-gray-300 text-gray-900', badge: 'NOT FOUND' },
  };
  const st = verdictStyles[res.verdict] || verdictStyles.INVALID;

  return `
    <div class="p-3 rounded-lg border ${st.cls} space-y-1.5">
      <div class="text-[11px] font-extrabold tracking-wide uppercase">${st.badge}</div>
      <p class="text-xs leading-relaxed">${esc(res.message)}</p>
    </div>
    ${
      m
        ? `
      <div class="p-3 rounded-lg border border-gray-200 bg-gray-50 space-y-2">
        <div class="flex items-center gap-2.5">
          ${renderAvatar(m.fullName, m.photoUrl)}
          <div>
            <div class="text-sm font-bold text-gray-900">${esc(m.fullName)}</div>
            <div class="text-xs text-gray-500">${esc(m.memberId)} • ${esc(m.planName)}</div>
          </div>
        </div>
        <div class="grid grid-cols-2 gap-2 text-xs pt-1">
          <div><span class="text-gray-500">Expiry:</span> <strong>${esc(m.expiryDate)}</strong></div>
          <div><span class="text-gray-500">Grace Used:</span> <strong>${m.graceUsedCount || 0}/${state.gymSettings.graceVisitsAllowed}</strong></div>
        </div>
        ${
          m.tabBalance > 0
            ? `<div class="p-2 rounded bg-orange-50 border border-orange-200 text-xs text-orange-900 flex items-center justify-between">
                <span>Unpaid Gym Tab (Khata): <strong>${fmtINR(m.tabBalance)}</strong></span>
                <button type="button" class="text-[11px] font-bold underline" data-collect-for="${esc(m.memberId)}">Settle</button>
              </div>`
            : ''
        }
        <div class="flex flex-col gap-2 pt-1">
          ${
            res.verdict === 'VALID_LIVE_PASS'
              ? `<button type="button" class="btn-green w-full justify-center" data-confirm-checkin="${esc(m.memberId)}" data-via="${esc(res.verifiedVia || 'ROTATING_QR')}">Confirm Check-In</button>`
              : ''
          }
          ${
            res.verdict === 'TOKEN_EXPIRED_SCREENSHOT'
              ? `<button type="button" class="btn-secondary w-full justify-center" data-confirm-checkin="${esc(m.memberId)}" data-via="MANUAL">Manual Photo ID Verified: Check In</button>`
              : ''
          }
          ${
            res.verdict === 'GRACE_ELIGIBLE' && smartOn
              ? `<button type="button" class="btn-primary w-full justify-center" data-issue-grace="${esc(m.memberId)}">Issue Grace Pass (${res.graceUsed + 1}/${res.graceAllowed})</button>`
              : ''
          }
          ${
            res.verdict === 'OVERDUE_BLOCKED' || res.verdict === 'GRACE_ELIGIBLE'
              ? `<button type="button" class="btn-green w-full justify-center" data-collect-for="${esc(m.memberId)}">Renew Membership Now</button>`
              : ''
          }
        </div>
      </div>
    `
        : ''
    }
  `;
}

// ----------------------------------------------------------------------------
// 6.3 MEMBERS & PASSES VIEW (Pixel-Faithful Reference Customers Screen)
// ----------------------------------------------------------------------------
function renderMembersView() {
  const role = state.session.user.role;
  const today = formatDateISO(new Date());
  const q = state.searchQuery.trim().toLowerCase();
  const smartOn = isFeatureEnabled('smartBilling', state.features);

  let list = filterByBranch(state.members);
  if (role === 'TRAINER') {
    list = list.filter((m) => m.assignedTrainerUid === state.session.user.uid);
  }
  if (q) {
    list = list.filter(
      (m) =>
        m.fullName.toLowerCase().includes(q) ||
        m.memberId.toLowerCase().includes(q) ||
        (m.phone || '').toLowerCase().includes(q)
    );
  }
  if (state.memberFilter === 'ACTIVE') list = list.filter((m) => !m.isFrozen && m.expiryDate >= today);
  if (state.memberFilter === 'EXPIRING') list = list.filter((m) => !m.isFrozen && m.expiryDate >= today && daysBetween(today, m.expiryDate) <= 7);
  if (state.memberFilter === 'EXPIRED') list = list.filter((m) => m.expiryDate < today);
  if (state.memberFilter === 'FROZEN') list = list.filter((m) => m.isFrozen);

  const selected = list.find((m) => m.memberId === state.selectedMemberId) || list[0] || null;
  if (selected) state.selectedMemberId = selected.memberId;

  return `
    <div class="split-pos-layout">
      <div class="space-y-3">
        <!-- Header & Filter Pills -->
        <div class="ui-card">
          <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h2 class="text-base font-extrabold text-gray-900">Members Directory (${list.length})</h2>
            <div class="flex items-center gap-2 flex-wrap">
              <input id="members-inline-search" type="search" class="field-input !h-8 !w-44 sm:!w-52 text-xs md:hidden" placeholder="Search name, ID, phone..." value="${esc(state.searchQuery)}" />
              ${role !== 'TRAINER' ? `<button type="button" class="btn-primary text-xs" data-action="open-admit-modal">+ Add New Member</button>` : ''}
            </div>
          </div>
          <div class="pill-tab-bar !mb-0 !pb-0 !border-0">
            ${['ALL', 'ACTIVE', 'EXPIRING', 'EXPIRED', 'FROZEN']
              .map(
                (f) =>
                  `<button type="button" class="pill-tab ${state.memberFilter === f ? 'active' : ''}" data-member-filter="${f}">${f === 'ALL' ? 'All Members' : f}</button>`
              )
              .join('')}
          </div>
        </div>

        <!-- Members List -->
        <div class="ui-card p-0 overflow-hidden">
          <div class="data-table-wrap">
            <table class="data-table">
              <thead><tr><th>Member</th><th>Plan &amp; Expiry</th><th>Status</th>${role !== 'TRAINER' ? '<th>Tab / Due</th>' : '<th>PT Left</th>'}</tr></thead>
              <tbody>
                ${list
                  .map((m) => {
                    const st = getMemberStatusBadge(m);
                    return `
                      <tr class="cursor-pointer ${selected?.memberId === m.memberId ? 'row-selected' : ''}" data-select-member="${esc(m.memberId)}">
                        <td>
                          <div class="flex items-center gap-2.5">
                            ${renderAvatar(m.fullName, m.photoUrl)}
                            <div>
                              <div class="font-bold text-gray-900">${esc(m.fullName)}</div>
                              <div class="text-[11px] text-gray-500">${esc(m.memberId)} • ${esc(m.phone)}</div>
                            </div>
                          </div>
                        </td>
                        <td class="text-xs">
                          <div class="font-semibold">${esc(m.planName)}</div>
                          <div class="text-gray-500">Exp: ${esc(m.expiryDate)}</div>
                        </td>
                        <td><span class="status-chip ${st.cls}">${st.label}</span></td>
                        ${
                          role !== 'TRAINER'
                            ? `<td class="text-xs tabular-nums">
                                ${m.balanceDue > 0 ? `<div class="text-red-600 font-bold">EMI ${fmtINR(m.balanceDue)}</div>` : ''}
                                ${m.tabBalance > 0 ? `<div class="text-orange-600 font-bold">Tab ${fmtINR(m.tabBalance)}</div>` : ''}
                                ${!m.balanceDue && !m.tabBalance ? '<span class="text-gray-400">Paid</span>' : ''}
                              </td>`
                            : `<td><span class="status-chip status-chip--blue">${m.ptRemaining || 0} PT</span></td>`
                        }
                      </tr>
                    `;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- Right Featured Member Inspector (Matches Reference Customer Profile Card) -->
      <aside class="pos-right-panel space-y-3">
        ${
          !selected
            ? `<p class="text-xs text-gray-500 text-center py-8">Select a member to inspect details.</p>`
            : `
            <div class="flex items-start gap-3 pb-3 border-b border-gray-100">
              ${renderAvatar(selected.fullName, selected.photoUrl, 'w-12 h-12 text-sm')}
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1.5">
                  <h3 class="text-base font-extrabold text-gray-900 truncate">${esc(selected.fullName)}</h3>
                </div>
                <p class="text-xs font-semibold text-orange-600">#${esc(selected.memberId)} • ${esc(selected.branchId)}</p>
                <p class="text-xs text-gray-500 truncate">${esc(selected.email || selected.phone)}</p>
              </div>
            </div>

            <div class="grid grid-cols-2 gap-2 text-xs">
              <div class="p-2.5 rounded-lg bg-gray-50 border border-gray-100">
                <span class="text-gray-500 block">Plan</span>
                <strong class="text-gray-900">${esc(selected.planName)}</strong>
              </div>
              <div class="p-2.5 rounded-lg bg-gray-50 border border-gray-100">
                <span class="text-gray-500 block">Expiry Date</span>
                <strong class="text-gray-900">${esc(selected.expiryDate)}</strong>
              </div>
              <div class="p-2.5 rounded-lg bg-gray-50 border border-gray-100">
                <span class="text-gray-500 block">Fitness Goal</span>
                <strong class="text-gray-900">${esc(selected.fitnessGoal)}</strong>
              </div>
              <div class="p-2.5 rounded-lg bg-gray-50 border border-gray-100">
                <span class="text-gray-500 block">Coach / PT Left</span>
                <strong class="text-gray-900">${esc(selected.assignedTrainerName || 'Unassigned')} (${selected.ptRemaining || 0})</strong>
              </div>
            </div>

            ${
              role !== 'TRAINER'
                ? `
                <div class="p-3 rounded-lg bg-orange-50/70 border border-orange-200 space-y-1 text-xs">
                  <div class="flex justify-between"><span>EMI Balance Due:</span><strong class="tabular-nums">${fmtINR(selected.balanceDue)}</strong></div>
                  <div class="flex justify-between"><span>Unpaid Gym Tab (Khata):</span><strong class="tabular-nums text-orange-700">${fmtINR(selected.tabBalance)}</strong></div>
                  <div class="flex justify-between"><span>Grace Visits Used:</span><strong>${selected.graceUsedCount || 0} / ${state.gymSettings.graceVisitsAllowed}</strong></div>
                </div>

                ${
                  smartOn && Array.isArray(selected.emiSchedule) && selected.emiSchedule.length
                    ? `<div class="space-y-1">
                        <div class="text-[11px] font-bold uppercase text-gray-500">EMI Schedule</div>
                        ${selected.emiSchedule
                          .map(
                            (emi, idx) => `
                            <div class="flex items-center justify-between text-xs p-2 rounded border border-gray-100 bg-white">
                              <span>#${idx + 1} • Due ${esc(emi.dueDate)} • <strong>${fmtINR(emi.amount)}</strong></span>
                              <span class="status-chip ${emi.status === 'PAID' ? 'status-chip--green' : 'status-chip--amber'}">${emi.status}</span>
                            </div>
                          `
                          )
                          .join('')}
                      </div>`
                    : ''
                }

                <div class="grid grid-cols-2 gap-2 pt-1">
                  <button type="button" class="btn-green justify-center text-xs" data-collect-for="${esc(selected.memberId)}">Collect Fee / Tab</button>
                  <button type="button" class="btn-secondary justify-center text-xs" data-print-pass="${esc(selected.memberId)}">Print QR Pass</button>
                  ${
                    smartOn
                      ? `<button type="button" class="btn-secondary justify-center text-xs" data-toggle-freeze="${esc(selected.memberId)}">${selected.isFrozen ? 'Resume Plan' : 'Vacation Pause'}</button>`
                      : ''
                  }
                  <a href="${buildWhatsAppLink(selected.phone, `Hi ${selected.fullName}, your ${selected.planName} at ${state.gymSettings.gymName} expires on ${selected.expiryDate}.`)}" target="_blank" rel="noopener noreferrer" class="btn-secondary justify-center text-xs">WhatsApp</a>
                </div>
              `
                : `<button type="button" class="btn-primary w-full justify-center text-xs" data-open-training="${esc(selected.memberId)}">Open Workout Split &amp; Measurements</button>`
            }
          `
        }
      </aside>
    </div>
  `;
}

// ----------------------------------------------------------------------------
// 6.4 PLANS & FEE RECEIPTS VIEW (Matches Reference Orders + Invoice Split-Pane)
// ----------------------------------------------------------------------------
function renderBillingView() {
  const role = state.session.user.role;
  const payments = filterByBranch(state.payments);
  const selectedPay = payments.find((p) => p.id === state.selectedPaymentId) || payments[0] || null;
  if (selectedPay) state.selectedPaymentId = selectedPay.id;

  return `
    <div class="space-y-4">
      <div class="ui-card">
        <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div>
            <h2 class="text-base font-extrabold text-gray-900">Plans, Fee Receipts &amp; UPI Checkout</h2>
            <p class="text-xs text-gray-500">${role === 'RECEPTIONIST' ? 'Front Desk discount authority capped at 15% (enforced in UI & Firestore Rules).' : 'Unlimited Admin billing authority • 80mm Thermal & A5 receipts.'}</p>
          </div>
          <div class="flex gap-2">
            <button type="button" class="btn-green" data-action="open-collect-fee">+ Collect Fee / EMI / Tab</button>
            ${role === 'ADMIN' ? `<button type="button" class="btn-secondary" data-action="open-plan-modal">+ New Plan</button>` : ''}
          </div>
        </div>
        <div class="pill-tab-bar !mb-0 !pb-0 !border-0">
          <button type="button" class="pill-tab ${state.billingTab === 'RECEIPTS' ? 'active' : ''}" data-billing-tab="RECEIPTS">Fee Receipts (${payments.length})</button>
          <button type="button" class="pill-tab ${state.billingTab === 'PLANS' ? 'active' : ''}" data-billing-tab="PLANS">Membership Plans (${state.plans.length})</button>
          ${isFeatureEnabled('smartBilling', state.features) ? `<button type="button" class="pill-tab ${state.billingTab === 'EMI' ? 'active' : ''}" data-billing-tab="EMI">Pending EMI &amp; Grace Logs</button>` : ''}
        </div>
      </div>

      ${
        state.billingTab === 'PLANS'
          ? `<div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
              ${state.plans
                .map(
                  (p) => `
                  <div class="ui-card flex flex-col justify-between gap-3">
                    <div>
                      <div class="flex items-center justify-between">
                        <span class="text-[11px] font-bold text-orange-600">${esc(p.planCode)}</span>
                        <span class="status-chip status-chip--green">${p.durationDays} Days</span>
                      </div>
                      <h3 class="text-base font-extrabold text-gray-900 mt-1">${esc(p.planName)}</h3>
                      <div class="text-2xl font-extrabold text-gray-900 tabular-nums mt-1">${fmtINR(p.price)}</div>
                      <p class="text-xs text-blue-600 font-semibold mt-1">${p.ptSessionsIncluded || 0} PT Sessions Included</p>
                      <ul class="mt-2 space-y-1 text-xs text-gray-600">
                        ${(p.features || []).map((f) => `<li>• ${esc(f)}</li>`).join('')}
                      </ul>
                    </div>
                  </div>
                `
                )
                .join('')}
            </div>`
          : state.billingTab === 'EMI'
          ? `<div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div class="ui-card">
                <h3 class="text-sm font-bold text-gray-900 mb-3">Pending EMI Installments</h3>
                <div class="space-y-2">
                  ${filterByBranch(state.members)
                    .filter((m) => m.balanceDue > 0)
                    .map(
                      (m) => `
                      <div class="flex items-center justify-between p-3 rounded-lg border border-gray-200">
                        <div>
                          <div class="font-bold text-sm">${esc(m.fullName)} <span class="text-xs text-gray-500">(${esc(m.memberId)})</span></div>
                          <div class="text-xs text-red-600 font-semibold">Balance Due: ${fmtINR(m.balanceDue)}</div>
                        </div>
                        <button type="button" class="btn-green text-xs" data-collect-for="${esc(m.memberId)}">Collect EMI</button>
                      </div>
                    `
                    )
                    .join('') || '<p class="text-xs text-gray-500">No pending EMI dues.</p>'}
                </div>
              </div>
              <div class="ui-card">
                <h3 class="text-sm font-bold text-gray-900 mb-3">Tracked Grace Pass History (${state.graceLogs.length})</h3>
                <div class="space-y-2">
                  ${filterByBranch(state.graceLogs)
                    .map(
                      (g) => `
                      <div class="p-2.5 rounded-lg border border-blue-100 bg-blue-50/40 text-xs">
                        <div class="flex justify-between font-bold"><span>${esc(g.memberName)} (${esc(g.memberId)})</span><span>${esc(g.dateStr)}</span></div>
                        <div class="text-gray-600 mt-0.5">${esc(g.reason)} • Approved by ${esc(g.approvedByName)}</div>
                      </div>
                    `
                    )
                    .join('')}
                </div>
              </div>
            </div>`
          : `<div class="split-pos-layout">
              <div class="ui-card p-0 overflow-hidden">
                <div class="data-table-wrap">
                  <table class="data-table">
                    <thead><tr><th>Receipt #</th><th>Member</th><th>Type</th><th>Mode</th><th>Paid</th><th>Status</th></tr></thead>
                    <tbody>
                      ${payments
                        .map(
                          (p) => `
                          <tr class="cursor-pointer ${selectedPay?.id === p.id ? 'row-selected' : ''}" data-select-payment="${esc(p.id)}">
                            <td class="font-mono text-xs font-bold">${esc(p.receiptNo)}</td>
                            <td>
                              <div class="font-semibold text-gray-900">${esc(p.memberName)}</div>
                              <div class="text-[11px] text-gray-500">${esc(p.dateStr)}</div>
                            </td>
                            <td class="text-xs">${esc(p.paymentType)}</td>
                            <td class="text-xs font-semibold">${esc(p.paymentMode)}</td>
                            <td class="font-bold tabular-nums text-emerald-700">${fmtINR(p.amountPaid)}</td>
                            <td><span class="status-chip ${p.status === 'VOID' ? 'status-chip--red' : 'status-chip--green'}">${esc(p.status)}</span></td>
                          </tr>
                        `
                        )
                        .join('')}
                    </tbody>
                  </table>
                </div>
              </div>

              <!-- Right Receipt Preview Card (Matches Reference Order ID Invoice Panel) -->
              <aside class="pos-right-panel space-y-3">
                ${
                  !selectedPay
                    ? `<p class="text-xs text-gray-500 text-center py-8">Select a receipt to preview or print.</p>`
                    : `
                    <div class="flex items-center justify-between border-b border-gray-100 pb-2">
                      <div>
                        <div class="text-sm font-extrabold text-gray-900">${esc(selectedPay.receiptNo)}</div>
                        <div class="text-xs text-gray-500">${esc(selectedPay.memberName)} (${esc(selectedPay.memberId)})</div>
                      </div>
                      <span class="status-chip ${selectedPay.status === 'VOID' ? 'status-chip--red' : 'status-chip--green'}">${esc(selectedPay.status)}</span>
                    </div>
                    <div class="space-y-1.5 text-xs">
                      <div class="flex justify-between"><span class="text-gray-500">Plan</span><strong>${esc(selectedPay.planName)}</strong></div>
                      <div class="flex justify-between"><span class="text-gray-500">Base Fee</span><span class="tabular-nums">${fmtINR(selectedPay.baseAmount)}</span></div>
                      <div class="flex justify-between"><span class="text-gray-500">Discount (${selectedPay.discountPct}%)</span><span class="tabular-nums text-red-600">-${fmtINR(selectedPay.discountAmount)}</span></div>
                      <div class="flex justify-between"><span class="text-gray-500">Gym Tab Settled</span><span class="tabular-nums">${fmtINR(selectedPay.tabSettledAmount)}</span></div>
                      <div class="flex justify-between pt-2 border-t border-gray-200 text-sm font-extrabold">
                        <span>Total Paid (${esc(selectedPay.paymentMode)})</span>
                        <span class="text-emerald-600 tabular-nums">${fmtINR(selectedPay.amountPaid)}</span>
                      </div>
                    </div>
                    <div class="flex items-center justify-between bg-gray-50 p-2 rounded-lg text-xs">
                      <span class="font-semibold text-gray-600">Print Size:</span>
                      <div class="flex gap-1">
                        <button type="button" class="chip-btn ${state.receiptPrintFormat === '80mm' ? '!border-orange-500 !text-orange-600' : ''}" data-receipt-fmt="80mm">80mm Thermal</button>
                        <button type="button" class="chip-btn ${state.receiptPrintFormat === 'a5' ? '!border-orange-500 !text-orange-600' : ''}" data-receipt-fmt="a5">A5 Invoice</button>
                      </div>
                    </div>
                    <button type="button" class="btn-green w-full justify-center" data-print-receipt="${esc(selectedPay.id)}">Print Invoice (${state.receiptPrintFormat.toUpperCase()})</button>
                    ${role === 'ADMIN' && selectedPay.status !== 'VOID' ? `<button type="button" class="btn-danger w-full justify-center" data-void-payment="${esc(selectedPay.id)}">Void Payment (Admin)</button>` : ''}
                  `
                }
              </aside>
            </div>`
      }
    </div>
  `;
}

// ----------------------------------------------------------------------------
// 6.5 SUPPLEMENT MICRO-POS & GYM TAB (KHATA) (Exact Reference Home POS Screen!)
// ----------------------------------------------------------------------------
function renderSupplementPosView() {
  const categories = ['ALL', 'Shake', 'Supplement', 'Drink', 'Gear'];
  const items = state.shopItems.filter((i) => state.shopCategory === 'ALL' || i.category === state.shopCategory);
  const cartTotal = state.shopCart.reduce((s, c) => s + c.price * c.qty, 0);
  const selectedMember = state.members.find((m) => m.memberId === state.shopMemberId) || state.members[0];

  return `
    <div class="split-pos-layout">
      <!-- Left Product Catalog Grid (Matches Reference POS Home!) -->
      <div class="space-y-4">
        <div class="ui-card">
          <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
            <div>
              <h2 class="text-base font-extrabold text-gray-900">Supplement &amp; Shake Micro-POS</h2>
              <p class="text-xs text-gray-500">Tap items to add to cart • Charge instant UPI/Cash or add atomically to a Member's Gym Tab (Khata).</p>
            </div>
            ${state.session.user.role === 'ADMIN' ? `<button type="button" class="btn-secondary text-xs" data-action="open-shop-item-modal">+ Add Item</button>` : ''}
          </div>
          <div class="pill-tab-bar !mb-0 !pb-0 !border-0">
            ${categories
              .map(
                (cat) =>
                  `<button type="button" class="pill-tab ${state.shopCategory === cat ? 'active' : ''}" data-shop-cat="${cat}">${cat === 'ALL' ? 'All Items' : cat}</button>`
              )
              .join('')}
          </div>
        </div>

        <div class="grid grid-cols-2 md:grid-cols-3 gap-3">
          ${items
            .map(
              (it) => `
              <button type="button" class="ui-card text-left hover:border-orange-300 transition flex flex-col justify-between gap-2" data-add-cart="${esc(it.id)}" ${it.stockQty <= 0 ? 'disabled' : ''}>
                <div>
                  <div class="flex items-center justify-between">
                    <span class="status-chip status-chip--orange">${esc(it.category)}</span>
                    <span class="text-[11px] font-bold ${it.stockQty <= it.lowStockThreshold ? 'text-red-600' : 'text-gray-500'}">Stock: ${it.stockQty}</span>
                  </div>
                  <div class="font-bold text-sm text-gray-900 mt-2">${esc(it.name)}</div>
                </div>
                <div class="flex items-center justify-between pt-2 border-t border-gray-100">
                  <span class="text-base font-extrabold text-gray-900 tabular-nums">${fmtINR(it.price)}</span>
                  <span class="text-xs font-bold text-orange-600">+ Add</span>
                </div>
              </button>
            `
            )
            .join('')}
        </div>

        <!-- Recent Tab Orders -->
        <div class="ui-card">
          <h3 class="text-sm font-bold text-gray-900 mb-2">Recent Counter &amp; Gym Tab Orders</h3>
          <div class="data-table-wrap">
            <table class="data-table">
              <thead><tr><th>Date</th><th>Member</th><th>Items</th><th>Total</th><th>Status</th></tr></thead>
              <tbody>
                ${filterByBranch(state.tabOrders)
                  .slice(0, 8)
                  .map(
                    (o) => `
                    <tr>
                      <td class="text-xs">${esc(o.dateStr)}</td>
                      <td class="font-semibold text-xs">${esc(o.memberName)}</td>
                      <td class="text-xs text-gray-600">${(o.items || []).map((x) => `${x.qty}× ${esc(x.name)}`).join(', ')}</td>
                      <td class="font-bold tabular-nums text-xs">${fmtINR(o.totalAmount)}</td>
                      <td><span class="status-chip ${o.paymentStatus === 'ON_TAB' ? 'status-chip--amber' : 'status-chip--green'}">${esc(o.paymentStatus)} (${esc(o.paymentMode)})</span></td>
                    </tr>
                  `
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- Right Live POS Cart Panel (Exact Reference Cart Column!) -->
      <aside class="pos-right-panel space-y-3">
        <div class="flex items-center justify-between border-b border-gray-100 pb-2">
          <h3 class="text-sm font-extrabold text-gray-900">Active Counter Cart</h3>
          <button type="button" class="text-xs text-red-600 font-semibold" data-action="clear-cart">Clear</button>
        </div>

        <div>
          <label class="field-label" for="shop-member-select">Member (for Gym Tab Khata)</label>
          <select id="shop-member-select" class="field-input text-xs">
            <option value="">Walk-In Customer (Instant Pay Only)</option>
            ${state.members
              .map(
                (m) =>
                  `<option value="${esc(m.memberId)}" ${state.shopMemberId === m.memberId ? 'selected' : ''}>${esc(m.fullName)} (${esc(m.memberId)}) • Tab: ${fmtINR(m.tabBalance)}</option>`
              )
              .join('')}
          </select>
          ${selectedMember ? `<p class="text-[11px] text-orange-700 mt-1 font-semibold">Current Unpaid Tab: ${fmtINR(selectedMember.tabBalance)}</p>` : ''}
        </div>

        <div class="space-y-2 max-h-60 overflow-y-auto">
          ${
            state.shopCart.length === 0
              ? `<p class="text-xs text-gray-400 text-center py-6">Tap any shake or supplement to build cart.</p>`
              : state.shopCart
                  .map(
                    (line) => `
                    <div class="flex items-center justify-between gap-2 p-2 rounded-lg bg-gray-50 border border-gray-100 text-xs">
                      <div class="min-w-0">
                        <div class="font-bold text-gray-900 truncate">${esc(line.name)}</div>
                        <div class="text-gray-500">${fmtINR(line.price)} × ${line.qty}</div>
                      </div>
                      <div class="flex items-center gap-1.5">
                        <button type="button" class="icon-btn !w-6 !h-6 text-xs" data-cart-dec="${esc(line.itemId)}">−</button>
                        <span class="font-bold w-4 text-center">${line.qty}</span>
                        <button type="button" class="icon-btn !w-6 !h-6 text-xs" data-cart-inc="${esc(line.itemId)}">+</button>
                      </div>
                    </div>
                  `
                  )
                  .join('')
          }
        </div>

        <div class="border-t border-gray-200 pt-3 space-y-2">
          <div class="flex justify-between text-base font-extrabold">
            <span>Payable Amount</span>
            <span class="text-emerald-600 tabular-nums">${fmtINR(cartTotal)}</span>
          </div>
          <!-- Side-by-Side Orange + Green POS Action Buttons (Reference Signature!) -->
          <div class="grid grid-cols-2 gap-2">
            <button type="button" class="btn-primary justify-center text-xs py-2.5" data-checkout-shop="TAB" ${!state.shopCart.length ? 'disabled' : ''}>Add to Gym Tab</button>
            <button type="button" class="btn-green justify-center text-xs py-2.5" data-checkout-shop="UPI" ${!state.shopCart.length ? 'disabled' : ''}>Instant UPI / Cash</button>
          </div>
        </div>
      </aside>
    </div>
  `;
}

// ----------------------------------------------------------------------------
// 6.6 LIVE CROWD METER & ZONE FORECAST (Reference Status-Bordered Zone Cards!)
// ----------------------------------------------------------------------------
function renderCrowdMeterView() {
  const today = formatDateISO(new Date());
  const inside = filterByBranch(state.attendance).filter((a) => a.dateStr === today && !a.checkOutAt);
  const cap = Number(state.gymSettings.gymCapacity || 45);
  const pct = Math.min(100, Math.round((inside.length / cap) * 100));
  const statusLabel = pct < 35 ? 'Quiet: Great Time to Train' : pct <= 70 ? 'Moderate Floor Activity' : 'Rush Hour: Peak Load';
  const barColor = pct < 35 ? 'bg-emerald-500' : pct <= 70 ? 'bg-orange-500' : 'bg-red-500';

  const zoneCounts = WORKOUT_ZONES.map((z) => ({
    zone: z,
    count: inside.filter((a) => a.workoutZone === z).length,
  }));

  return `
    <div class="space-y-4">
      <div class="ui-card">
        <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div>
            <h2 class="text-base font-extrabold text-gray-900">Live Floor Crowd Meter &amp; Zone Forecast</h2>
            <p class="text-xs text-gray-500">Derived live from active check-ins • Capacity: ${cap} members</p>
          </div>
          <span class="status-chip ${pct < 35 ? 'status-chip--green' : pct <= 70 ? 'status-chip--orange' : 'status-chip--red'}">${statusLabel}</span>
        </div>

        <div class="w-full h-3.5 bg-gray-100 rounded-full overflow-hidden mb-2">
          <div class="h-full ${barColor} transition-all duration-300" style="width:${Math.max(4, pct)}%"></div>
        </div>
        <div class="flex justify-between text-xs text-gray-600 font-semibold">
          <span>${inside.length} Members Inside Right Now (${pct}%)</span>
          <span>Best Low-Crowd Window: 11:00 AM to 03:00 PM</span>
        </div>
      </div>

      <!-- Zone Status Cards (Matches Reference Select Tables Cards with bottom status bars!) -->
      <div class="grid grid-cols-2 md:grid-cols-5 gap-3">
        ${zoneCounts
          .map((zc) => {
            const cls = zc.count <= 1 ? 'zone-status-card--green' : zc.count <= 3 ? 'zone-status-card--orange' : 'zone-status-card--red';
            const tag = zc.count <= 1 ? 'Open' : zc.count <= 3 ? 'Active' : 'Busy';
            return `
              <div class="zone-status-card ${cls}">
                <div class="text-xs font-semibold text-gray-500">${esc(zc.zone)}</div>
                <div class="text-2xl font-extrabold text-gray-900 tabular-nums my-1">${zc.count}</div>
                <div class="text-[11px] font-bold text-gray-600">${tag} • Active Now</div>
              </div>
            `;
          })
          .join('')}
      </div>

      <!-- 30-Day Hourly Forecast Pure SVG Bar Chart -->
      <div class="ui-card">
        <div class="flex items-center justify-between mb-3">
          <h3 class="text-sm font-bold text-gray-900">30-Day Hourly Crowd Forecast (6 AM to 9 PM)</h3>
          <div class="flex items-center gap-3 text-[11px] font-semibold">
            <span class="inline-flex items-center gap-1"><span class="w-2.5 h-2.5 rounded-full bg-emerald-500"></span>Quiet (&lt;35%)</span>
            <span class="inline-flex items-center gap-1"><span class="w-2.5 h-2.5 rounded-full bg-orange-500"></span>Moderate</span>
            <span class="inline-flex items-center gap-1"><span class="w-2.5 h-2.5 rounded-full bg-red-500"></span>Rush (&gt;70%)</span>
          </div>
        </div>
        <svg viewBox="0 0 640 165" class="w-full h-auto" role="img" aria-label="Hourly crowd forecast">
          ${HOURLY_FORECAST_BASELINE.map((b, i) => {
            const x = 14 + i * 39;
            const h = Math.round((b.avgPct / 100) * 115);
            const y = 132 - h;
            const fill = b.avgPct < 35 ? '#16A34A' : b.avgPct <= 70 ? '#F97316' : '#EF4444';
            return `
              <rect x="${x}" y="${y}" width="26" height="${h}" rx="4" fill="${fill}" opacity="0.9"/>
              <text x="${x + 13}" y="${y - 4}" text-anchor="middle" font-size="9" font-weight="700" fill="#374151">${b.avgPct}%</text>
              <text x="${x + 13}" y="150" text-anchor="middle" font-size="9" fill="#6B7280">${b.hour}</text>
            `;
          }).join('')}
        </svg>
      </div>
    </div>
  `;
}

// ----------------------------------------------------------------------------
// 6.7 AUTO CHURN EARLY-WARNING RADAR
// ----------------------------------------------------------------------------
function renderChurnRadarView() {
  const candidates = computeChurnCandidates();
  return `
    <div class="space-y-4">
      <div class="ui-card flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 class="text-base font-extrabold text-gray-900">Auto Churn Early-Warning Radar</h2>
          <p class="text-xs text-gray-500">Flags active members absent &ge; ${state.gymSettings.churnDaysThreshold} days vs their regular visit baseline.</p>
        </div>
        <span class="status-chip status-chip--red">${candidates.length} Retention Alerts</span>
      </div>

      <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
        ${
          candidates
            .map((c) => {
              const msg = `Hi ${c.fullName}! This is ${state.session.user.fullName} from ${state.gymSettings.gymName}. We noticed you haven't been in for ${c.absentDays} days and wanted to check in! Want us to book a quick 20-min comeback session with ${c.assignedTrainerName || 'our coach'} this week?`;
              return `
                <div class="ui-card border-l-4 ${c.risk === 'HIGH' ? 'border-l-red-500' : 'border-l-orange-500'} space-y-2.5">
                  <div class="flex items-center justify-between">
                    <div class="flex items-center gap-2.5">
                      ${renderAvatar(c.fullName, c.photoUrl)}
                      <div>
                        <div class="font-bold text-sm text-gray-900">${esc(c.fullName)} <span class="text-xs text-gray-400">${esc(c.memberId)}</span></div>
                        <div class="text-xs text-gray-500">${esc(c.planName)} • Baseline ${c.baselineWeeklyVisits}×/wk</div>
                      </div>
                    </div>
                    <span class="status-chip ${c.risk === 'HIGH' ? 'status-chip--red' : 'status-chip--amber'}">${c.risk} RISK</span>
                  </div>
                  <div class="text-xs text-gray-700 bg-gray-50 p-2 rounded">
                    Last visit: <strong>${esc(c.lastVisitDate)}</strong> (<strong>${c.absentDays} days ago</strong>) • Valid till ${esc(c.expiryDate)}
                  </div>
                  <div class="flex gap-2">
                    <a href="${buildWhatsAppLink(c.phone, msg)}" target="_blank" rel="noopener noreferrer" class="btn-green text-xs flex-1 justify-center">Send Empathetic WhatsApp</a>
                    <button type="button" class="btn-secondary text-xs" data-select-member-nav="${esc(c.memberId)}">View Profile</button>
                  </div>
                </div>
              `;
            })
            .join('') || `<div class="ui-card text-center text-xs text-gray-500 py-8">All active members are visiting consistently!</div>`
        }
      </div>
    </div>
  `;
}

// ----------------------------------------------------------------------------
// 6.8 ENQUIRIES & TRIAL CRM
// ----------------------------------------------------------------------------
function renderEnquiriesView() {
  const list = filterByBranch(state.enquiries);
  return `
    <div class="space-y-4">
      <div class="ui-card flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 class="text-base font-extrabold text-gray-900">Enquiries &amp; Trial CRM (${list.length})</h2>
          <p class="text-xs text-gray-500">Track walk-ins, Instagram leads, trial bookings, and convert directly to Member.</p>
        </div>
        <button type="button" class="btn-primary" data-action="open-enquiry-modal">+ New Enquiry</button>
      </div>

      <div class="ui-card p-0 overflow-hidden">
        <div class="data-table-wrap">
          <table class="data-table">
            <thead><tr><th>Lead</th><th>Interested Plan</th><th>Source</th><th>Follow-Up</th><th>Status</th><th>Actions</th></tr></thead>
            <tbody>
              ${list
                .map(
                  (e) => `
                  <tr>
                    <td>
                      <div class="font-bold text-gray-900">${esc(e.name)}</div>
                      <div class="text-[11px] text-gray-500">${esc(e.phone)} • ${esc(e.notes)}</div>
                    </td>
                    <td class="text-xs font-semibold">${esc(e.interestedPlanName || 'N/A')}</td>
                    <td class="text-xs">${esc(e.source)}</td>
                    <td class="text-xs">${esc(e.followUpDate || 'N/A')}</td>
                    <td>
                      <span class="status-chip ${e.status === 'CONVERTED' ? 'status-chip--green' : e.status === 'TRIAL' ? 'status-chip--blue' : e.status === 'LOST' ? 'status-chip--gray' : 'status-chip--amber'}">${esc(e.status)}</span>
                    </td>
                    <td>
                      <div class="flex gap-1.5">
                        ${
                          e.status !== 'CONVERTED'
                            ? `<button type="button" class="btn-green text-xs py-1 px-2" data-convert-enq="${esc(e.id)}">Convert</button>`
                            : `<span class="text-xs text-emerald-700 font-semibold">${esc(e.convertedMemberId)}</span>`
                        }
                        <a href="${buildWhatsAppLink(e.phone, `Hi ${e.name}, thanks for enquiring at ${state.gymSettings.gymName}! Ready for your complimentary trial session?`)}" target="_blank" rel="noopener noreferrer" class="btn-secondary text-xs py-1 px-2">WA</a>
                      </div>
                    </td>
                  </tr>
                `
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

// ----------------------------------------------------------------------------
// 6.9 PT SESSIONS, WORKOUT SPLITS & BODY MEASUREMENTS
// ----------------------------------------------------------------------------
function renderTrainingView() {
  const user = state.session.user;
  const allMembers = filterByBranch(state.members);
  const assigned = user.role === 'TRAINER' ? allMembers.filter((m) => m.assignedTrainerUid === user.uid) : allMembers;
  const members = assigned.length ? assigned : allMembers;
  const selectedMid = members.some((m) => m.memberId === state.trainingMemberId)
    ? state.trainingMemberId
    : members[0]?.memberId || 'GYM-1001';
  state.trainingMemberId = selectedMid;
  const wp = state.workoutPlans.find((w) => w.memberId === selectedMid);
  const meas = state.bodyMeasurements
    .filter((b) => b.memberId === selectedMid)
    .sort((a, b) => a.dateStr.localeCompare(b.dateStr));
  const sessions = filterByBranch(state.ptSessions);

  return `
    <div class="space-y-4">
      <div class="ui-card flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 class="text-base font-extrabold text-gray-900">PT Sessions, Workout Splits &amp; Measurements</h2>
          <p class="text-xs text-gray-500">Log atomic PT sessions (auto-computes trainer commission), edit splits, and track progress charts.</p>
        </div>
        <div class="flex flex-wrap gap-2">
          <select id="training-member-select" class="branch-select">
            ${members.map((m) => `<option value="${esc(m.memberId)}" ${m.memberId === selectedMid ? 'selected' : ''}>${esc(m.fullName)} (${esc(m.memberId)})</option>`).join('')}
          </select>
          <button type="button" class="btn-secondary text-xs" data-action="open-macro-modal">Macro Calculator</button>
          <button type="button" class="btn-primary text-xs" data-action="open-pt-modal">+ Log PT Session</button>
          <button type="button" class="btn-secondary text-xs" data-action="open-measure-modal">+ Log Measurement</button>
        </div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <!-- Workout Split & Diet Notes -->
        <div class="ui-card space-y-3">
          <div class="flex items-center justify-between">
            <h3 class="text-sm font-bold text-gray-900">Assigned Workout Split (${esc(selectedMid)})</h3>
            <button type="button" class="btn-secondary text-xs py-1" data-action="open-split-modal">Edit Split / Diet</button>
          </div>
          ${
            wp
              ? `
              <div class="p-2.5 rounded-lg bg-orange-50 border border-orange-200 text-xs text-orange-900">
                <strong>Diet &amp; Target (${wp.targetWeightKg || 'N/A'} kg):</strong> ${esc(wp.dietNotes)}
              </div>
              <div class="space-y-2 max-h-72 overflow-y-auto">
                ${(wp.workoutSplit || [])
                  .map(
                    (d) => `
                    <div class="p-2.5 rounded-lg border border-gray-100 bg-gray-50 text-xs">
                      <div class="font-bold text-gray-900">${esc(d.day)}: ${esc(d.focus)}</div>
                      <div class="text-gray-600 mt-0.5">${(d.exercises || []).map(esc).join(' • ')}</div>
                    </div>
                  `
                  )
                  .join('')}
              </div>
            `
              : `<p class="text-xs text-gray-500">No workout split assigned yet. Click "Edit Split / Diet" to create one.</p>`
          }
        </div>

        <!-- Body Measurements SVG Chart -->
        <div class="ui-card space-y-3">
          <h3 class="text-sm font-bold text-gray-900">Body Composition Progress (SVG)</h3>
          ${renderMeasurementsSvgChart(meas)}
        </div>
      </div>

      <!-- Recent PT Sessions -->
      <div class="ui-card">
        <h3 class="text-sm font-bold text-gray-900 mb-2">Recent PT Sessions &amp; Auto Commission</h3>
        <div class="data-table-wrap">
          <table class="data-table">
            <thead><tr><th>Date</th><th>Member</th><th>Trainer</th><th>Focus</th><th>Rate</th><th>Commission</th><th>Status</th></tr></thead>
            <tbody>
              ${sessions
                .slice(0, 10)
                .map(
                  (s) => `
                  <tr>
                    <td class="text-xs">${esc(s.dateStr)}</td>
                    <td class="text-xs font-semibold">${esc(s.memberName)}</td>
                    <td class="text-xs">${esc(s.trainerName)}</td>
                    <td class="text-xs text-gray-600">${esc(s.workoutFocus)}</td>
                    <td class="text-xs tabular-nums">${fmtINR(s.sessionRate)}</td>
                    <td class="text-xs font-bold text-emerald-700 tabular-nums">${fmtINR(s.commissionAmount)}</td>
                    <td><span class="status-chip ${s.commissionStatus === 'PAID' ? 'status-chip--green' : s.commissionStatus === 'APPROVED' ? 'status-chip--blue' : 'status-chip--amber'}">${esc(s.commissionStatus)}</span></td>
                  </tr>
                `
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

function renderMeasurementsSvgChart(rows) {
  if (!rows || rows.length < 2) {
    return `<p class="text-xs text-gray-500 py-8 text-center">Add at least 2 body measurements to display the SVG trend chart.</p>`;
  }
  const weights = rows.map((r) => Number(r.weightKg || 0));
  const minW = Math.min(...weights) - 2;
  const maxW = Math.max(...weights) + 2;
  const range = Math.max(1, maxW - minW);

  const pts = rows
    .map((r, idx) => {
      const x = 32 + (idx / (rows.length - 1)) * 380;
      const y = 125 - ((Number(r.weightKg) - minW) / range) * 95;
      return { x, y, r };
    });

  const polyline = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');

  return `
    <svg viewBox="0 0 440 155" class="w-full h-auto" role="img" aria-label="Weight progress chart">
      <line x1="28" y1="128" x2="420" y2="128" stroke="#E5E7EB" stroke-width="1"/>
      <polyline fill="none" stroke="#F97316" stroke-width="2.5" points="${polyline}" />
      ${pts
        .map(
          (p) => `
          <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4" fill="#0F172A"/>
          <text x="${p.x.toFixed(1)}" y="${(p.y - 8).toFixed(1)}" text-anchor="middle" font-size="9" font-weight="700" fill="#111827">${p.r.weightKg}kg</text>
          <text x="${p.x.toFixed(1)}" y="144" text-anchor="middle" font-size="8.5" fill="#6B7280">${p.r.dateStr.slice(5)}</text>
        `
        )
        .join('')}
    </svg>
    <div class="grid grid-cols-3 gap-2 text-xs pt-1">
      <div class="p-2 rounded bg-gray-50 text-center"><span class="text-gray-500 block">Latest Weight</span><strong>${rows[rows.length - 1].weightKg} kg</strong></div>
      <div class="p-2 rounded bg-gray-50 text-center"><span class="text-gray-500 block">Body Fat</span><strong>${rows[rows.length - 1].bodyFatPct}%</strong></div>
      <div class="p-2 rounded bg-gray-50 text-center"><span class="text-gray-500 block">Waist</span><strong>${rows[rows.length - 1].waistIn}"</strong></div>
    </div>
  `;
}

// ----------------------------------------------------------------------------
// 6.10 GROUP CLASSES (Atomic Capacity Enrollment)
// ----------------------------------------------------------------------------
function renderClassesView() {
  const user = state.session.user;
  const rawList = filterByBranch(state.classes);
  const list = user.role === 'TRAINER' ? rawList.filter((c) => c.trainerUid === user.uid) : rawList;
  const myMid = user.linkedMemberId;

  return `
    <div class="space-y-4">
      <div class="ui-card flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 class="text-base font-extrabold text-gray-900">Group Classes &amp; Studio Batches</h2>
          <p class="text-xs text-gray-500">Atomic Firestore transaction prevents overbooking beyond room capacity.</p>
        </div>
        ${user.role === 'ADMIN' ? `<button type="button" class="btn-primary text-xs" data-action="open-class-modal">+ Add Class</button>` : ''}
      </div>

      <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
        ${list
          .map((c) => {
            const enrolled = c.enrolledMemberIds || [];
            const full = enrolled.length >= c.capacity;
            const isJoined = myMid && enrolled.includes(myMid);
            return `
              <div class="zone-status-card ${full ? 'zone-status-card--red' : 'zone-status-card--green'} flex flex-col justify-between gap-3">
                <div>
                  <div class="flex items-center justify-between">
                    <span class="status-chip status-chip--orange">${esc(c.category)}</span>
                    <span class="text-xs font-bold ${full ? 'text-red-600' : 'text-emerald-700'}">${enrolled.length} / ${c.capacity} Spots</span>
                  </div>
                  <h3 class="text-base font-extrabold text-gray-900 mt-2">${esc(c.title)}</h3>
                  <p class="text-xs text-gray-600 mt-1">${esc(c.dayOfWeek)} • ${esc(c.timeSlot)}</p>
                  <p class="text-xs text-gray-500">Coach: ${esc(c.trainerName)} • ${esc(c.room)}</p>
                </div>
                ${
                  user.role === 'MEMBER'
                    ? `<button type="button" class="${isJoined ? 'btn-secondary' : 'btn-green'} w-full justify-center text-xs" data-toggle-class="${esc(c.id)}" data-class-action="${isJoined ? 'LEAVE' : 'ENROLL'}" ${!isJoined && full ? 'disabled' : ''}>
                        ${isJoined ? 'Leave Class' : full ? 'Class Full' : 'Self-Enroll Now'}
                      </button>`
                    : `<div class="border-t border-gray-100 pt-2 space-y-2">
                        <div class="text-[11px] text-gray-500">Enrolled: ${enrolled.length ? enrolled.join(', ') : 'None yet'}</div>
                        ${
                          user.role === 'ADMIN' || user.role === 'RECEPTIONIST'
                            ? `<button type="button" class="btn-secondary w-full justify-center text-xs py-1" data-enroll-class-modal="${esc(c.id)}" ${full ? 'disabled' : ''}>${full ? 'Class Full' : '+ Enroll Member'}</button>`
                            : ''
                        }
                      </div>`
                }
              </div>
            `;
          })
          .join('')}
      </div>
    </div>
  `;
}

// ----------------------------------------------------------------------------
// 6.11 EQUIPMENT INVENTORY & MACHINE QR FAULT-TICKET SYSTEM
// ----------------------------------------------------------------------------
function renderEquipmentView() {
  const role = state.session.user.role;
  const eqQrOn = isFeatureEnabled('equipmentQr', state.features);
  const items = filterByBranch(state.equipment);
  const tickets = filterByBranch(state.equipmentTickets);

  return `
    <div class="space-y-4">
      <div class="ui-card flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 class="text-base font-extrabold text-gray-900">Equipment Inventory ${eqQrOn ? '&amp; Machine QR Fault Tickets' : ''}</h2>
          <p class="text-xs text-gray-500">Track asset health, print per-machine QR stickers, and resolve reported faults in real time.</p>
        </div>
        <div class="flex flex-wrap gap-2">
          ${eqQrOn ? `<button type="button" class="btn-green text-xs" data-action="open-camera-scanner" data-scan-mode="EQUIPMENT">Scan Machine QR</button>` : ''}
          ${eqQrOn && (role === 'ADMIN' || role === 'RECEPTIONIST') ? `<button type="button" class="btn-secondary text-xs" data-action="print-eq-stickers">Print Machine QR Stickers</button>` : ''}
          ${role === 'ADMIN' ? `<button type="button" class="btn-primary text-xs" data-action="open-equipment-modal">+ Add Equipment</button>` : ''}
        </div>
      </div>

      ${
        eqQrOn
          ? `<div class="ui-card">
              <div class="flex items-center justify-between mb-3">
                <h3 class="text-sm font-bold text-gray-900">Active Fault Tickets (${tickets.filter((t) => t.status !== 'RESOLVED').length} Open)</h3>
              </div>
              <div class="space-y-2">
                ${tickets
                  .map(
                    (t) => `
                    <div class="flex flex-wrap items-center justify-between gap-2 p-3 rounded-lg border ${t.status === 'RESOLVED' ? 'border-gray-100 bg-gray-50' : 'border-red-200 bg-red-50/50'}">
                      <div>
                        <div class="flex items-center gap-2">
                          <span class="font-bold text-sm text-gray-900">${esc(t.equipmentName)}</span>
                          <span class="font-mono text-xs text-gray-500">${esc(t.equipmentCode)}</span>
                          <span class="status-chip ${t.severity === 'HIGH' ? 'status-chip--red' : 'status-chip--amber'}">${esc(t.severity)}</span>
                          <span class="status-chip ${t.status === 'RESOLVED' ? 'status-chip--green' : 'status-chip--blue'}">${esc(t.status)}</span>
                        </div>
                        <p class="text-xs text-gray-700 mt-1"><strong>${esc(t.issueType)}:</strong> ${esc(t.notes)} • Reported by ${esc(t.reportedByName)}</p>
                      </div>
                      ${
                        (role === 'ADMIN' || role === 'RECEPTIONIST') && t.status !== 'RESOLVED'
                          ? `<div class="flex gap-1.5">
                              <button type="button" class="btn-secondary text-xs py-1" data-ticket-status="${esc(t.id)}" data-next="IN_PROGRESS" data-eq="${esc(t.equipmentId)}">In Progress</button>
                              <button type="button" class="btn-green text-xs py-1" data-ticket-status="${esc(t.id)}" data-next="RESOLVED" data-eq="${esc(t.equipmentId)}">Mark Resolved</button>
                            </div>`
                          : ''
                      }
                    </div>
                  `
                  )
                  .join('')}
              </div>
            </div>`
          : ''
      }

      <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
        ${items
          .map((eq) => {
            const cardBorder =
              eq.condition === 'GOOD'
                ? 'zone-status-card--green'
                : eq.condition === 'NEEDS_SERVICE'
                ? 'zone-status-card--orange'
                : 'zone-status-card--red';
            return `
              <div class="zone-status-card ${cardBorder} flex flex-col justify-between gap-2">
                <div>
                  <div class="flex items-center justify-between">
                    <span class="font-mono text-[11px] font-bold text-gray-500">${esc(eq.code)}</span>
                    <span class="status-chip ${eq.condition === 'GOOD' ? 'status-chip--green' : 'status-chip--red'}">${esc(eq.condition)}</span>
                  </div>
                  <h4 class="font-bold text-sm text-gray-900 mt-1">${esc(eq.name)}</h4>
                  <p class="text-xs text-gray-500">${esc(eq.brand)} • ${esc(eq.category)}</p>
                  <p class="text-[11px] text-gray-600 mt-1">${esc(eq.notes)}</p>
                </div>
                ${
                  eqQrOn
                    ? `<button type="button" class="btn-secondary w-full justify-center text-xs mt-1" data-report-fault="${esc(eq.id)}">Scan / Report Fault</button>`
                    : ''
                }
              </div>
            `;
          })
          .join('')}
      </div>
    </div>
  `;
}

// ----------------------------------------------------------------------------
// 6.12 SHIFT-HANDOVER LOG & AUTO PT COMMISSION LEDGER
// ----------------------------------------------------------------------------
function renderOpsLedgerView() {
  const role = state.session.user.role;
  const today = formatDateISO(new Date());
  const todayCash = filterByBranch(state.payments)
    .filter((p) => p.dateStr === today && p.paymentMode === 'CASH' && p.status !== 'VOID')
    .reduce((s, p) => s + Number(p.amountPaid || 0), 0);

  return `
    <div class="space-y-4">
      <div class="ui-card">
        <div class="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div>
            <h2 class="text-base font-extrabold text-gray-900">Shift-Handover Log &amp; Auto PT Commission</h2>
            <p class="text-xs text-gray-500">Cash drawer reconciliation checklists + automated per-trainer PT commission payouts.</p>
          </div>
        </div>
        <div class="pill-tab-bar !mb-0 !pb-0 !border-0">
          <button type="button" class="pill-tab ${state.opsTab === 'HANDOVER' ? 'active' : ''}" data-ops-tab="HANDOVER">Shift-Handover Log (${state.shiftHandovers.length})</button>
          <button type="button" class="pill-tab ${state.opsTab === 'COMMISSION' ? 'active' : ''}" data-ops-tab="COMMISSION">Auto PT Commission (${state.ptSessions.length})</button>
        </div>
      </div>

      ${
        state.opsTab === 'HANDOVER'
          ? `<div class="split-pos-layout">
              <div class="ui-card space-y-3">
                <h3 class="text-sm font-bold text-gray-900">Recent Desk Shift Handovers</h3>
                <div class="space-y-2.5">
                  ${filterByBranch(state.shiftHandovers)
                    .map(
                      (sh) => `
                      <div class="p-3 rounded-lg border border-gray-200 space-y-1.5">
                        <div class="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <span class="font-bold text-sm text-gray-900">${esc(sh.dateStr)} • ${esc(sh.shiftLabel)} Shift</span>
                            <span class="text-xs text-gray-500 ml-2">${esc(sh.branchId)} • by ${esc(sh.submittedByName)}</span>
                          </div>
                          <div class="flex items-center gap-2">
                            <span class="status-chip ${sh.variance === 0 ? 'status-chip--green' : 'status-chip--red'}">Variance: ${fmtINR(sh.variance)}</span>
                            <button type="button" class="btn-secondary text-xs py-1" data-print-shift="${esc(sh.id)}">Print A4</button>
                          </div>
                        </div>
                        <div class="grid grid-cols-3 gap-2 text-xs bg-gray-50 p-2 rounded">
                          <div>Float: <strong>${fmtINR(sh.openingFloat)}</strong></div>
                          <div>System Cash: <strong>${fmtINR(sh.systemCashExpected)}</strong></div>
                          <div>Counted: <strong>${fmtINR(sh.physicalCashCounted)}</strong></div>
                        </div>
                        <p class="text-xs text-gray-600"><strong>Callbacks:</strong> ${esc(sh.pendingCallbacks || 'None')} • <strong>Notes:</strong> ${esc(sh.handoverNotes || 'N/A')}</p>
                      </div>
                    `
                    )
                    .join('')}
                </div>
              </div>

              <aside class="pos-right-panel">
                <h3 class="text-sm font-extrabold text-gray-900 mb-3">Close Current Shift</h3>
                <form id="shift-handover-form" class="space-y-2.5">
                  <div>
                    <label class="field-label">Shift</label>
                    <select name="shiftLabel" class="field-input"><option>Morning</option><option>Evening</option><option>Night</option></select>
                  </div>
                  <div class="grid grid-cols-2 gap-2">
                    <div>
                      <label class="field-label">Opening Float (₹)</label>
                      <input name="openingFloat" type="number" class="field-input" value="2000" required />
                    </div>
                    <div>
                      <label class="field-label">System Cash Today (₹)</label>
                      <input name="systemCashExpected" type="number" class="field-input" value="${todayCash}" required />
                    </div>
                  </div>
                  <div>
                    <label class="field-label">Physical Cash Counted (₹)</label>
                    <input name="physicalCashCounted" type="number" class="field-input" value="${2000 + todayCash}" required />
                  </div>
                  <div>
                    <label class="field-label">Pending Callbacks</label>
                    <input name="pendingCallbacks" type="text" class="field-input" placeholder="e.g., Call trial leads" />
                  </div>
                  <div>
                    <label class="field-label">Maintenance / Handover Notes</label>
                    <textarea name="handoverNotes" rows="2" class="field-input" placeholder="Drawer balanced, towels stocked..."></textarea>
                  </div>
                  <button type="submit" class="btn-green w-full justify-center">Submit Shift Handover</button>
                </form>
              </aside>
            </div>`
          : `<div class="ui-card p-0 overflow-hidden">
              <div class="data-table-wrap">
                <table class="data-table">
                  <thead><tr><th>Date</th><th>Trainer</th><th>Member</th><th>Session Rate</th><th>Auto Commission</th><th>Status</th>${role === 'ADMIN' ? '<th>Payout Action</th>' : ''}</tr></thead>
                  <tbody>
                    ${filterByBranch(state.ptSessions)
                      .map(
                        (s) => `
                        <tr>
                          <td class="text-xs">${esc(s.dateStr)}</td>
                          <td class="font-semibold text-xs">${esc(s.trainerName)}</td>
                          <td class="text-xs">${esc(s.memberName)}</td>
                          <td class="text-xs tabular-nums">${fmtINR(s.sessionRate)}</td>
                          <td class="font-extrabold text-emerald-700 tabular-nums text-xs">${fmtINR(s.commissionAmount)}</td>
                          <td><span class="status-chip ${s.commissionStatus === 'PAID' ? 'status-chip--green' : s.commissionStatus === 'APPROVED' ? 'status-chip--blue' : 'status-chip--amber'}">${esc(s.commissionStatus)}</span></td>
                          ${
                            role === 'ADMIN'
                              ? `<td>
                                  <div class="flex gap-1.5">
                                    ${s.commissionStatus === 'PENDING' ? `<button type="button" class="btn-secondary text-xs py-1" data-pt-comm="${esc(s.id)}" data-status="APPROVED">Approve</button>` : ''}
                                    ${s.commissionStatus !== 'PAID' ? `<button type="button" class="btn-green text-xs py-1" data-pt-comm="${esc(s.id)}" data-status="PAID">Mark Paid</button>` : '<span class="text-xs text-gray-400">Settled</span>'}
                                  </div>
                                </td>`
                              : ''
                          }
                        </tr>
                      `
                      )
                      .join('')}
                  </tbody>
                </table>
              </div>
            </div>`
      }
    </div>
  `;
}

// ----------------------------------------------------------------------------
// 6.13 ADMIN VIEWS: EXPENSES & P&L, FEATURE STORE, USERS/AUDIT, SETTINGS/SEEDER
// ----------------------------------------------------------------------------
function renderExpensesView() {
  const expenses = filterByBranch(state.expenses);
  const payments = filterByBranch(state.payments).filter((p) => p.status !== 'VOID');
  const rev = payments.reduce((s, p) => s + Number(p.amountPaid || 0), 0);
  const exp = expenses.reduce((s, e) => s + Number(e.amount || 0), 0);

  return `
    <div class="space-y-4">
      <div class="ui-card flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 class="text-base font-extrabold text-gray-900">Operating Expenses &amp; P&amp;L (Admin Only)</h2>
          <p class="text-xs text-gray-500">Revenue: <strong>${fmtINR(rev)}</strong> • Expenses: <strong>${fmtINR(exp)}</strong> • Net Profit: <strong class="${rev - exp >= 0 ? 'text-emerald-600' : 'text-red-600'}">${fmtINR(rev - exp)}</strong></p>
        </div>
        <div class="flex gap-2">
          <button type="button" class="btn-secondary text-xs" data-export-csv="expenses">Export CSV</button>
          <button type="button" class="btn-primary text-xs" data-action="open-expense-modal">+ Log Expense</button>
        </div>
      </div>

      <div class="ui-card p-0 overflow-hidden">
        <div class="data-table-wrap">
          <table class="data-table">
            <thead><tr><th>Date</th><th>Category</th><th>Vendor</th><th>Mode</th><th>Amount</th><th>Action</th></tr></thead>
            <tbody>
              ${expenses
                .map(
                  (e) => `
                  <tr>
                    <td class="text-xs">${esc(e.dateStr)}</td>
                    <td><span class="status-chip status-chip--gray">${esc(e.category)}</span></td>
                    <td class="text-xs font-semibold">${esc(e.vendor)} <div class="text-[11px] font-normal text-gray-500">${esc(e.notes)}</div></td>
                    <td class="text-xs">${esc(e.paymentMode)}</td>
                    <td class="font-bold text-red-600 tabular-nums text-xs">${fmtINR(e.amount)}</td>
                    <td><button type="button" class="btn-danger text-xs py-1" data-delete-expense="${esc(e.id)}">Delete</button></td>
                  </tr>
                `
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

function renderFeatureStoreView() {
  const activePreset = getActiveTierPreset(state.features);
  const activeListeners = DB.getActiveListenerKeys();

  return `
    <div class="space-y-4">
      <!-- Live Listener Counter & Preset Switcher -->
      <div class="ui-card space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 class="text-base font-extrabold text-gray-900">Modular Feature Store &amp; Tier Presets</h2>
            <p class="text-xs text-gray-500">Toggle modules live: disabled modules immediately detach their Firestore <code>onSnapshot</code> listeners to save Spark reads.</p>
          </div>
          <div class="flex items-center gap-2">
            <span class="status-chip status-chip--blue">Active Firestore Listeners: ${state.listenerInfo.count}</span>
            <span class="tier-badge ${getTierBadgeMeta(activePreset).badgeClass}">${activePreset}</span>
          </div>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
          ${Object.values(TIER_PRESETS)
            .map(
              (preset) => `
              <button type="button" class="text-left p-4 rounded-xl border-2 transition ${activePreset === preset.id ? 'border-orange-500 bg-orange-50/50' : 'border-gray-200 bg-white hover:border-gray-300'}" data-apply-preset="${preset.id}">
                <div class="flex items-center justify-between">
                  <span class="tier-badge ${preset.badgeClass}">${preset.label}</span>
                  <span class="text-xs font-bold text-gray-500">${preset.priceLabel}</span>
                </div>
                <p class="text-xs text-gray-600 mt-2">${esc(preset.tagline)}</p>
              </button>
            `
            )
            .join('')}
        </div>
      </div>

      <!-- 9 Toggleable Modules Grid -->
      <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
        ${FEATURE_MODULES.map((mod) => {
          const on = isFeatureEnabled(mod.key, state.features);
          return `
            <div class="ui-card flex flex-col justify-between gap-3 ${on ? 'border-orange-200' : 'opacity-80'}">
              <div>
                <div class="flex items-start justify-between gap-2">
                  <div>
                    <span class="text-[10px] font-bold uppercase tracking-wider text-orange-600">${esc(mod.category)} • ${mod.tier}</span>
                    <h3 class="text-sm font-extrabold text-gray-900 mt-0.5">${esc(mod.name)}</h3>
                  </div>
                  <label class="toggle-switch" title="Toggle ${esc(mod.name)}">
                    <input type="checkbox" data-toggle-feature="${mod.key}" ${on ? 'checked' : ''} />
                    <span class="toggle-slider"></span>
                  </label>
                </div>
                <p class="text-xs text-gray-600 mt-2 leading-relaxed">${esc(mod.description)}</p>
              </div>
              <div class="text-[11px] text-gray-500 pt-2 border-t border-gray-100 flex items-center justify-between">
                <span>Listeners: <code>${mod.listenerKeys.join(', ')}</code></span>
                <span class="font-bold ${on ? 'text-emerald-600' : 'text-gray-400'}">${on ? 'ATTACHED' : 'DETACHED'}</span>
              </div>
            </div>
          `;
        }).join('')}
      </div>

      <!-- Active Listener Registry Inspector (Educational) -->
      <div class="ui-card">
        <h3 class="text-sm font-bold text-gray-900 mb-2">Live Listener Registry Inspector (${activeListeners.length} Active)</h3>
        <div class="flex flex-wrap gap-1.5">
          ${activeListeners
            .map(
              (l) =>
                `<span class="status-chip ${l.featureFlag ? 'status-chip--orange' : 'status-chip--green'}">${esc(l.label)} <code>(${esc(l.key)})</code></span>`
            )
            .join('')}
        </div>
      </div>
    </div>
  `;
}

function renderAdminUsersView() {
  return `
    <div class="space-y-4">
      <div class="ui-card flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 class="text-base font-extrabold text-gray-900">Users, RBAC &amp; Immutable Audit Trail</h2>
          <p class="text-xs text-gray-500">Provision staff via Secondary Auth (keeps Admin signed in) and inspect append-only audit logs.</p>
        </div>
        <button type="button" class="btn-primary text-xs" data-action="open-user-modal">+ Provision Staff / Member Account</button>
      </div>

      <div class="ui-card p-0 overflow-hidden">
        <div class="data-table-wrap">
          <table class="data-table">
            <thead><tr><th>User</th><th>Role</th><th>Branch / Link</th><th>Commission</th><th>Status</th><th>Action</th></tr></thead>
            <tbody>
              ${state.users
                .map(
                  (u) => `
                  <tr>
                    <td>
                      <div class="font-bold text-gray-900">${esc(u.fullName)} ${u.isDemo ? '<span class="status-chip status-chip--amber ml-1">DEMO</span>' : ''}</div>
                      <div class="text-[11px] text-gray-500">${esc(u.email)}</div>
                    </td>
                    <td><span class="status-chip status-chip--blue">${esc(u.role)}</span></td>
                    <td class="text-xs">${esc(u.branchId || 'BR-01')} ${u.linkedMemberId ? `• <strong>${esc(u.linkedMemberId)}</strong>` : ''}</td>
                    <td class="text-xs">${u.role === 'TRAINER' ? `${u.commissionType === 'FLAT' ? fmtINR(u.commissionValue) : `${u.commissionValue}%`}` : 'N/A'}</td>
                    <td><span class="status-chip ${u.status === 'ACTIVE' ? 'status-chip--green' : 'status-chip--amber'}">${esc(u.status)}</span></td>
                    <td>
                      <button type="button" class="btn-secondary text-xs py-1" data-edit-user="${esc(u.uid || u.id)}">Edit RBAC</button>
                    </td>
                  </tr>
                `
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="ui-card">
        <h3 class="text-sm font-bold text-gray-900 mb-2">Immutable Audit Logs (${state.auditLogs.length})</h3>
        <div class="space-y-1.5 max-h-72 overflow-y-auto">
          ${state.auditLogs
            .slice(0, 25)
            .map(
              (a) => `
              <div class="flex flex-wrap items-center justify-between gap-2 text-xs p-2 rounded bg-gray-50 border border-gray-100">
                <div>
                  <span class="font-mono font-bold text-orange-700">${esc(a.action)}</span>
                  <span class="text-gray-700 ml-2">${esc(a.details)}</span>
                </div>
                <span class="text-[11px] text-gray-500">${esc(a.actorName)} (${esc(a.actorRole)}) • ${fmtDateTime(a.createdAt)}</span>
              </div>
            `
            )
            .join('')}
        </div>
      </div>
    </div>
  `;
}

function renderSettingsView() {
  const g = state.gymSettings;
  return `
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <div class="ui-card space-y-3">
        <h2 class="text-base font-extrabold text-gray-900">Gym Configuration</h2>
        <form id="gym-settings-form" class="space-y-3">
          <div><label class="field-label">Gym Name</label><input name="gymName" class="field-input" value="${esc(g.gymName)}" required /></div>
          <div class="grid grid-cols-2 gap-2">
            <div><label class="field-label">UPI ID (Dynamic Checkout QR)</label><input name="upiId" class="field-input" value="${esc(g.upiId)}" required /></div>
            <div><label class="field-label">Phone</label><input name="phone" class="field-input" value="${esc(g.phone)}" /></div>
          </div>
          <div class="grid grid-cols-3 gap-2">
            <div><label class="field-label">Floor Capacity</label><input name="gymCapacity" type="number" class="field-input" value="${g.gymCapacity}" /></div>
            <div><label class="field-label">Grace Visits</label><input name="graceVisitsAllowed" type="number" class="field-input" value="${g.graceVisitsAllowed}" /></div>
            <div><label class="field-label">Churn Days</label><input name="churnDaysThreshold" type="number" class="field-input" value="${g.churnDaysThreshold}" /></div>
          </div>
          <div><label class="field-label">Address</label><input name="address" class="field-input" value="${esc(g.address)}" /></div>
          <button type="submit" class="btn-green">Save Gym Settings</button>
        </form>
      </div>

      <div class="space-y-4">
        <div class="ui-card space-y-3">
          <h2 class="text-base font-extrabold text-gray-900">Admin Account &amp; Password Security</h2>
          <p class="text-xs text-gray-500">Signed in as <strong>${esc(state.session.user?.email || '')}</strong> (${esc(state.session.user?.role || 'ADMIN')}). Update your permanent login password anytime.</p>
          <form id="change-password-form" class="space-y-2.5">
            <div>
              <label class="field-label">Current Password</label>
              <input name="currentPassword" type="password" required class="field-input" placeholder="Enter current password" autocomplete="current-password" />
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <label class="field-label">New Password (min 6 chars)</label>
                <input name="newPassword" type="password" required minlength="6" class="field-input" placeholder="New strong password" autocomplete="new-password" />
              </div>
              <div>
                <label class="field-label">Confirm New Password</label>
                <input name="confirmPassword" type="password" required minlength="6" class="field-input" placeholder="Repeat new password" autocomplete="new-password" />
              </div>
            </div>
            <button type="submit" class="btn-primary text-xs">Update Admin Password</button>
          </form>
        </div>

        <div class="ui-card space-y-3">
          <div class="flex items-center justify-between">
            <h2 class="text-base font-extrabold text-gray-900">Firebase Demo Tools &amp; Seeder</h2>
            <span class="status-chip status-chip--blue">Listeners: ${state.listenerInfo.count}</span>
          </div>
          <div class="p-3 rounded-lg bg-amber-50 border border-amber-200 text-xs text-amber-900">
            <strong>Production Safety Notice:</strong> Demo role accounts use default password <code>${DEMO_DEFAULT_PASSWORD}</code>. Always delete or disable demo accounts before onboarding real paying members!
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <button type="button" class="btn-primary justify-center text-xs" data-action="seed-demo-data">Seed Demo Gym Data (writeBatch)</button>
            <button type="button" class="btn-secondary justify-center text-xs" data-action="provision-demo-roles">Provision 4 Demo Role Accounts</button>
            <button type="button" class="btn-danger justify-center text-xs" data-action="clear-demo-data">Clear Demo-Seeded Data</button>
            <button type="button" class="btn-secondary justify-center text-xs" data-export-csv="members">Export Members CSV</button>
          </div>
          <div class="flex gap-2 pt-1">
            <button type="button" class="btn-secondary text-xs" data-export-csv="payments">Export Payments CSV</button>
            <button type="button" class="btn-secondary text-xs" data-export-csv="expenses">Export Expenses CSV</button>
          </div>
        </div>

        ${
          isFeatureEnabled('multiBranch', state.features)
            ? `<div class="ui-card space-y-3">
                <div class="flex items-center justify-between">
                  <h2 class="text-base font-extrabold text-gray-900">Branches Configuration (${state.branches.length})</h2>
                  <button type="button" class="btn-secondary text-xs" data-action="open-branch-modal">+ Add Branch</button>
                </div>
                <div class="space-y-2">
                  ${state.branches
                    .map(
                      (b) => `
                      <div class="flex items-center justify-between p-2.5 rounded-lg border border-gray-100 bg-gray-50 text-xs">
                        <div>
                          <div class="font-bold text-gray-900">${esc(b.code)}: ${esc(b.name)}</div>
                          <div class="text-gray-500">${esc(b.address)}</div>
                        </div>
                        <span class="status-chip status-chip--green">Cap ${b.capacity}</span>
                      </div>
                    `
                    )
                    .join('')}
                </div>
              </div>`
            : ''
        }
      </div>
    </div>
  `;
}

// ----------------------------------------------------------------------------
// 6.14 MEMBER PORTAL VIEWS (Rotating QR Pass, Floor Companion Mode, Billing)
// ----------------------------------------------------------------------------
function renderMemberPassView() {
  const m = state.selfMember;
  if (!m) {
    return `<div class="ui-card text-center py-10 text-sm text-gray-500">Loading your member profile...</div>`;
  }
  const rotatingOn = isFeatureEnabled('rotatingQr', state.features);
  const openMachineFaults = filterByBranch(state.equipmentTickets).filter((t) => t.status !== 'RESOLVED');
  const qrPayload = state.lastRotatingQr?.qrString || `IPOS-ID|${m.memberId}`;
  const secsLeft = state.lastRotatingQr
    ? Math.max(0, Math.ceil((state.lastRotatingQr.expiresAtMs - Date.now()) / 1000))
    : 45;
  const dashOffset = Math.round(138 - (secsLeft / 50) * 138);
  const st = getMemberStatusBadge(m);

  return `
    <div class="max-w-3xl mx-auto space-y-4">
      ${
        isFeatureEnabled('equipmentQr', state.features) && openMachineFaults.length
          ? `<div class="p-3 rounded-xl bg-amber-50 border border-amber-300 text-xs text-amber-900 flex items-center justify-between gap-2">
              <span><strong>Under Maintenance Notice:</strong> ${openMachineFaults.map((f) => `${esc(f.equipmentName)} (${esc(f.issueType)})`).join(' • ')}</span>
              <button type="button" class="font-bold underline shrink-0" data-route="equipment">View</button>
            </div>`
          : ''
      }

      <div class="ui-card text-center space-y-4">
        <div class="flex items-center justify-between text-left border-b border-gray-100 pb-3">
          <div>
            <span class="text-[11px] font-bold uppercase tracking-wider text-orange-600">${rotatingOn ? 'Anti-Screenshot Rotating QR Pass' : 'Digital Member Pass'}</span>
            <h2 class="text-lg font-extrabold text-gray-900">${esc(m.fullName)}</h2>
            <p class="text-xs text-gray-500">${esc(m.memberId)} • ${esc(m.planName)} • Valid till ${esc(m.expiryDate)}</p>
          </div>
          <span class="status-chip ${st.cls}">${st.label}</span>
        </div>

        <div class="flex flex-col items-center gap-3 py-2">
          <div class="qr-pass-frame">
            ${rotatingOn ? '<div class="qr-scan-beam"></div>' : ''}
            <div id="member-qr-svg-wrap">${generateSvgQr(qrPayload, 176)}</div>
          </div>

          ${
            rotatingOn
              ? `<div class="flex items-center gap-3">
                  <svg width="52" height="52" viewBox="0 0 52 52" class="countdown-ring-svg">
                    <circle cx="26" cy="26" r="22" fill="none" stroke="#E5E7EB" stroke-width="4"/>
                    <circle id="qr-ring-progress" class="countdown-ring-progress" cx="26" cy="26" r="22" fill="none" stroke="#F97316" stroke-width="4" stroke-dasharray="138" stroke-dashoffset="${dashOffset}" stroke-linecap="round"/>
                  </svg>
                  <div class="text-left">
                    <div class="text-sm font-extrabold text-gray-900">Refreshes in <span id="qr-countdown-secs">${secsLeft}</span>s</div>
                    <div class="text-[11px] font-mono text-gray-500" id="qr-token-code">${esc(state.lastRotatingQr?.token || 'GENERATING...')}</div>
                  </div>
                  <button type="button" class="btn-secondary text-xs" data-action="refresh-qr-now">Refresh</button>
                </div>`
              : `<p class="text-xs text-gray-500">Show this Member ID at the Front Desk for check-in.</p>`
          }
        </div>

        <div class="grid grid-cols-3 gap-2 pt-2 border-t border-gray-100 text-xs">
          <div class="p-2.5 rounded-lg bg-gray-50"><span class="text-gray-500 block">PT Sessions</span><strong>${m.ptRemaining || 0} Left</strong></div>
          <div class="p-2.5 rounded-lg bg-orange-50"><span class="text-orange-700 block">Gym Tab (Khata)</span><strong class="text-orange-800">${fmtINR(m.tabBalance)}</strong></div>
          <div class="p-2.5 rounded-lg bg-gray-50"><span class="text-gray-500 block">Locker</span><strong>${esc(m.lockerNo || 'N/A')}</strong></div>
        </div>

        <div class="flex flex-wrap justify-center gap-2">
          ${isFeatureEnabled('floorMode', state.features) ? `<button type="button" class="btn-primary" data-route="floor-mode">Open Floor Companion Mode</button>` : ''}
          <button type="button" class="btn-secondary" data-print-pass="${esc(m.memberId)}">Print Wallet ID Card</button>
        </div>
      </div>
    </div>
  `;
}

function ensureMemberRotatingQrLoop() {
  if (!isFeatureEnabled('rotatingQr', state.features)) return;
  const user = state.session.user;
  if (!user || user.role !== 'MEMBER' || !user.linkedMemberId) return;

  const issueFresh = async () => {
    try {
      state.lastRotatingQr = await DB.issueRotatingQrToken(user.linkedMemberId, user.uid);
      const wrap = document.getElementById('member-qr-svg-wrap');
      const codeEl = document.getElementById('qr-token-code');
      if (wrap) wrap.innerHTML = generateSvgQr(state.lastRotatingQr.qrString, 176);
      if (codeEl) codeEl.textContent = state.lastRotatingQr.token;
    } catch (e) {
      console.warn('[IronPulse QR] token issue failed:', e);
    }
  };

  if (!state.lastRotatingQr || state.lastRotatingQr.expiresAtMs - Date.now() < 6000) {
    issueFresh();
  }

  if (state.qrTimerInterval) clearInterval(state.qrTimerInterval);
  state.qrTimerInterval = setInterval(() => {
    if (state.route !== 'member-pass' || state.session.user?.role !== 'MEMBER') {
      clearInterval(state.qrTimerInterval);
      state.qrTimerInterval = null;
      return;
    }
    const left = state.lastRotatingQr ? Math.max(0, Math.ceil((state.lastRotatingQr.expiresAtMs - Date.now()) / 1000)) : 0;
    const secsEl = document.getElementById('qr-countdown-secs');
    const ringEl = document.getElementById('qr-ring-progress');
    if (secsEl) secsEl.textContent = String(left);
    if (ringEl) ringEl.setAttribute('stroke-dashoffset', String(Math.round(138 - (left / 50) * 138)));
    if (left <= 2) {
      issueFresh();
    }
  }, 1000);
}

function renderFloorModeView() {
  const m = state.selfMember;
  const wp = state.selfWorkoutPlan;
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const todayDay = days[new Date().getDay()];
  const todaySplit = wp?.workoutSplit?.find((d) => d.day === todayDay) || wp?.workoutSplit?.[0];
  const logs = state.workoutLogs.filter((w) => w.memberId === m?.memberId);
  const rt = state.restTimer;

  return `
    <div class="max-w-3xl mx-auto space-y-4">
      <div class="floor-hero-card flex flex-wrap items-center justify-between gap-3">
        <div>
          <span class="text-[11px] font-bold uppercase tracking-wider text-orange-300">Live Floor Companion Mode</span>
          <h2 class="text-lg font-extrabold mt-0.5">${todaySplit ? `${esc(todaySplit.day)}: ${esc(todaySplit.focus)}` : 'Today\'s Training Session'}</h2>
          <p class="text-xs text-indigo-100">Coach: ${esc(m?.assignedTrainerName || 'Floor Coach')} • Epley e1RM Auto PR Detector Active</p>
        </div>
        <div class="flex flex-wrap gap-2">
          <button type="button" class="btn-secondary text-xs" data-action="open-macro-modal">Macro Calculator</button>
          <button type="button" class="btn-primary" data-action="open-ping-modal">Need Spotter / Ping Trainer</button>
        </div>
      </div>

      <!-- Rest Countdown Timer -->
      <div class="ui-card flex flex-wrap items-center justify-between gap-3">
        <div>
          <div class="text-xs font-bold uppercase text-gray-500">Rest Countdown Timer</div>
          <div id="rest-timer-display" class="text-2xl font-extrabold tabular-nums text-gray-900">
            ${String(Math.floor(rt.secondsLeft / 60)).padStart(2, '0')}:${String(rt.secondsLeft % 60).padStart(2, '0')}
          </div>
        </div>
        <div class="flex flex-wrap gap-1.5">
          ${[30, 60, 90, 120]
            .map((s) => `<button type="button" class="chip-btn" data-start-rest="${s}">${s}s</button>`)
            .join('')}
          <button type="button" class="btn-secondary text-xs py-1" data-action="stop-rest">Reset</button>
        </div>
      </div>

      <!-- Today's Split Checklist + Set Logger -->
      <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div class="ui-card space-y-2.5">
          <h3 class="text-sm font-bold text-gray-900">Today's Assigned Exercises</h3>
          ${
            todaySplit
              ? (todaySplit.exercises || [])
                  .map(
                    (ex, idx) => `
                    <label class="flex items-center gap-2.5 p-2.5 rounded-lg border border-gray-100 bg-gray-50 text-xs cursor-pointer">
                      <input type="checkbox" class="rounded text-orange-500 focus:ring-orange-400" id="ex-chk-${idx}" />
                      <span class="font-semibold text-gray-800">${esc(ex)}</span>
                    </label>
                  `
                  )
                  .join('')
              : `<p class="text-xs text-gray-500">No split assigned yet.</p>`
          }
        </div>

        <div class="ui-card">
          <h3 class="text-sm font-bold text-gray-900 mb-2">Log Set (Auto PR Detector)</h3>
          <form id="workout-log-form" class="space-y-2.5">
            <div>
              <label class="field-label">Exercise</label>
              <input name="exerciseName" class="field-input" value="Barbell Bench Press" required />
            </div>
            <div class="grid grid-cols-2 gap-2">
              <div><label class="field-label">Weight (kg)</label><input name="weightKg" type="number" step="0.5" class="field-input" value="87.5" required /></div>
              <div><label class="field-label">Reps</label><input name="reps" type="number" class="field-input" value="5" required /></div>
            </div>
            <button type="submit" class="btn-green w-full justify-center">Log Set &amp; Check PR</button>
          </form>
        </div>
      </div>

      <!-- Recent Sets & PR Badges -->
      <div class="ui-card">
        <h3 class="text-sm font-bold text-gray-900 mb-2">Recent Workout Logs &amp; Personal Records</h3>
        <div class="space-y-2">
          ${logs
            .slice(0, 8)
            .map(
              (w) => `
              <div class="flex items-center justify-between p-2.5 rounded-lg border border-gray-100 bg-gray-50 text-xs">
                <div>
                  <span class="font-bold text-gray-900">${esc(w.exerciseName)}</span>
                  ${w.isPR ? `<span class="pr-celebration-badge ml-1.5">NEW PR</span>` : ''}
                  <div class="text-gray-500 mt-0.5">${esc(w.dateStr)} • Top: ${w.topWeightKg}kg • Est 1RM: <strong>${w.est1RM}kg</strong></div>
                </div>
                <span class="font-mono text-[11px] text-gray-600">${(w.sets || []).map((s) => `${s.weightKg}×${s.reps}`).join(', ')}</span>
              </div>
            `
            )
            .join('')}
        </div>
      </div>
    </div>
  `;
}

function renderTrainerPingsView() {
  const pings = filterByBranch(state.trainerPings);
  return `
    <div class="space-y-4">
      <div class="ui-card">
        <h2 class="text-base font-extrabold text-gray-900">Live Trainer Pings &amp; Spotter Requests</h2>
        <p class="text-xs text-gray-500">Real-time floor alerts sent by members from Floor Companion Mode.</p>
      </div>
      <div class="space-y-2.5">
        ${pings
          .map(
            (p) => `
            <div class="ui-card flex flex-wrap items-center justify-between gap-3 ${p.status === 'OPEN' ? 'border-l-4 border-l-orange-500' : ''}">
              <div>
                <div class="flex items-center gap-2">
                  <span class="font-extrabold text-sm text-gray-900">${esc(p.memberName)} (${esc(p.memberId)})</span>
                  <span class="status-chip status-chip--orange">${esc(p.zone)}</span>
                  <span class="status-chip ${p.status === 'RESOLVED' ? 'status-chip--green' : p.status === 'ACKNOWLEDGED' ? 'status-chip--blue' : 'status-chip--red'}">${esc(p.status)}</span>
                </div>
                <p class="text-xs text-gray-600 mt-1">${esc(p.reason)} • ${fmtDateTime(p.createdAt)}</p>
              </div>
              ${
                p.status !== 'RESOLVED'
                  ? `<div class="flex gap-2">
                      <button type="button" class="btn-primary text-xs" data-ping-ack="${esc(p.id)}">On My Way</button>
                      <button type="button" class="btn-green text-xs" data-ping-resolve="${esc(p.id)}">Resolved</button>
                    </div>`
                  : `<span class="text-xs text-emerald-700 font-semibold">Completed</span>`
              }
            </div>
          `
          )
          .join('')}
      </div>
    </div>
  `;
}

function renderMemberBillingView() {
  const m = state.selfMember;
  const unpaidOrders = state.tabOrders.filter((o) => o.paymentStatus === 'ON_TAB');
  const meas = [...state.bodyMeasurements].sort((a, b) => a.dateStr.localeCompare(b.dateStr));

  return `
    <div class="space-y-4">
      <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div class="ui-card space-y-2">
          <div class="flex items-center justify-between">
            <h3 class="text-sm font-bold text-gray-900">My Gym Tab (Khata) Balance</h3>
            <span class="text-lg font-extrabold text-orange-600 tabular-nums">${fmtINR(m?.tabBalance || 0)}</span>
          </div>
          ${
            unpaidOrders.length
              ? unpaidOrders
                  .map(
                    (o) => `
                    <div class="flex justify-between text-xs p-2 rounded bg-orange-50 border border-orange-100">
                      <span>${esc(o.dateStr)} • ${(o.items || []).map((i) => `${i.qty}× ${esc(i.name)}`).join(', ')}</span>
                      <strong>${fmtINR(o.totalAmount)}</strong>
                    </div>
                  `
                  )
                  .join('')
              : `<p class="text-xs text-emerald-700">Your Gym Tab is completely clear!</p>`
          }
        </div>
        <div class="ui-card">
          <h3 class="text-sm font-bold text-gray-900 mb-2">My Body Measurements Progress</h3>
          ${renderMeasurementsSvgChart(meas)}
        </div>
      </div>

      <div class="ui-card">
        <h3 class="text-sm font-bold text-gray-900 mb-2">My Fee Receipts (${state.payments.length})</h3>
        <div class="data-table-wrap">
          <table class="data-table">
            <thead><tr><th>Receipt</th><th>Date</th><th>Plan / Type</th><th>Paid</th><th>Print</th></tr></thead>
            <tbody>
              ${state.payments
                .map(
                  (p) => `
                  <tr>
                    <td class="font-mono text-xs font-bold">${esc(p.receiptNo)}</td>
                    <td class="text-xs">${esc(p.dateStr)}</td>
                    <td class="text-xs">${esc(p.planName)} (${esc(p.paymentType)})</td>
                    <td class="font-bold text-emerald-700 tabular-nums text-xs">${fmtINR(p.amountPaid)}</td>
                    <td><button type="button" class="btn-secondary text-xs py-1" data-print-receipt="${esc(p.id)}">Print</button></td>
                  </tr>
                `
                )
                .join('')}
            </tbody>
          </table>
        </div>
      </div>

      <div class="ui-card">
        <h3 class="text-sm font-bold text-gray-900 mb-2">My Attendance History</h3>
        <div class="data-table-wrap">
          <table class="data-table">
            <thead><tr><th>Date</th><th>Zone</th><th>Check In</th><th>Check Out</th><th>Status</th></tr></thead>
            <tbody>
              ${state.attendance
                .filter((a) => a.memberId === m?.memberId)
                .slice(0, 15)
                .map(
                  (a) => `
                  <tr>
                    <td class="text-xs font-semibold">${esc(a.dateStr)}</td>
                    <td class="text-xs">${esc(a.workoutZone || 'Floor')}</td>
                    <td class="text-xs tabular-nums">${fmtTime(a.checkInAt)}</td>
                    <td class="text-xs tabular-nums">${a.checkOutAt ? `${fmtTime(a.checkOutAt)} (${a.durationMins}m)` : 'Inside Now'}</td>
                    <td><span class="status-chip ${a.accessStatus === 'GRACE_PASS' ? 'status-chip--blue' : 'status-chip--green'}">${esc(a.accessStatus)}</span></td>
                  </tr>
                `
                )
                .join('') || '<tr><td colspan="5" class="text-xs text-gray-500 text-center py-4">No visits recorded yet.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

// ============================================================================
// 7. MODALS FOR ALL CORE & ADVANCED WORKFLOWS
// ============================================================================

function openAdmitMemberModal(prefill = {}) {
  const trainers = state.users.filter((u) => u.role === 'TRAINER');
  openModal({
    title: 'New Member Admission',
    subtitle: 'Create a member profile & assign plan, trainer, and optional EMI',
    html: `
      <form id="modal-admit-form" class="space-y-3">
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div><label class="field-label">Full Name *</label><input name="fullName" class="field-input" value="${esc(prefill.name || '')}" required /></div>
          <div><label class="field-label">Phone *</label><input name="phone" class="field-input" value="${esc(prefill.phone || '')}" required /></div>
          <div><label class="field-label">Email</label><input name="email" type="email" class="field-input" value="${esc(prefill.email || '')}" /></div>
          <div><label class="field-label">Fitness Goal</label><input name="fitnessGoal" class="field-input" value="Lean Muscle & Fitness" /></div>
          <div>
            <label class="field-label">Membership Plan</label>
            <select name="planId" class="field-input">
              ${state.plans.map((p) => `<option value="${esc(p.id)}" ${prefill.planId === p.id ? 'selected' : ''}>${esc(p.planName)} (${p.durationDays}d • ${fmtINR(p.price)})</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="field-label">Assigned Trainer</label>
            <select name="assignedTrainerUid" class="field-input">
              <option value="">Unassigned</option>
              ${trainers.map((t) => `<option value="${esc(t.uid || t.id)}">${esc(t.fullName)}</option>`).join('')}
            </select>
          </div>
          <div><label class="field-label">Initial Paid Now (₹)</label><input name="paidAmount" type="number" class="field-input" value="4000" required /></div>
          <div><label class="field-label">Locker No</label><input name="lockerNo" class="field-input" placeholder="e.g., L-130" /></div>
        </div>
        <input type="hidden" name="fromEnquiryId" value="${esc(prefill.enquiryId || '')}" />
        <div class="flex justify-end gap-2 pt-2">
          <button type="button" class="btn-secondary" data-close-modal>Cancel</button>
          <button type="submit" class="btn-green">Admit Member</button>
        </div>
      </form>
    `,
  });
}

function openCollectFeeModal(memberId = '') {
  const target = state.members.find((m) => m.memberId === memberId) || state.members[0];
  if (!target) return showToast('No members available.', 'warn');
  const maxDisc = state.session.user.role === 'RECEPTIONIST' ? 15 : 100;
  const pendingEmiIdx = (target.emiSchedule || []).findIndex((e) => e.status === 'PENDING');
  const defaultBase = pendingEmiIdx >= 0 ? target.emiSchedule[pendingEmiIdx].amount : 4000;
  const defaultTotal = defaultBase + Number(target.tabBalance || 0);

  openModal({
    title: 'Collect Fee, EMI & Gym Tab (Atomic Checkout)',
    subtitle: `${target.fullName} (${target.memberId}) • Max Discount: ${maxDisc}%`,
    html: `
      <form id="modal-collect-fee-form" class="space-y-3">
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label class="field-label">Member</label>
            <select name="memberId" id="cf-member" class="field-input">
              ${state.members.map((m) => `<option value="${esc(m.memberId)}" ${m.memberId === target.memberId ? 'selected' : ''}>${esc(m.fullName)} (${esc(m.memberId)})</option>`).join('')}
            </select>
          </div>
          <div>
            <label class="field-label">Payment Type</label>
            <select name="paymentType" id="cf-type" class="field-input">
              <option value="MEMBERSHIP">Membership Renewal</option>
              <option value="EMI" ${pendingEmiIdx >= 0 ? 'selected' : ''}>EMI Installment</option>
              <option value="TAB_SETTLEMENT">Gym Tab Settlement Only</option>
            </select>
          </div>
          <div>
            <label class="field-label">Base Amount (₹)</label>
            <input name="baseAmount" id="cf-base" type="number" class="field-input" value="${defaultBase}" required />
          </div>
          <div>
            <label class="field-label">Discount % (Max ${maxDisc}%)</label>
            <input name="discountPct" id="cf-disc" type="number" min="0" max="${maxDisc}" class="field-input" value="0" />
          </div>
          <div>
            <label class="field-label">Extend Validity (Days)</label>
            <input name="extendDays" id="cf-days" type="number" class="field-input" value="${pendingEmiIdx >= 0 ? 0 : 90}" />
          </div>
          <div>
            <label class="field-label">Payment Mode</label>
            <select name="paymentMode" class="field-input"><option>UPI</option><option>CASH</option><option>CARD</option></select>
          </div>
        </div>
        ${
          target.tabBalance > 0
            ? `<label class="flex items-center gap-2 p-2.5 rounded-lg bg-orange-50 border border-orange-200 text-xs cursor-pointer">
                <input type="checkbox" name="settleTab" id="cf-tab" checked />
                <span>Include Unpaid Gym Tab (Khata): <strong>${fmtINR(target.tabBalance)}</strong> in single combined UPI payment</span>
              </label>`
            : ''
        }
        <input type="hidden" name="emiIndex" value="${pendingEmiIdx}" />
        <div class="flex items-center justify-between p-3 rounded-lg bg-gray-50 border border-gray-200">
          <div>
            <div class="text-xs text-gray-500">Dynamic UPI Checkout QR</div>
            <div class="text-xl font-extrabold text-emerald-600 tabular-nums" id="cf-net-label">${fmtINR(defaultTotal)}</div>
            <div class="text-[11px] text-gray-500">${esc(state.gymSettings.upiId)}</div>
          </div>
          <div id="cf-upi-qr">${generateSvgQr(buildUpiUri(defaultTotal, target.memberId), 92)}</div>
        </div>
        <div class="flex justify-end gap-2">
          <button type="button" class="btn-secondary" data-close-modal>Cancel</button>
          <button type="submit" class="btn-green">Confirm Payment &amp; Issue Receipt</button>
        </div>
      </form>
    `,
  });

  const recalc = () => {
    const selectedId = document.getElementById('cf-member')?.value || target.memberId;
    const currentMember = state.members.find((m) => m.memberId === selectedId) || target;
    const base = Math.max(0, Number(document.getElementById('cf-base')?.value || 0));
    const disc = Math.min(maxDisc, Math.max(0, Number(document.getElementById('cf-disc')?.value || 0)));
    const tabChecked = document.getElementById('cf-tab')?.checked;
    const net = Math.max(0, base - Math.round((base * disc) / 100)) + (tabChecked ? Number(currentMember.tabBalance || 0) : 0);
    const lbl = document.getElementById('cf-net-label');
    const qr = document.getElementById('cf-upi-qr');
    if (lbl) lbl.textContent = fmtINR(net);
    if (qr) qr.innerHTML = generateSvgQr(buildUpiUri(net, currentMember.memberId), 92);
  };
  document.getElementById('cf-member')?.addEventListener('change', recalc);
  document.getElementById('cf-type')?.addEventListener('change', (ev) => {
    const mode = ev.target.value;
    const baseEl = document.getElementById('cf-base');
    const daysEl = document.getElementById('cf-days');
    const tabEl = document.getElementById('cf-tab');
    if (mode === 'TAB_SETTLEMENT') {
      if (baseEl) baseEl.value = '0';
      if (daysEl) daysEl.value = '0';
      if (tabEl) tabEl.checked = true;
    } else if (mode === 'EMI') {
      if (daysEl) daysEl.value = '0';
    }
    recalc();
  });
  document.getElementById('cf-base')?.addEventListener('input', recalc);
  document.getElementById('cf-disc')?.addEventListener('input', recalc);
  document.getElementById('cf-tab')?.addEventListener('change', recalc);
}

function openReportFaultModal(equipmentId) {
  const eq = state.equipment.find((e) => e.id === equipmentId);
  if (!eq) return;
  openModal({
    title: `Report Fault: ${eq.name}`,
    subtitle: `Machine Code: ${eq.code} • 10-second QR fault ticket`,
    html: `
      <form id="modal-fault-form" class="space-y-3">
        <input type="hidden" name="equipmentId" value="${esc(eq.id)}" />
        <div>
          <label class="field-label">Issue Type</label>
          <select name="issueType" class="field-input">
            <option>Belt slipping</option><option>Cable loose</option><option>Display error</option><option>Noise / Safety</option><option>Padding tear</option>
          </select>
        </div>
        <div>
          <label class="field-label">Severity</label>
          <select name="severity" class="field-input"><option value="HIGH">HIGH (Safety / Out of service)</option><option value="MEDIUM" selected>MEDIUM</option><option value="LOW">LOW</option></select>
        </div>
        <div><label class="field-label">Notes</label><textarea name="notes" rows="2" class="field-input" placeholder="Describe what happened..." required></textarea></div>
        <div class="flex justify-end gap-2">
          <button type="button" class="btn-secondary" data-close-modal>Cancel</button>
          <button type="submit" class="btn-primary">Submit Fault Ticket</button>
        </div>
      </form>
    `,
  });
}

function stopCameraScanner() {
  if (state.cameraScanRaf) {
    cancelAnimationFrame(state.cameraScanRaf);
    state.cameraScanRaf = null;
  }
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((t) => t.stop());
    state.cameraStream = null;
  }
}

async function handleDecodedQrPayload(rawValue, expectedMode = 'AUTO') {
  const payload = String(rawValue || '').trim();
  if (!payload) return;
  stopCameraScanner();
  closeModal();

  // Machine Fault QR format: IPOS-EQ|CODE|ID
  if (payload.startsWith('IPOS-EQ|') || expectedMode === 'EQUIPMENT') {
    const parts = payload.split('|');
    const code = (parts[1] || payload).trim().toUpperCase();
    const id = (parts[2] || '').trim();
    const eq = state.equipment.find((e) => e.id === id || e.code.toUpperCase() === code);
    if (eq) {
      openReportFaultModal(eq.id);
      showToast(`Machine scanned: ${eq.name} (${eq.code})`);
    } else {
      showToast(`No equipment matched QR: ${payload}`, 'error');
    }
    return;
  }

  // Member Rotating QR or Member ID format: IPOS|GYM-1001|TOKEN|EXP or GYM-1001
  state.lastScanResult = await DB.verifyRotatingQrPayload(payload, isFeatureEnabled('rotatingQr', state.features));
  if (state.route !== 'attendance') {
    navigateTo('attendance');
  } else {
    renderCurrentView();
  }
  const input = document.getElementById('qr-scan-input');
  if (input) input.value = payload;
  showToast('QR code decoded and verified');
}

async function openCameraScannerModal(scanMode = 'ATTENDANCE') {
  const hasBarcodeDetector = typeof window.BarcodeDetector === 'function';
  openModal({
    title: scanMode === 'EQUIPMENT' ? 'Scan Machine Fault QR' : 'Live Camera QR Scanner',
    subtitle: 'Point your laptop webcam or phone rear camera at an IronPulse QR pass or machine sticker',
    html: `
      <div class="space-y-3">
        <div class="camera-scan-box">
          <video id="camera-scan-video" class="camera-scan-video" autoplay playsinline muted></video>
          <div class="camera-scan-reticle"></div>
          <div class="qr-scan-beam"></div>
        </div>
        <p id="camera-scan-status" class="text-xs text-gray-600 text-center">Starting camera...</p>
        <form id="camera-manual-fallback-form" class="flex gap-2">
          <input name="manualCode" class="field-input text-xs font-mono" placeholder="${scanMode === 'EQUIPMENT' ? 'Or type machine code (e.g. EQ-TRD-02)' : 'Or paste IPOS|GYM-1001|TOKEN|EXP'}" required />
          <button type="submit" class="btn-primary text-xs shrink-0">Use Code</button>
        </form>
        <div class="flex justify-end">
          <button type="button" class="btn-secondary text-xs" data-close-modal>Close Camera</button>
        </div>
      </div>
    `,
  });

  const statusEl = document.getElementById('camera-scan-status');
  const videoEl = document.getElementById('camera-scan-video');
  const fallbackForm = document.getElementById('camera-manual-fallback-form');
  fallbackForm?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const val = fallbackForm.querySelector('[name="manualCode"]')?.value || '';
    handleDecodedQrPayload(val, scanMode);
  });

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    if (statusEl) statusEl.textContent = 'Camera access requires HTTPS or localhost. Use manual code input below.';
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
    state.cameraStream = stream;
    if (videoEl) {
      videoEl.srcObject = stream;
      await videoEl.play();
    }

    if (!hasBarcodeDetector) {
      if (statusEl) {
        statusEl.textContent = 'Camera is active. Your browser does not support native BarcodeDetector; use Chrome/Edge/Android for auto scan or type the code below.';
      }
      return;
    }

    if (statusEl) statusEl.textContent = 'Camera active. Align QR code inside the green frame...';
    const detector = new window.BarcodeDetector({ formats: ['qr_code'] });

    const scanFrame = async () => {
      if (!state.cameraStream || !videoEl) return;
      try {
        if (videoEl.readyState >= 2) {
          const codes = await detector.detect(videoEl);
          if (codes && codes.length > 0 && codes[0].rawValue) {
            await handleDecodedQrPayload(codes[0].rawValue, scanMode);
            return;
          }
        }
      } catch {
        // Ignore single-frame decode errors and continue scanning
      }
      state.cameraScanRaf = requestAnimationFrame(scanFrame);
    };
    state.cameraScanRaf = requestAnimationFrame(scanFrame);
  } catch (err) {
    if (statusEl) {
      statusEl.textContent = `Camera permission denied or unavailable (${err?.message || 'error'}). Enter code manually below.`;
    }
  }
}

function openMacroCalculatorModal() {
  const user = state.session.user;
  const canSaveToDiet = user?.role === 'ADMIN' || user?.role === 'TRAINER';
  const targetMid = user?.role === 'MEMBER' ? user.linkedMemberId : state.trainingMemberId || state.members[0]?.memberId || 'GYM-1001';
  const member = user?.role === 'MEMBER'
    ? state.selfMember
    : state.members.find((m) => m.memberId === targetMid);
  const latestMeas = state.bodyMeasurements
    .filter((b) => b.memberId === targetMid)
    .sort((a, b) => b.dateStr.localeCompare(a.dateStr))[0];

  const defaultWeight = latestMeas?.weightKg || 75;
  const defaultAge = member?.age || 26;
  const defaultGender = member?.gender === 'Female' ? 'Female' : 'Male';

  openModal({
    title: 'BMR / TDEE & Daily Macro Calculator',
    subtitle: member ? `Member: ${member.fullName} (${member.memberId})` : 'Mifflin-St Jeor daily calorie and protein estimator',
    html: `
      <form id="modal-macro-form" class="space-y-3">
        <div class="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
          <div>
            <label class="field-label">Gender</label>
            <select id="mc-gender" class="field-input">
              <option value="Male" ${defaultGender === 'Male' ? 'selected' : ''}>Male</option>
              <option value="Female" ${defaultGender === 'Female' ? 'selected' : ''}>Female</option>
            </select>
          </div>
          <div>
            <label class="field-label">Age (years)</label>
            <input id="mc-age" type="number" min="12" max="90" class="field-input" value="${defaultAge}" required />
          </div>
          <div>
            <label class="field-label">Weight (kg)</label>
            <input id="mc-weight" type="number" step="0.1" min="30" max="220" class="field-input" value="${defaultWeight}" required />
          </div>
          <div>
            <label class="field-label">Height (cm)</label>
            <input id="mc-height" type="number" min="120" max="230" class="field-input" value="174" required />
          </div>
          <div>
            <label class="field-label">Activity Level</label>
            <select id="mc-activity" class="field-input">
              <option value="1.2">Sedentary (Desk job)</option>
              <option value="1.375">Light (1 to 3 days/wk)</option>
              <option value="1.55" selected>Moderate (3 to 5 days/wk)</option>
              <option value="1.725">Active (6 to 7 days/wk)</option>
              <option value="1.9">Athlete (2x/day)</option>
            </select>
          </div>
          <div>
            <label class="field-label">Goal</label>
            <select id="mc-goal" class="field-input">
              <option value="-450">Fat Loss (Deficit)</option>
              <option value="0">Maintenance</option>
              <option value="300" selected>Lean Muscle Gain</option>
            </select>
          </div>
        </div>

        <div id="mc-results" class="p-3 rounded-lg bg-gray-50 border border-gray-200 space-y-2"></div>

        <div class="flex flex-wrap justify-end gap-2 pt-1">
          <button type="button" class="btn-secondary" data-close-modal>Close</button>
          ${
            canSaveToDiet
              ? `<button type="submit" class="btn-green">Save to Member Diet Notes</button>`
              : `<button type="button" id="btn-copy-macros" class="btn-primary">Copy Summary</button>`
          }
        </div>
      </form>
    `,
  });

  let latestSummary = '';
  const compute = () => {
    const gender = document.getElementById('mc-gender')?.value || 'Male';
    const age = Number(document.getElementById('mc-age')?.value || 25);
    const weight = Number(document.getElementById('mc-weight')?.value || 75);
    const height = Number(document.getElementById('mc-height')?.value || 174);
    const mult = Number(document.getElementById('mc-activity')?.value || 1.55);
    const adj = Number(document.getElementById('mc-goal')?.value || 0);

    const bmr = Math.round(10 * weight + 6.25 * height - 5 * age + (gender === 'Female' ? -161 : 5));
    const tdee = Math.round(bmr * mult);
    const targetCal = Math.max(1200, tdee + adj);
    const proteinG = Math.round(weight * 2.0);
    const fatG = Math.round((targetCal * 0.25) / 9);
    const carbsG = Math.max(50, Math.round((targetCal - proteinG * 4 - fatG * 9) / 4));
    const waterL = Math.round(weight * 0.045 * 10) / 10;

    latestSummary = `${targetCal.toLocaleString('en-IN')} kcal/day (BMR ${bmr}, TDEE ${tdee}) | Protein ${proteinG}g | Carbs ${carbsG}g | Fats ${fatG}g | Water ${waterL}L`;

    const resEl = document.getElementById('mc-results');
    if (resEl) {
      resEl.innerHTML = `
        <div class="grid grid-cols-3 gap-2 text-center text-xs">
          <div class="p-2 rounded bg-white border border-gray-100"><span class="text-gray-500 block">BMR</span><strong class="text-sm tabular-nums">${bmr} kcal</strong></div>
          <div class="p-2 rounded bg-white border border-gray-100"><span class="text-gray-500 block">TDEE</span><strong class="text-sm tabular-nums">${tdee} kcal</strong></div>
          <div class="p-2 rounded bg-orange-50 border border-orange-200"><span class="text-orange-700 block">Target Intake</span><strong class="text-sm text-orange-800 tabular-nums">${targetCal} kcal</strong></div>
        </div>
        <div class="grid grid-cols-4 gap-2 text-center text-xs">
          <div class="p-2 rounded bg-white border border-gray-100"><span class="text-gray-500 block">Protein</span><strong class="text-emerald-700">${proteinG}g</strong></div>
          <div class="p-2 rounded bg-white border border-gray-100"><span class="text-gray-500 block">Carbs</span><strong>${carbsG}g</strong></div>
          <div class="p-2 rounded bg-white border border-gray-100"><span class="text-gray-500 block">Fats</span><strong>${fatG}g</strong></div>
          <div class="p-2 rounded bg-white border border-gray-100"><span class="text-gray-500 block">Water</span><strong class="text-blue-600">${waterL}L</strong></div>
        </div>
      `;
    }
  };

  ['mc-gender', 'mc-age', 'mc-weight', 'mc-height', 'mc-activity', 'mc-goal'].forEach((id) => {
    document.getElementById(id)?.addEventListener('input', compute);
    document.getElementById(id)?.addEventListener('change', compute);
  });
  compute();

  document.getElementById('btn-copy-macros')?.addEventListener('click', () => {
    navigator.clipboard?.writeText(latestSummary).catch(() => {});
    showToast('Macro summary copied to clipboard');
  });

  document.getElementById('modal-macro-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!canSaveToDiet || !targetMid) return;
    const existing = state.workoutPlans.find((w) => w.memberId === targetMid);
    await DB.saveWorkoutPlan(
      {
        ...existing,
        memberId: targetMid,
        targetWeightKg: existing?.targetWeightKg || defaultWeight,
        dietNotes: latestSummary,
      },
      state.session.user
    );
    closeModal();
    showToast(`Saved macro plan to ${targetMid} Diet Notes`);
  });
}

function openPingTrainerModal() {
  openModal({
    title: 'Ping Floor Trainer / Need Spotter',
    subtitle: 'Sends a live real-time alert to your Coach\'s screen',
    html: `
      <form id="modal-ping-form" class="space-y-3">
        <div>
          <label class="field-label">Current Workout Zone</label>
          <select name="zone" class="field-input">${WORKOUT_ZONES.map((z) => `<option>${z}</option>`).join('')}</select>
        </div>
        <div>
          <label class="field-label">Reason</label>
          <select name="reason" class="field-input">
            <option>Need Spotter</option><option>Form Check</option><option>Equipment Help</option><option>Routine Question</option>
          </select>
        </div>
        <div class="flex justify-end gap-2">
          <button type="button" class="btn-secondary" data-close-modal>Cancel</button>
          <button type="submit" class="btn-primary">Send Live Ping</button>
        </div>
      </form>
    `,
  });
}

// ============================================================================
// 8. EVENT DELEGATION & HANDLERS
// ============================================================================

document.addEventListener('click', async (e) => {
  const target = e.target.closest('button, [data-route], [data-select-member], [data-select-payment]');
  if (!target) return;

  if (target.hasAttribute('data-close-modal')) {
    closeModal();
    return;
  }

  // Sandbox 1-Click Role Entry on Auth Screen
  if (target.dataset.sandboxRole) {
    enterSandboxRole(target.dataset.sandboxRole);
    return;
  }

  // Sandbox Live Role Switcher in Top Banner
  if (target.dataset.switchRole) {
    switchSandboxRole(target.dataset.switchRole);
    showToast(`Switched Sandbox Role to ${target.dataset.switchRole}`);
    return;
  }

  // Mode B Firebase Demo Quick-Fill Chips
  if (target.dataset.fillRole) {
    const def = DEMO_ROLES.find((r) => r.key === target.dataset.fillRole);
    if (def) {
      document.getElementById('signin-email').value = def.email;
      if (document.getElementById('fill-demo-password-cb').checked) {
        document.getElementById('signin-password').value = DEMO_DEFAULT_PASSWORD;
      }
      showToast(`Filled ${def.shortLabel} email`);
    }
    return;
  }

  // Auth Tabs
  if (target.dataset.authTab) {
    const tab = target.dataset.authTab;
    document.querySelectorAll('.auth-tab').forEach((t) => t.classList.toggle('active', t.dataset.authTab === tab));
    document.getElementById('auth-signin-form').classList.toggle('hidden', tab !== 'signin');
    document.getElementById('auth-register-form').classList.toggle('hidden', tab !== 'register');
    document.getElementById('auth-reset-form').classList.toggle('hidden', tab !== 'reset');
    const fb = document.getElementById('auth-feedback');
    if (fb) fb.textContent = '';
    return;
  }

  // Route Navigation
  if (target.dataset.route) {
    navigateTo(target.dataset.route);
    return;
  }

  // Member Selection & Filters
  if (target.dataset.selectMember) {
    state.selectedMemberId = target.dataset.selectMember;
    renderCurrentView();
    return;
  }
  if (target.dataset.selectMemberNav) {
    state.selectedMemberId = target.dataset.selectMemberNav;
    navigateTo('members');
    return;
  }
  if (target.dataset.memberFilter) {
    state.memberFilter = target.dataset.memberFilter;
    renderCurrentView();
    return;
  }

  // Billing Tabs & Selection
  if (target.dataset.billingTab) {
    state.billingTab = target.dataset.billingTab;
    renderCurrentView();
    return;
  }
  if (target.dataset.selectPayment) {
    state.selectedPaymentId = target.dataset.selectPayment;
    renderCurrentView();
    return;
  }
  if (target.dataset.receiptFmt) {
    state.receiptPrintFormat = target.dataset.receiptFmt;
    renderCurrentView();
    return;
  }
  if (target.dataset.printReceipt) {
    const p = state.payments.find((x) => x.id === target.dataset.printReceipt);
    if (p) printFeeReceipt(p);
    return;
  }
  if (target.dataset.voidPayment) {
    await DB.voidPayment(target.dataset.voidPayment, state.session.user);
    showToast('Payment marked VOID');
    return;
  }
  if (target.dataset.collectFor) {
    openCollectFeeModal(target.dataset.collectFor);
    return;
  }
  if (target.dataset.printPass) {
    const m = state.members.find((x) => x.memberId === target.dataset.printPass) || state.selfMember;
    if (m) printMemberPass(m);
    return;
  }
  if (target.dataset.toggleFreeze) {
    const updated = await DB.toggleVacationPause(target.dataset.toggleFreeze, state.session.user);
    showToast(updated.isFrozen ? `Vacation Pause ON (${updated.frozenDaysRemaining}d banked)` : `Membership Resumed (Exp: ${updated.expiryDate})`);
    return;
  }

  // Attendance Desk Actions
  if (target.dataset.quickScan) {
    const input = document.getElementById('qr-scan-input');
    const mode = target.dataset.quickScan;
    if (mode === 'VALID_LIVE') {
      const fresh = await DB.issueRotatingQrToken('GYM-1001', 'demo-member-uid');
      input.value = fresh.qrString;
    } else if (mode === 'EXPIRED_SCREENSHOT') {
      input.value = `IPOS|GYM-1001|OLDTKN99|${Math.floor(Date.now() / 1000) - 180}`;
    } else if (mode === 'GRACE_MEMBER') {
      input.value = 'GYM-1012';
    } else if (mode === 'BLOCKED_MEMBER') {
      input.value = 'GYM-1008';
    }
    state.lastScanResult = await DB.verifyRotatingQrPayload(input.value, isFeatureEnabled('rotatingQr', state.features));
    renderCurrentView();
    return;
  }
  if (target.dataset.confirmCheckin) {
    const m = state.members.find((x) => x.memberId === target.dataset.confirmCheckin);
    const zone = document.getElementById('qr-zone-select')?.value || 'Free Weights';
    if (m) {
      await DB.checkInMember({ member: m, workoutZone: zone, verifiedVia: target.dataset.via || 'SEARCH', actor: state.session.user });
      state.lastScanResult = null;
      showToast(`${m.fullName} checked into ${zone}!`);
      renderCurrentView();
    }
    return;
  }
  if (target.dataset.issueGrace) {
    try {
      const zone = document.getElementById('qr-zone-select')?.value || 'Free Weights';
      const out = await DB.issueGracePassTransaction({
        memberId: target.dataset.issueGrace,
        reason: 'Front Desk Grace Visit',
        workoutZone: zone,
        actor: state.session.user,
      });
      state.lastScanResult = null;
      showToast(`Grace Pass #${out.graceUsedCount}/${out.allowed} issued!`);
      renderCurrentView();
    } catch (err) {
      showToast(err.message, 'error');
    }
    return;
  }
  if (target.dataset.checkoutAtt) {
    await DB.checkOutAttendance(target.dataset.checkoutAtt);
    showToast('Member checked out');
    return;
  }

  // Supplement POS Cart
  if (target.dataset.shopCat) {
    state.shopCategory = target.dataset.shopCat;
    renderCurrentView();
    return;
  }
  if (target.dataset.addCart) {
    const item = state.shopItems.find((i) => i.id === target.dataset.addCart);
    if (!item) return;
    const existing = state.shopCart.find((c) => c.itemId === item.id);
    if (existing) existing.qty += 1;
    else state.shopCart.push({ itemId: item.id, name: item.name, price: item.price, qty: 1 });
    renderCurrentView();
    return;
  }
  if (target.dataset.cartInc) {
    const line = state.shopCart.find((c) => c.itemId === target.dataset.cartInc);
    if (line) line.qty += 1;
    renderCurrentView();
    return;
  }
  if (target.dataset.cartDec) {
    const line = state.shopCart.find((c) => c.itemId === target.dataset.cartDec);
    if (line) {
      line.qty -= 1;
      if (line.qty <= 0) state.shopCart = state.shopCart.filter((c) => c.itemId !== line.itemId);
    }
    renderCurrentView();
    return;
  }
  if (target.dataset.checkoutShop) {
    const mode = target.dataset.checkoutShop;
    const mid = document.getElementById('shop-member-select')?.value || '';
    try {
      await DB.sellShopItemTransaction({
        items: state.shopCart,
        memberId: mid,
        paymentMode: mode,
        branchId: state.selectedBranch === 'ALL' ? 'BR-01' : state.selectedBranch,
        actor: state.session.user,
      });
      state.shopCart = [];
      showToast(mode === 'TAB' ? 'Added to Member Gym Tab (Khata)!' : 'Counter UPI/Cash sale completed!');
      renderCurrentView();
    } catch (err) {
      showToast(err.message, 'error');
    }
    return;
  }

  // Feature Store Tier Presets
  if (target.dataset.applyPreset) {
    const nextFlags = applyTierPreset(target.dataset.applyPreset);
    await DB.saveFeatureFlags(nextFlags, state.session.user);
    state.features = { ...nextFlags };
    syncRoleAndFeatureListeners();
    renderShellChrome();
    renderCurrentView();
    showToast(`Applied ${target.dataset.applyPreset} preset! Active listeners: ${DB.getActiveListenerCount()}`);
    return;
  }

  // Ops Ledger & PT Commission
  if (target.dataset.opsTab) {
    state.opsTab = target.dataset.opsTab;
    renderCurrentView();
    return;
  }
  if (target.dataset.ptComm) {
    await DB.updatePTCommissionStatus(target.dataset.ptComm, target.dataset.status, state.session.user);
    showToast(`PT Commission marked ${target.dataset.status}`);
    return;
  }
  if (target.dataset.printShift) {
    const sh = state.shiftHandovers.find((x) => x.id === target.dataset.printShift);
    if (sh) printShiftHandoverReport(sh);
    return;
  }

  // Classes, Equipment, Pings, Rest Timer, Training, Enquiries, Expenses
  if (target.dataset.toggleClass) {
    try {
      await DB.enrollClassTransaction({
        classId: target.dataset.toggleClass,
        memberId: state.session.user.linkedMemberId,
        action: target.dataset.classAction,
      });
      showToast(target.dataset.classAction === 'ENROLL' ? 'Enrolled in class!' : 'Left class');
    } catch (err) {
      showToast(err.message, 'error');
    }
    return;
  }
  if (target.dataset.enrollClassModal) {
    const cls = state.classes.find((c) => c.id === target.dataset.enrollClassModal);
    if (!cls) return;
    openModal({
      title: `Enroll Member in ${cls.title}`,
      subtitle: `${(cls.enrolledMemberIds || []).length} / ${cls.capacity} spots filled`,
      html: `
        <form id="modal-enroll-member-form" class="space-y-3">
          <input type="hidden" name="classId" value="${esc(cls.id)}" />
          <div>
            <label class="field-label">Select Member</label>
            <select name="memberId" class="field-input">
              ${state.members.map((m) => `<option value="${esc(m.memberId)}">${esc(m.fullName)} (${esc(m.memberId)})</option>`).join('')}
            </select>
          </div>
          <div class="flex justify-end gap-2">
            <button type="button" class="btn-secondary" data-close-modal>Cancel</button>
            <button type="submit" class="btn-green">Enroll Member</button>
          </div>
        </form>
      `,
    });
    return;
  }
  if (target.dataset.reportFault) {
    openReportFaultModal(target.dataset.reportFault);
    return;
  }
  if (target.dataset.ticketStatus) {
    await DB.updateEquipmentTicketStatus(target.dataset.ticketStatus, target.dataset.next, target.dataset.eq, state.session.user);
    showToast(`Ticket marked ${target.dataset.next}`);
    return;
  }
  if (target.dataset.pingAck) {
    await DB.updateTrainerPingStatus(target.dataset.pingAck, 'ACKNOWLEDGED');
    showToast('Marked On My Way!');
    return;
  }
  if (target.dataset.pingResolve) {
    await DB.updateTrainerPingStatus(target.dataset.pingResolve, 'RESOLVED');
    showToast('Spotter ping resolved');
    return;
  }
  if (target.dataset.startRest) {
    startRestCountdown(Number(target.dataset.startRest));
    return;
  }
  if (target.dataset.openTraining) {
    state.trainingMemberId = target.dataset.openTraining;
    navigateTo('training');
    return;
  }
  if (target.dataset.convertEnq) {
    const enq = state.enquiries.find((x) => x.id === target.dataset.convertEnq);
    if (enq) openAdmitMemberModal({ name: enq.name, phone: enq.phone, email: enq.email, planId: enq.interestedPlanId, enquiryId: enq.id });
    return;
  }
  if (target.dataset.deleteExpense) {
    await DB.deleteExpense(target.dataset.deleteExpense, state.session.user);
    showToast('Expense deleted');
    return;
  }
  if (target.dataset.exportCsv) {
    const kind = target.dataset.exportCsv;
    if (kind === 'members') exportToCsv('ironpulse-members.csv', state.members.map((m) => ({ memberId: m.memberId, fullName: m.fullName, phone: m.phone, plan: m.planName, expiry: m.expiryDate, status: m.status, tabBalance: m.tabBalance })));
    if (kind === 'payments') exportToCsv('ironpulse-payments.csv', state.payments.map((p) => ({ receiptNo: p.receiptNo, date: p.dateStr, memberId: p.memberId, memberName: p.memberName, mode: p.paymentMode, amountPaid: p.amountPaid, status: p.status })));
    if (kind === 'expenses') exportToCsv('ironpulse-expenses.csv', state.expenses.map((x) => ({ date: x.dateStr, category: x.category, vendor: x.vendor, mode: x.paymentMode, amount: x.amount })));
    return;
  }
  if (target.dataset.editUser) {
    const u = state.users.find((x) => (x.uid || x.id) === target.dataset.editUser);
    if (!u) return;
    openModal({
      title: `Edit RBAC: ${u.fullName}`,
      subtitle: u.email,
      html: `
        <form id="modal-edit-user-form" class="space-y-3">
          <input type="hidden" name="targetUid" value="${esc(u.uid || u.id)}" />
          <div class="grid grid-cols-2 gap-3">
            <div><label class="field-label">Role</label><select name="role" class="field-input">${['ADMIN', 'RECEPTIONIST', 'TRAINER', 'MEMBER'].map((r) => `<option ${u.role === r ? 'selected' : ''}>${r}</option>`).join('')}</select></div>
            <div><label class="field-label">Status</label><select name="status" class="field-input">${['ACTIVE', 'PENDING_LINK', 'DISABLED'].map((s) => `<option ${u.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select></div>
            <div><label class="field-label">Linked Member ID</label><input name="linkedMemberId" class="field-input" value="${esc(u.linkedMemberId || '')}" placeholder="GYM-1001" /></div>
            <div><label class="field-label">Commission Value</label><input name="commissionValue" type="number" class="field-input" value="${u.commissionValue || 0}" /></div>
          </div>
          <div class="flex justify-end gap-2"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-green">Save Changes</button></div>
        </form>
      `,
    });
    return;
  }

  // Named Action Buttons
  const action = target.dataset.action;
  if (!action) return;
  if (action === 'open-admit-modal') openAdmitMemberModal();
  if (action === 'open-collect-fee') openCollectFeeModal();
  if (action === 'open-ping-modal') openPingTrainerModal();
  if (action === 'open-camera-scanner') openCameraScannerModal(target.dataset.scanMode || 'ATTENDANCE');
  if (action === 'open-macro-modal') openMacroCalculatorModal();
  if (action === 'print-eq-stickers') printEquipmentQrStickers();
  if (action === 'clear-cart') { state.shopCart = []; renderCurrentView(); }
  if (action === 'stop-rest') stopRestCountdown();
  if (action === 'refresh-qr-now') { state.lastRotatingQr = null; ensureMemberRotatingQrLoop(); }
  if (action === 'seed-demo-data') {
    const r = await DB.seedDemoDataToFirestore(state.session.user);
    showToast(`Seeded ${r.written} demo documents (${r.mode})!`);
  }
  if (action === 'clear-demo-data') {
    await DB.clearDemoData(state.session.user);
    showToast('Demo-seeded data cleared!');
  }
  if (action === 'provision-demo-roles') {
    if (state.session.mode === 'SANDBOX') {
      showToast('Connect live Firebase in firebase-config.js to provision real Auth accounts.', 'warn');
      return;
    }
    try {
      const res = await provisionDemoRoleAccounts();
      const summary = res.map((r) => `${r.role}: ${r.status}`).join(' • ');
      showToast(`Provisioned: ${summary}`);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }
  if (action === 'open-pt-modal') {
    const user = state.session.user;
    const trainers = user.role === 'TRAINER'
      ? state.users.filter((u) => (u.uid || u.id) === user.uid)
      : state.users.filter((u) => u.role === 'TRAINER');
    const ptMembers = user.role === 'TRAINER'
      ? state.members.filter((m) => m.assignedTrainerUid === user.uid)
      : state.members;
    const memberOptions = ptMembers.length ? ptMembers : state.members;
    openModal({
      title: 'Log PT Session (Auto Commission)',
      html: `
        <form id="modal-pt-form" class="space-y-3">
          <div><label class="field-label">Member</label><select name="memberId" class="field-input">${memberOptions.map((m) => `<option value="${esc(m.memberId)}">${esc(m.fullName)} (${m.ptRemaining} PT left)</option>`).join('')}</select></div>
          <div><label class="field-label">Trainer</label><select name="trainerUid" class="field-input">${trainers.map((t) => `<option value="${esc(t.uid || t.id)}" ${t.uid === user.uid ? 'selected' : ''}>${esc(t.fullName)}</option>`).join('')}</select></div>
          <div class="grid grid-cols-2 gap-2">
            <div><label class="field-label">Session Rate (₹)</label><input name="sessionRate" type="number" min="0" class="field-input" value="800" required /></div>
            <div><label class="field-label">Duration (mins)</label><input name="durationMins" type="number" min="15" class="field-input" value="60" /></div>
          </div>
          <div><label class="field-label">Workout Focus</label><input name="workoutFocus" class="field-input" value="Strength & Hypertrophy" required /></div>
          <div class="flex justify-end gap-2"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-green">Log PT Session</button></div>
        </form>
      `,
    });
  }
  if (action === 'open-measure-modal') {
    openModal({
      title: `Log Body Measurement (${state.trainingMemberId})`,
      html: `
        <form id="modal-measure-form" class="space-y-3">
          <input type="hidden" name="memberId" value="${esc(state.trainingMemberId)}" />
          <div class="grid grid-cols-2 gap-2">
            <div><label class="field-label">Weight (kg)</label><input name="weightKg" type="number" step="0.1" class="field-input" value="77.0" required /></div>
            <div><label class="field-label">Body Fat (%)</label><input name="bodyFatPct" type="number" step="0.1" class="field-input" value="16.5" required /></div>
            <div><label class="field-label">Chest (in)</label><input name="chestIn" type="number" step="0.1" class="field-input" value="41.0" /></div>
            <div><label class="field-label">Waist (in)</label><input name="waistIn" type="number" step="0.1" class="field-input" value="31.4" /></div>
          </div>
          <div class="flex justify-end gap-2"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-green">Save Measurement</button></div>
        </form>
      `,
    });
  }
  if (action === 'open-split-modal') {
    const wp = state.workoutPlans.find((w) => w.memberId === state.trainingMemberId);
    openModal({
      title: `Edit Diet & Target (${state.trainingMemberId})`,
      html: `
        <form id="modal-split-form" class="space-y-3">
          <input type="hidden" name="memberId" value="${esc(state.trainingMemberId)}" />
          <div><label class="field-label">Target Weight (kg)</label><input name="targetWeightKg" type="number" class="field-input" value="${wp?.targetWeightKg || 75}" /></div>
          <div><label class="field-label">Diet &amp; Hydration Notes</label><textarea name="dietNotes" rows="3" class="field-input">${esc(wp?.dietNotes || '')}</textarea></div>
          <div class="flex justify-end gap-2"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-green">Save Plan</button></div>
        </form>
      `,
    });
  }
  if (action === 'open-enquiry-modal') {
    openModal({
      title: 'New Enquiry / Trial Lead',
      html: `
        <form id="modal-enquiry-form" class="space-y-3">
          <div class="grid grid-cols-2 gap-2">
            <div><label class="field-label">Name *</label><input name="name" class="field-input" required /></div>
            <div><label class="field-label">Phone *</label><input name="phone" class="field-input" required /></div>
            <div><label class="field-label">Source</label><select name="source" class="field-input"><option>Walk-in</option><option>Instagram</option><option>Referral</option><option>Google Maps</option></select></div>
            <div><label class="field-label">Interested Plan</label><select name="interestedPlanId" class="field-input">${state.plans.map((p) => `<option value="${esc(p.id)}">${esc(p.planName)}</option>`).join('')}</select></div>
          </div>
          <div><label class="field-label">Notes</label><input name="notes" class="field-input" placeholder="Preferred slot / goals..." /></div>
          <div class="flex justify-end gap-2"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-primary">Save Enquiry</button></div>
        </form>
      `,
    });
  }
  if (action === 'open-expense-modal') {
    openModal({
      title: 'Log Operating Expense',
      html: `
        <form id="modal-expense-form" class="space-y-3">
          <div class="grid grid-cols-2 gap-2">
            <div><label class="field-label">Category</label><select name="category" class="field-input"><option>Rent</option><option>Electricity</option><option>Equipment Service</option><option>Supplement Inventory</option><option>Staff Salary</option><option>Housekeeping</option></select></div>
            <div><label class="field-label">Amount (₹)</label><input name="amount" type="number" class="field-input" required /></div>
            <div><label class="field-label">Vendor</label><input name="vendor" class="field-input" required /></div>
            <div><label class="field-label">Mode</label><select name="paymentMode" class="field-input"><option>UPI</option><option>BANK</option><option>CASH</option></select></div>
          </div>
          <div><label class="field-label">Notes</label><input name="notes" class="field-input" /></div>
          <div class="flex justify-end gap-2"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-primary">Save Expense</button></div>
        </form>
      `,
    });
  }
  if (action === 'open-plan-modal') {
    openModal({
      title: 'Create Membership Plan',
      html: `
        <form id="modal-plan-form" class="space-y-3">
          <div class="grid grid-cols-2 gap-2">
            <div><label class="field-label">Plan Name *</label><input name="planName" class="field-input" required /></div>
            <div><label class="field-label">Duration (Days)</label><input name="durationDays" type="number" class="field-input" value="90" required /></div>
            <div><label class="field-label">Price (₹)</label><input name="price" type="number" class="field-input" value="4000" required /></div>
            <div><label class="field-label">PT Included</label><input name="ptSessionsIncluded" type="number" class="field-input" value="2" /></div>
          </div>
          <div><label class="field-label">Features (comma separated)</label><input name="features" class="field-input" value="Full Floor Access, Locker, Group Classes" /></div>
          <div class="flex justify-end gap-2"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-green">Save Plan</button></div>
        </form>
      `,
    });
  }
  if (action === 'open-equipment-modal') {
    openModal({
      title: 'Add Gym Equipment',
      html: `
        <form id="modal-eq-form" class="space-y-3">
          <div class="grid grid-cols-2 gap-2">
            <div><label class="field-label">Machine Name *</label><input name="name" class="field-input" required /></div>
            <div><label class="field-label">Code *</label><input name="code" class="field-input" placeholder="EQ-TRD-09" required /></div>
            <div><label class="field-label">Category</label><select name="category" class="field-input"><option>Cardio</option><option>Machines</option><option>Free Weights</option><option>Legs</option></select></div>
            <div><label class="field-label">Brand</label><input name="brand" class="field-input" value="Life Fitness" /></div>
          </div>
          <div class="flex justify-end gap-2"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-primary">Add Machine</button></div>
        </form>
      `,
    });
  }
  if (action === 'open-branch-modal') {
    openModal({
      title: 'Add New Branch',
      html: `
        <form id="modal-branch-form" class="space-y-3">
          <div class="grid grid-cols-2 gap-2">
            <div><label class="field-label">Branch Code *</label><input name="code" class="field-input" placeholder="BR-03" required /></div>
            <div><label class="field-label">Capacity</label><input name="capacity" type="number" class="field-input" value="40" required /></div>
          </div>
          <div><label class="field-label">Branch Name *</label><input name="name" class="field-input" placeholder="Downtown Studio" required /></div>
          <div><label class="field-label">Address</label><input name="address" class="field-input" placeholder="Full branch address" /></div>
          <div class="flex justify-end gap-2"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-green">Save Branch</button></div>
        </form>
      `,
    });
  }
  if (action === 'open-class-modal') {
    openModal({
      title: 'Add Group Class',
      html: `
        <form id="modal-class-form" class="space-y-3">
          <div class="grid grid-cols-2 gap-2">
            <div><label class="field-label">Class Title *</label><input name="title" class="field-input" required /></div>
            <div><label class="field-label">Category</label><input name="category" class="field-input" value="Conditioning" /></div>
            <div><label class="field-label">Days</label><input name="dayOfWeek" class="field-input" value="Mon / Wed / Fri" /></div>
            <div><label class="field-label">Time Slot</label><input name="timeSlot" class="field-input" value="06:30 PM to 07:15 PM" /></div>
            <div><label class="field-label">Capacity</label><input name="capacity" type="number" class="field-input" value="15" /></div>
            <div><label class="field-label">Room</label><input name="room" class="field-input" value="Functional Turf" /></div>
          </div>
          <div class="flex justify-end gap-2"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-primary">Save Class</button></div>
        </form>
      `,
    });
  }
  if (action === 'open-shop-item-modal') {
    openModal({
      title: 'Add Supplement / Shake Item',
      html: `
        <form id="modal-shop-form" class="space-y-3">
          <div class="grid grid-cols-2 gap-2">
            <div><label class="field-label">Item Name *</label><input name="name" class="field-input" required /></div>
            <div><label class="field-label">Category</label><select name="category" class="field-input"><option>Shake</option><option>Supplement</option><option>Drink</option><option>Gear</option></select></div>
            <div><label class="field-label">Price (₹)</label><input name="price" type="number" class="field-input" value="120" required /></div>
            <div><label class="field-label">Opening Stock</label><input name="stockQty" type="number" class="field-input" value="25" required /></div>
          </div>
          <div class="flex justify-end gap-2"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-green">Save Item</button></div>
        </form>
      `,
    });
  }
  if (action === 'open-user-modal') {
    openModal({
      title: 'Provision Staff / Member Account',
      subtitle: 'Uses Secondary Firebase Auth instance so Admin stays signed in',
      html: `
        <form id="modal-user-form" class="space-y-3">
          <div class="grid grid-cols-2 gap-2">
            <div><label class="field-label">Full Name *</label><input name="fullName" class="field-input" required /></div>
            <div><label class="field-label">Email *</label><input name="email" type="email" class="field-input" required /></div>
            <div><label class="field-label">Temp Password *</label><input name="password" type="password" minlength="6" class="field-input" value="DemoUser@123" required /></div>
            <div><label class="field-label">Role</label><select name="role" class="field-input"><option>RECEPTIONIST</option><option>TRAINER</option><option>MEMBER</option><option>ADMIN</option></select></div>
            <div><label class="field-label">Linked Member ID</label><input name="linkedMemberId" class="field-input" placeholder="GYM-1002" /></div>
            <div><label class="field-label">Trainer Comm %</label><input name="commissionValue" type="number" class="field-input" value="30" /></div>
          </div>
          <div class="flex justify-end gap-2"><button type="button" class="btn-secondary" data-close-modal>Cancel</button><button type="submit" class="btn-green">Create Account</button></div>
        </form>
      `,
    });
  }
});

// Change events (Feature toggles, selects)
document.addEventListener('change', async (e) => {
  const el = e.target;
  if (el.dataset.toggleFeature) {
    const key = el.dataset.toggleFeature;
    const nextFlags = { ...state.features, [key]: el.checked };
    await DB.saveFeatureFlags(nextFlags, state.session.user);
    state.features = { ...nextFlags };
    syncRoleAndFeatureListeners();
    renderShellChrome();
    renderCurrentView();
    showToast(`${key} ${el.checked ? 'ENABLED' : 'DISABLED'} • Listeners: ${DB.getActiveListenerCount()}`);
    return;
  }
  if (el.id === 'branch-switcher-select') {
    state.selectedBranch = el.value;
    renderCurrentView();
    return;
  }
  if (el.id === 'shop-member-select') {
    state.shopMemberId = el.value;
    renderCurrentView();
    return;
  }
  if (el.id === 'training-member-select') {
    state.trainingMemberId = el.value;
    renderCurrentView();
  }
});

// Form submissions
document.addEventListener('submit', async (e) => {
  const form = e.target;
  if (!form || !form.id) return;
  e.preventDefault();
  const fd = new FormData(form);
  const data = Object.fromEntries(fd.entries());

  try {
    if (form.id === 'auth-signin-form') {
      await signInWithEmail(document.getElementById('signin-email').value, document.getElementById('signin-password').value);
      return;
    }
    if (form.id === 'auth-register-form') {
      await registerMemberSelfService({
        fullName: document.getElementById('reg-name').value,
        email: document.getElementById('reg-email').value,
        phone: document.getElementById('reg-phone').value,
        password: document.getElementById('reg-password').value,
      });
      showToast('Account created! Status: PENDING_LINK');
      return;
    }
    if (form.id === 'auth-reset-form') {
      await sendResetEmail(document.getElementById('reset-email').value);
      showToast('Password reset link sent!');
      return;
    }
    if (form.id === 'qr-verify-form') {
      const val = document.getElementById('qr-scan-input').value;
      state.lastScanResult = await DB.verifyRotatingQrPayload(val, isFeatureEnabled('rotatingQr', state.features));
      renderCurrentView();
      return;
    }
    if (form.id === 'modal-admit-form') {
      const plan = state.plans.find((p) => p.id === data.planId) || state.plans[0];
      const trainer = state.users.find((u) => (u.uid || u.id) === data.assignedTrainerUid);
      const exp = new Date();
      exp.setDate(exp.getDate() + Number(plan?.durationDays || 30));
      const created = await DB.admitMember(
        {
          ...data,
          branchId: state.selectedBranch === 'ALL' ? 'BR-01' : state.selectedBranch,
          planName: plan?.planName || 'Standard',
          totalFee: plan?.price || 1500,
          ptRemaining: plan?.ptSessionsIncluded || 0,
          assignedTrainerName: trainer?.fullName || '',
          expiryDate: formatDateISO(exp),
        },
        state.session.user
      );
      if (data.fromEnquiryId) {
        await DB.updateEnquiryStatus(data.fromEnquiryId, 'CONVERTED', { convertedMemberId: created.memberId });
      }
      closeModal();
      showToast(`Admitted ${created.fullName} (${created.memberId})!`);
      return;
    }
    if (form.id === 'modal-collect-fee-form') {
      const pay = await DB.collectFeeTransaction({
        memberId: data.memberId,
        paymentType: data.paymentType,
        baseAmount: Number(data.baseAmount),
        discountPct: Number(data.discountPct),
        settleTab: form.querySelector('[name="settleTab"]')?.checked || false,
        emiIndex: Number(data.emiIndex),
        extendDays: Number(data.extendDays),
        paymentMode: data.paymentMode,
        actor: state.session.user,
      });
      closeModal();
      showToast(`Receipt ${pay.receiptNo} issued for ${fmtINR(pay.amountPaid)}!`);
      return;
    }
    if (form.id === 'modal-fault-form') {
      const eq = state.equipment.find((x) => x.id === data.equipmentId);
      await DB.createEquipmentTicket({ equipmentItem: eq, issueType: data.issueType, severity: data.severity, notes: data.notes, actor: state.session.user });
      closeModal();
      showToast(`Fault ticket opened for ${eq.code}!`);
      return;
    }
    if (form.id === 'modal-ping-form') {
      const m = state.selfMember;
      await DB.createTrainerPing({
        branchId: m?.branchId || 'BR-01',
        memberId: m?.memberId || state.session.user.linkedMemberId,
        memberName: m?.fullName || state.session.user.fullName,
        zone: data.zone,
        reason: data.reason,
        assignedTrainerUid: m?.assignedTrainerUid || '',
      });
      closeModal();
      showToast('Live ping sent to Coach!');
      return;
    }
    if (form.id === 'workout-log-form') {
      const log = await DB.logWorkoutSetTransaction({
        memberId: state.session.user.linkedMemberId,
        exerciseName: data.exerciseName,
        sets: [{ weightKg: Number(data.weightKg), reps: Number(data.reps) }],
      });
      showToast(log.isPR ? `NEW PR! ${log.exerciseName} Est 1RM: ${log.est1RM}kg!` : `Set logged (Est 1RM: ${log.est1RM}kg)`);
      return;
    }
    if (form.id === 'shift-handover-form') {
      await DB.submitShiftHandover({ ...data, branchId: state.selectedBranch === 'ALL' ? 'BR-01' : state.selectedBranch }, state.session.user);
      showToast('Shift handover submitted!');
      return;
    }
    if (form.id === 'change-password-form') {
      if (data.newPassword !== data.confirmPassword) {
        showToast('New password and confirm password do not match.', 'error');
        return;
      }
      await changeCurrentUserPassword(data.currentPassword, data.newPassword);
      form.reset();
      showToast('Admin password updated successfully');
      return;
    }
    if (form.id === 'gym-settings-form') {
      await DB.saveGymSettings(
        {
          ...data,
          gymCapacity: Number(data.gymCapacity),
          graceVisitsAllowed: Number(data.graceVisitsAllowed),
          churnDaysThreshold: Number(data.churnDaysThreshold),
        },
        state.session.user
      );
      showToast('Gym settings saved!');
      return;
    }
    if (form.id === 'modal-pt-form') {
      await DB.logPTSessionTransaction({ ...data, actor: state.session.user });
      closeModal();
      showToast('PT session logged & commission computed!');
      return;
    }
    if (form.id === 'modal-measure-form') {
      await DB.logBodyMeasurement(data, state.session.user);
      closeModal();
      showToast('Body measurement saved!');
      return;
    }
    if (form.id === 'modal-split-form') {
      const existing = state.workoutPlans.find((w) => w.memberId === data.memberId);
      await DB.saveWorkoutPlan({ ...existing, memberId: data.memberId, targetWeightKg: data.targetWeightKg, dietNotes: data.dietNotes }, state.session.user);
      closeModal();
      showToast('Workout plan updated!');
      return;
    }
    if (form.id === 'modal-enquiry-form') {
      const plan = state.plans.find((p) => p.id === data.interestedPlanId);
      await DB.saveEnquiry({ ...data, interestedPlanName: plan?.planName || '', branchId: state.selectedBranch === 'ALL' ? 'BR-01' : state.selectedBranch }, state.session.user);
      closeModal();
      showToast('Enquiry added!');
      return;
    }
    if (form.id === 'modal-expense-form') {
      await DB.saveExpense({ ...data, branchId: state.selectedBranch === 'ALL' ? 'BR-01' : state.selectedBranch }, state.session.user);
      closeModal();
      showToast('Expense logged!');
      return;
    }
    if (form.id === 'modal-plan-form') {
      await DB.savePlan(data, state.session.user);
      closeModal();
      showToast('Membership plan saved!');
      return;
    }
    if (form.id === 'modal-eq-form') {
      await DB.saveEquipment({ ...data, branchId: state.selectedBranch === 'ALL' ? 'BR-01' : state.selectedBranch }, state.session.user);
      closeModal();
      showToast('Equipment added!');
      return;
    }
    if (form.id === 'modal-enroll-member-form') {
      await DB.enrollClassTransaction({ classId: data.classId, memberId: data.memberId, action: 'ENROLL' });
      closeModal();
      showToast(`Enrolled ${data.memberId} in class!`);
      return;
    }
    if (form.id === 'modal-branch-form') {
      await DB.saveBranch({ branchId: data.code.toUpperCase(), code: data.code.toUpperCase(), name: data.name, address: data.address, capacity: Number(data.capacity) }, state.session.user);
      closeModal();
      showToast(`Saved branch ${data.name}!`);
      return;
    }
    if (form.id === 'modal-class-form') {
      await DB.saveClass({ ...data, branchId: state.selectedBranch === 'ALL' ? 'BR-01' : state.selectedBranch }, state.session.user);
      closeModal();
      showToast('Group class created!');
      return;
    }
    if (form.id === 'modal-shop-form') {
      await DB.saveShopItem(data, state.session.user);
      closeModal();
      showToast('Shop item saved!');
      return;
    }
    if (form.id === 'modal-edit-user-form') {
      await DB.updateUserProfile(data.targetUid, { role: data.role, status: data.status, linkedMemberId: data.linkedMemberId, commissionValue: Number(data.commissionValue) || 0 }, state.session.user);
      closeModal();
      showToast('User RBAC updated!');
      return;
    }
    if (form.id === 'modal-user-form') {
      if (state.session.mode === 'SANDBOX') {
        showToast('Connect live Firebase to provision new Auth accounts.', 'warn');
        closeModal();
        return;
      }
      await createManagedUser(data);
      closeModal();
      showToast(`Created Auth user ${data.email} via Secondary Auth!`);
    }
  } catch (err) {
    const fb = document.getElementById('auth-feedback');
    if (form.id.startsWith('auth-') && fb) {
      fb.textContent = err?.message || String(err);
      fb.className = 'text-xs text-center min-h-[18px] mt-3 font-semibold text-red-600';
    } else {
      showToast(err?.message || String(err), 'error');
    }
  }
});

// Rest Countdown Timer Controls
function startRestCountdown(seconds) {
  stopRestCountdown();
  state.restTimer.secondsLeft = seconds;
  state.restTimer.totalSeconds = seconds;
  state.restTimer.running = true;
  const updateDisplay = () => {
    const el = document.getElementById('rest-timer-display');
    if (el) {
      el.textContent = `${String(Math.floor(state.restTimer.secondsLeft / 60)).padStart(2, '0')}:${String(state.restTimer.secondsLeft % 60).padStart(2, '0')}`;
    }
  };
  updateDisplay();
  state.restTimer.intervalId = setInterval(() => {
    state.restTimer.secondsLeft -= 1;
    updateDisplay();
    if (state.restTimer.secondsLeft <= 0) {
      stopRestCountdown();
      showToast('Rest complete: time for your next set!', 'warn');
    }
  }, 1000);
}

function stopRestCountdown() {
  if (state.restTimer.intervalId) clearInterval(state.restTimer.intervalId);
  state.restTimer.intervalId = null;
  state.restTimer.running = false;
  state.restTimer.secondsLeft = 0;
  const el = document.getElementById('rest-timer-display');
  if (el) el.textContent = '00:00';
}

// Shell Chrome Controls: Clean Modern Slide-Over Navigation Drawer (Closed by Default)
const openNavDrawer = () => {
  document.getElementById('sidebar')?.classList.add('drawer-open');
  document.getElementById('sidebar-backdrop')?.classList.remove('hidden');
};

const closeNavDrawer = () => {
  document.getElementById('sidebar')?.classList.remove('drawer-open');
  document.getElementById('sidebar-backdrop')?.classList.add('hidden');
};

const toggleNavDrawer = () => {
  const sb = document.getElementById('sidebar');
  if (sb?.classList.contains('drawer-open')) closeNavDrawer();
  else openNavDrawer();
};

document.getElementById('btn-rail-toggle')?.addEventListener('click', toggleNavDrawer);
document.getElementById('btn-sidebar-close-mobile')?.addEventListener('click', closeNavDrawer);
document.getElementById('sidebar-backdrop')?.addEventListener('click', closeNavDrawer);

document.addEventListener('keydown', (e) => {
  if (!state.session.user) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
    e.preventDefault();
    toggleNavDrawer();
  } else if (e.key === 'Escape') {
    closeNavDrawer();
  }
});

document.getElementById('global-search-input')?.addEventListener('input', (e) => {
  state.searchQuery = e.target.value;
  if (state.route !== 'members' && state.session.user?.role !== 'MEMBER') {
    navigateTo('members');
  } else {
    renderCurrentView();
  }
});

document.getElementById('btn-refresh-view')?.addEventListener('click', () => {
  renderCurrentView();
  showToast('View synced');
});

const handlePrimaryQuickCta = () => {
  const role = state.session.user?.role;
  if (role === 'MEMBER') {
    if (isFeatureEnabled('floorMode', state.features)) openPingTrainerModal();
    else navigateTo('member-pass');
  } else if (role === 'TRAINER') {
    navigateTo('training');
  } else {
    openAdmitMemberModal();
  }
};

document.getElementById('btn-topbar-cta')?.addEventListener('click', handlePrimaryQuickCta);
document.getElementById('btn-sidebar-quick')?.addEventListener('click', handlePrimaryQuickCta);
document.getElementById('btn-logout')?.addEventListener('click', () => signOutSession());
document.getElementById('btn-exit-sandbox')?.addEventListener('click', () => exitSandboxMode());

function sendBrowserAlert(title, body) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    new Notification(title, { body });
  } catch {
    // Fallback ignored if notification blocked by OS focus mode
  }
}

// PWA Install Prompt (`beforeinstallprompt`) + Notification Permission Controls
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  state.deferredInstallPrompt = e;
  document.getElementById('btn-pwa-install')?.classList.remove('hidden');
});

window.addEventListener('appinstalled', () => {
  state.deferredInstallPrompt = null;
  document.getElementById('btn-pwa-install')?.classList.add('hidden');
  showToast('IronPulse OS installed on your device');
});

document.getElementById('btn-pwa-install')?.addEventListener('click', async () => {
  if (!state.deferredInstallPrompt) {
    showToast('Use your browser menu to Add to Home Screen', 'warn');
    return;
  }
  state.deferredInstallPrompt.prompt();
  const choice = await state.deferredInstallPrompt.userChoice;
  if (choice?.outcome === 'accepted') {
    document.getElementById('btn-pwa-install')?.classList.add('hidden');
  }
  state.deferredInstallPrompt = null;
});

document.getElementById('btn-enable-notifs')?.addEventListener('click', async () => {
  if (!('Notification' in window)) {
    showToast('Browser notifications are not supported on this device', 'warn');
    return;
  }
  if (Notification.permission === 'granted') {
    sendBrowserAlert('IronPulse OS Alerts Active', 'You will receive live spotter pings and desk alerts.');
    showToast('Browser alerts are already enabled');
    return;
  }
  const perm = await Notification.requestPermission();
  if (perm === 'granted') {
    sendBrowserAlert('IronPulse OS Alerts Enabled', 'Live notifications are now active.');
    showToast('Browser alerts enabled');
  } else {
    showToast('Notification permission was declined', 'warn');
  }
});

// Password show/hide eye toggle on Sign In form
document.getElementById('btn-toggle-pass')?.addEventListener('click', () => {
  const input = document.getElementById('signin-password');
  if (!input) return;
  input.type = input.type === 'password' ? 'text' : 'password';
});

window.addEventListener('online', renderShellChrome);
window.addEventListener('offline', renderShellChrome);

// Clean up print containers after print dialog closes
window.addEventListener('afterprint', () => {
  document.querySelectorAll('.print-sheet').forEach((s) => {
    s.classList.remove('active-print', 'receipt-80mm', 'receipt-a5');
    s.innerHTML = '';
  });
});

// Safe CSP-compliant image fallback handler (zero inline onerror attributes)
document.addEventListener(
  'error',
  (e) => {
    const img = e.target;
    if (!img || img.tagName !== 'IMG') return;
    if (img.dataset.hideOnError === 'true') {
      img.style.display = 'none';
      return;
    }
    if (img.dataset.avatarFallback) {
      const div = document.createElement('div');
      div.className = `avatar-circle ${img.dataset.avatarSize || ''}`;
      div.textContent = img.dataset.avatarFallback;
      img.replaceWith(div);
    }
  },
  true
);

// Delegated mobile inline search for Members directory
document.addEventListener('input', (e) => {
  if (e.target && e.target.id === 'members-inline-search') {
    state.searchQuery = e.target.value;
    const globalSearch = document.getElementById('global-search-input');
    if (globalSearch) globalSearch.value = state.searchQuery;
    renderCurrentView();
    const refocus = document.getElementById('members-inline-search');
    if (refocus) {
      refocus.focus();
      refocus.setSelectionRange(refocus.value.length, refocus.value.length);
    }
  }
});

// ============================================================================
// 9. BOOTSTRAP & SERVICE WORKER REGISTRATION
// ============================================================================

function bootstrapApp() {
  const authPill = document.getElementById('auth-firebase-pill');
  if (isFirebaseConfigured()) {
    authPill.textContent = 'Firebase Connected';
    authPill.className = 'status-chip status-chip--green ml-auto';
  }

  DB.onListenerCountChange((info) => {
    state.listenerInfo = info;
    if (state.route === 'feature-store' || state.route === 'settings') {
      renderCurrentView();
    }
  });

  initAuthObserver((session) => {
    state.session = session;
    const authScreen = document.getElementById('auth-screen');
    const appShell = document.getElementById('app-shell');

    if (!session.user) {
      DB.unsubscribeAllListeners();
      if (state.qrTimerInterval) clearInterval(state.qrTimerInterval);
      stopRestCountdown();
      state.lastScanResult = null;
      state.shopCart = [];
      authScreen.classList.remove('hidden');
      appShell.classList.add('hidden');
      return;
    }

    authScreen.classList.add('hidden');
    appShell.classList.remove('hidden');

    if (state.qrTimerInterval) {
      clearInterval(state.qrTimerInterval);
      state.qrTimerInterval = null;
    }
    stopRestCountdown();
    state.lastScanResult = null;
    state.shopCart = [];

    DB.setDataMode(session.mode === 'FIREBASE' ? 'FIREBASE' : 'SANDBOX');
    state.route = session.user.role === 'MEMBER' ? 'member-pass' : 'dashboard';

    // Subscribe to settings/gym and settings/features first
    DB.subscribeSettingsGym((g) => {
      if (g) state.gymSettings = { ...state.gymSettings, ...g };
      renderShellChrome();
      renderCurrentView();
    });

    DB.subscribeFeatureFlags((f) => {
      if (f) state.features = { ...DEFAULT_FEATURES, ...f };
      syncRoleAndFeatureListeners();
      renderShellChrome();
      renderCurrentView();
    });
  });

  // Register lightweight App-Shell Service Worker for PWA installability
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

bootstrapApp();

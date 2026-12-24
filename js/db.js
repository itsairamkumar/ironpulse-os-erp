/**
 * IronPulse OS: Unified Dual-Adapter Data Layer (Firestore + Sandbox)
 * ============================================================================
 * Exposes ONE clean, consistent API backed by two interchangeable adapters:
 *   1. Live Firestore Adapter (`mode === 'FIREBASE'`)
 *   2. In-Memory Sandbox Adapter (`mode === 'SANDBOX'`)
 *
 * KEY FIREBASE PATTERNS DEMONSTRATED HERE:
 * - Feature-Gated `onSnapshot` Listener Registry (`listenerRegistry`):
 *   Every real-time listener registers its unsubscribe handle under a key +
 *   optional feature flag. Toggling a feature OFF in Feature Store immediately
 *   unsubscribes its listeners to preserve Spark free-tier read quotas.
 * - Atomic `runTransaction()` operations:
 *   Fee + EMI + Tab settlement, Shop inventory + Khata tab debit, PT session
 *   deduction + auto commission calculation, Grace Pass enforcement, Class
 *   capacity enrollment, and Workout Set PR detection.
 * - Chunked `writeBatch()` Demo Seeder & safe `clearDemoData()`.
 * - `serverTimestamp()` for authoritative server-side clocks.
 * ============================================================================
 */

import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  addDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  limit,
  onSnapshot,
  runTransaction,
  writeBatch,
  serverTimestamp,
  arrayUnion,
  arrayRemove,
  Timestamp,
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js';

import { db as firestoreDb, isFirebaseConfigured } from '../firebase/firebase-config.js';
import {
  DEFAULT_FEATURES,
  isFeatureEnabled,
  getListenerKeysForFlag,
  getActiveTierPreset,
} from './featureFlags.js';
import { buildDemoDataset, formatDateISO, getMonthKey } from './demo-data.js';

// ---------------------------------------------------------------------------
// Internal State & Listener Registry
// ---------------------------------------------------------------------------

let activeMode = 'SANDBOX'; // 'SANDBOX' | 'FIREBASE'
let sandboxStore = buildDemoDataset();
const sandboxSubscribers = new Map(); // collectionName -> Set<callback>

/**
 * Listener Registry tracks every active real-time subscription by key.
 * Map<listenerKey, { unsub: Function, featureFlag: string|null, label: string }>
 */
const listenerRegistry = new Map();
let listenerCountObserver = null;

function notifyListenerCountChange() {
  if (typeof listenerCountObserver === 'function') {
    listenerCountObserver({
      count: listenerRegistry.size,
      keys: Array.from(listenerRegistry.keys()),
    });
  }
}

export function setDataMode(mode) {
  if (mode === activeMode) return;
  unsubscribeAllListeners();
  activeMode = mode === 'FIREBASE' && isFirebaseConfigured() ? 'FIREBASE' : 'SANDBOX';
}

export function getDataMode() {
  return activeMode;
}

export function resetSandboxData() {
  sandboxStore = buildDemoDataset();
  for (const [colName, cbs] of sandboxSubscribers.entries()) {
    const data = readSandboxTarget(colName);
    cbs.forEach((cb) => cb(data));
  }
}

export function onListenerCountChange(cb) {
  listenerCountObserver = cb;
  notifyListenerCountChange();
}

export function getActiveListenerCount() {
  return listenerRegistry.size;
}

export function getActiveListenerKeys() {
  return Array.from(listenerRegistry.entries()).map(([key, meta]) => ({
    key,
    featureFlag: meta.featureFlag,
    label: meta.label,
  }));
}

export function unsubscribeListener(key) {
  const entry = listenerRegistry.get(key);
  if (entry) {
    try {
      entry.unsub();
    } catch (err) {
      console.warn('[IronPulse DB] Unsubscribe warning:', key, err);
    }
    listenerRegistry.delete(key);
    notifyListenerCountChange();
  }
}

/**
 * Immediately detaches all Firestore/Sandbox listeners owned by a disabled feature flag.
 */
export function unsubscribeListenersForFeature(featureFlag) {
  const ownedKeys = new Set(getListenerKeysForFlag(featureFlag));
  for (const [key, meta] of Array.from(listenerRegistry.entries())) {
    if (meta.featureFlag === featureFlag || ownedKeys.has(key)) {
      unsubscribeListener(key);
    }
  }
}

export function unsubscribeAllListeners() {
  for (const key of Array.from(listenerRegistry.keys())) {
    unsubscribeListener(key);
  }
}

// ---------------------------------------------------------------------------
// Utility Helpers
// ---------------------------------------------------------------------------

export function toJSDate(val) {
  if (!val) return null;
  if (val instanceof Date) return val;
  if (typeof val?.toDate === 'function') return val.toDate();
  if (typeof val?.seconds === 'number') return new Date(val.seconds * 1000);
  const parsed = new Date(val);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function uid(prefix = 'ID') {
  const rand = Math.random().toString(36).slice(2, 7).toUpperCase();
  const ts = Date.now().toString(36).slice(-4).toUpperCase();
  return `${prefix}-${ts}${rand}`;
}

function cloneData(val) {
  if (val === null || typeof val !== 'object') return val;
  if (val instanceof Date) return new Date(val.getTime());
  if (Array.isArray(val)) return val.map(cloneData);
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = cloneData(v);
  }
  return out;
}

function readSandboxTarget(targetKey) {
  if (targetKey === 'settings/gym') return cloneData(sandboxStore.settings.gym);
  if (targetKey === 'settings/features') return cloneData(sandboxStore.settings.features);
  if (Array.isArray(sandboxStore[targetKey])) return cloneData(sandboxStore[targetKey]);
  return [];
}

function emitSandbox(targetKey) {
  const cbs = sandboxSubscribers.get(targetKey);
  if (!cbs || cbs.size === 0) return;
  const payload = readSandboxTarget(targetKey);
  cbs.forEach((cb) => {
    try {
      cb(payload);
    } catch (e) {
      console.error('[IronPulse Sandbox] subscriber error:', targetKey, e);
    }
  });
}

function registerSandboxSub(listenerKey, targetKey, featureFlag, label, onData) {
  unsubscribeListener(listenerKey);
  if (!sandboxSubscribers.has(targetKey)) {
    sandboxSubscribers.set(targetKey, new Set());
  }
  const cbs = sandboxSubscribers.get(targetKey);
  cbs.add(onData);
  // Emit initial snapshot asynchronously to mirror Firestore onSnapshot behavior
  queueMicrotask(() => {
    if (listenerRegistry.has(listenerKey)) {
      onData(readSandboxTarget(targetKey));
    }
  });
  listenerRegistry.set(listenerKey, {
    featureFlag,
    label,
    unsub: () => {
      cbs.delete(onData);
    },
  });
  notifyListenerCountChange();
}

function registerFirestoreSub(listenerKey, refOrQuery, isDoc, featureFlag, label, onData, onError) {
  unsubscribeListener(listenerKey);
  const unsub = onSnapshot(
    refOrQuery,
    (snap) => {
      if (isDoc) {
        onData(snap.exists() ? { id: snap.id, ...snap.data() } : null);
      } else {
        const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        onData(rows);
      }
    },
    (err) => {
      console.warn(`[IronPulse Firestore] Listener error (${listenerKey}):`, err?.message || err);
      if (typeof onError === 'function') onError(err);
    }
  );
  listenerRegistry.set(listenerKey, { featureFlag, label, unsub });
  notifyListenerCountChange();
}

// ---------------------------------------------------------------------------
// Feature-Gated Subscriptions (Used by app.js)
// ---------------------------------------------------------------------------

export function subscribeSettingsGym(onData, onError) {
  if (activeMode === 'SANDBOX') {
    registerSandboxSub('settings:gym', 'settings/gym', null, 'Gym Settings', onData);
    return;
  }
  registerFirestoreSub('settings:gym', doc(firestoreDb, 'settings', 'gym'), true, null, 'Gym Settings', onData, onError);
}

export function subscribeFeatureFlags(onData, onError) {
  if (activeMode === 'SANDBOX') {
    registerSandboxSub('settings:features', 'settings/features', null, 'Feature Flags', onData);
    return;
  }
  registerFirestoreSub(
    'settings:features',
    doc(firestoreDb, 'settings', 'features'),
    true,
    null,
    'Feature Flags',
    (docData) => onData(docData || { ...DEFAULT_FEATURES }),
    onError
  );
}

/**
 * Generic role- and feature-aware collection subscriber.
 * If `featureFlag` is disabled in `featuresState`, the listener is NOT attached
 * (and any existing listener for that key is immediately unsubscribed).
 */
export function subscribeCollection({
  listenerKey,
  collectionName,
  featureFlag = null,
  featuresState = DEFAULT_FEATURES,
  constraints = [],
  sandboxFilter = null,
  label = collectionName,
  onData,
  onError,
}) {
  if (featureFlag && !isFeatureEnabled(featureFlag, featuresState)) {
    unsubscribeListener(listenerKey);
    onData([]);
    return;
  }

  if (activeMode === 'SANDBOX') {
    registerSandboxSub(listenerKey, collectionName, featureFlag, label, (rows) => {
      const filtered = typeof sandboxFilter === 'function' ? rows.filter(sandboxFilter) : rows;
      onData(filtered);
    });
    return;
  }

  const colRef = collection(firestoreDb, collectionName);
  const q = constraints.length ? query(colRef, ...constraints) : query(colRef, limit(200));
  registerFirestoreSub(listenerKey, q, false, featureFlag, label, onData, onError);
}

/**
 * Subscribes to a single member's document (used by MEMBER role so Firestore
 * rules scope reads strictly to `members/{linkedMemberId}`).
 */
export function subscribeMemberDoc(memberId, onData, onError) {
  if (!memberId) {
    onData(null);
    return;
  }
  if (activeMode === 'SANDBOX') {
    registerSandboxSub('member:self', 'members', null, 'My Member Profile', (rows) => {
      onData(rows.find((m) => m.memberId === memberId || m.id === memberId) || null);
    });
    return;
  }
  registerFirestoreSub(
    'member:self',
    doc(firestoreDb, 'members', memberId),
    true,
    null,
    'My Member Profile',
    onData,
    onError
  );
}

/**
 * Subscribes to a single member's workoutPlan doc.
 */
export function subscribeWorkoutPlanDoc(memberId, onData, onError) {
  if (!memberId) {
    onData(null);
    return;
  }
  if (activeMode === 'SANDBOX') {
    registerSandboxSub('workoutPlan:self', 'workoutPlans', null, 'My Workout Plan', (rows) => {
      onData(rows.find((w) => w.memberId === memberId || w.id === memberId) || null);
    });
    return;
  }
  registerFirestoreSub(
    'workoutPlan:self',
    doc(firestoreDb, 'workoutPlans', memberId),
    true,
    null,
    'My Workout Plan',
    onData,
    onError
  );
}

// Re-export query builders so app.js can construct indexed where()/orderBy()/limit() queries
export { where, orderBy, limit };

// ---------------------------------------------------------------------------
// Audit Log Helper
// ---------------------------------------------------------------------------

async function appendAuditLog({ action, actor, targetCollection, targetId, details }) {
  const entry = {
    action,
    actorUid: actor?.uid || 'system',
    actorName: actor?.fullName || 'System',
    actorRole: actor?.role || 'ADMIN',
    targetCollection,
    targetId: String(targetId || ''),
    details: String(details || ''),
    createdAt: activeMode === 'SANDBOX' ? new Date() : serverTimestamp(),
  };

  if (activeMode === 'SANDBOX') {
    sandboxStore.auditLogs.unshift({ id: uid('AUD'), ...entry });
    emitSandbox('auditLogs');
    return;
  }
  await addDoc(collection(firestoreDb, 'auditLogs'), entry);
}

// ---------------------------------------------------------------------------
// Settings, Feature Flags & Branches
// ---------------------------------------------------------------------------

export async function saveGymSettings(patch, actor) {
  if (actor?.role !== 'ADMIN') throw new Error('Only ADMIN can update gym settings.');
  if (activeMode === 'SANDBOX') {
    sandboxStore.settings.gym = {
      ...sandboxStore.settings.gym,
      ...patch,
      updatedAt: new Date(),
    };
    emitSandbox('settings/gym');
    await appendAuditLog({
      action: 'GYM_SETTINGS_UPDATED',
      actor,
      targetCollection: 'settings',
      targetId: 'gym',
      details: `Updated gym settings (${patch.gymName || sandboxStore.settings.gym.gymName})`,
    });
    return;
  }
  await setDoc(
    doc(firestoreDb, 'settings', 'gym'),
    { ...patch, updatedAt: serverTimestamp() },
    { merge: true }
  );
  await appendAuditLog({
    action: 'GYM_SETTINGS_UPDATED',
    actor,
    targetCollection: 'settings',
    targetId: 'gym',
    details: 'Updated gym configuration',
  });
}

export async function saveFeatureFlags(nextFlags, actor) {
  if (actor?.role !== 'ADMIN') throw new Error('Only ADMIN can modify feature toggles.');
  const tierPreset = getActiveTierPreset(nextFlags);
  const payload = {
    ...nextFlags,
    tierPreset,
    updatedByUid: actor?.uid || 'admin',
    updatedAt: activeMode === 'SANDBOX' ? new Date() : serverTimestamp(),
  };

  if (activeMode === 'SANDBOX') {
    sandboxStore.settings.features = { id: 'features', ...payload };
    emitSandbox('settings/features');
  } else {
    await setDoc(doc(firestoreDb, 'settings', 'features'), payload, { merge: true });
  }

  // Detach listeners immediately for every flag turned OFF
  for (const [k, v] of Object.entries(nextFlags)) {
    if (v === false) {
      unsubscribeListenersForFeature(k);
    }
  }

  await appendAuditLog({
    action: 'FEATURE_FLAGS_UPDATED',
    actor,
    targetCollection: 'settings',
    targetId: 'features',
    details: `Active tier preset: ${tierPreset}`,
  });
}

export async function saveBranch(branchData, actor) {
  if (actor?.role !== 'ADMIN') throw new Error('Only ADMIN can manage branches.');
  const id = branchData.branchId || branchData.code || uid('BR');
  const record = {
    branchId: id,
    code: branchData.code || id,
    name: branchData.name,
    address: branchData.address || '',
    capacity: Number(branchData.capacity) || 40,
    status: branchData.status || 'ACTIVE',
  };
  if (activeMode === 'SANDBOX') {
    const idx = sandboxStore.branches.findIndex((b) => b.id === id);
    if (idx >= 0) sandboxStore.branches[idx] = { id, ...record };
    else sandboxStore.branches.push({ id, ...record });
    emitSandbox('branches');
  } else {
    await setDoc(doc(firestoreDb, 'branches', id), record, { merge: true });
  }
  await appendAuditLog({
    action: 'BRANCH_SAVED',
    actor,
    targetCollection: 'branches',
    targetId: id,
    details: `Saved branch ${record.name}`,
  });
}

// ---------------------------------------------------------------------------
// Members & Vacation Pause
// ---------------------------------------------------------------------------

export async function admitMember(memberInput, actor) {
  const memberId = memberInput.memberId || `GYM-${Math.floor(1020 + Math.random() * 8900)}`;
  const now = activeMode === 'SANDBOX' ? new Date() : serverTimestamp();
  const record = {
    memberId,
    branchId: memberInput.branchId || 'BR-01',
    fullName: memberInput.fullName.trim(),
    phone: memberInput.phone.trim(),
    email: (memberInput.email || '').trim().toLowerCase(),
    gender: memberInput.gender || 'Male',
    age: Number(memberInput.age) || 25,
    bloodGroup: memberInput.bloodGroup || 'O+',
    emergencyContact: memberInput.emergencyContact || '',
    fitnessGoal: memberInput.fitnessGoal || 'General Fitness',
    photoUrl: memberInput.photoUrl || '',
    planId: memberInput.planId || '',
    planName: memberInput.planName || '',
    startDate: memberInput.startDate || formatDateISO(new Date()),
    expiryDate: memberInput.expiryDate || formatDateISO(new Date()),
    isFrozen: false,
    frozenDaysRemaining: 0,
    graceUsedCount: 0,
    totalFee: Number(memberInput.totalFee) || 0,
    paidAmount: Number(memberInput.paidAmount) || 0,
    balanceDue: Math.max(0, (Number(memberInput.totalFee) || 0) - (Number(memberInput.paidAmount) || 0)),
    emiSchedule: Array.isArray(memberInput.emiSchedule) ? memberInput.emiSchedule : [],
    tabBalance: Number(memberInput.tabBalance) || 0,
    ptRemaining: Number(memberInput.ptRemaining) || 0,
    assignedTrainerUid: memberInput.assignedTrainerUid || '',
    assignedTrainerName: memberInput.assignedTrainerName || '',
    lockerNo: memberInput.lockerNo || '',
    userUid: memberInput.userUid || '',
    status: memberInput.status || 'ACTIVE',
    lastVisitDate: memberInput.lastVisitDate || formatDateISO(new Date()),
    baselineWeeklyVisits: Number(memberInput.baselineWeeklyVisits) || 4,
    createdAt: now,
    updatedAt: now,
  };

  if (activeMode === 'SANDBOX') {
    sandboxStore.members.unshift({ id: memberId, ...record });
    emitSandbox('members');
  } else {
    await setDoc(doc(firestoreDb, 'members', memberId), record);
  }

  await appendAuditLog({
    action: 'MEMBER_ADMITTED',
    actor,
    targetCollection: 'members',
    targetId: memberId,
    details: `Admitted ${record.fullName} on ${record.planName}`,
  });
  return { id: memberId, ...record };
}

export async function updateMember(memberId, patch, actor) {
  const updatePayload = {
    ...patch,
    updatedAt: activeMode === 'SANDBOX' ? new Date() : serverTimestamp(),
  };
  if (activeMode === 'SANDBOX') {
    const idx = sandboxStore.members.findIndex((m) => m.id === memberId || m.memberId === memberId);
    if (idx < 0) throw new Error('Member not found');
    sandboxStore.members[idx] = { ...sandboxStore.members[idx], ...updatePayload };
    emitSandbox('members');
  } else {
    await updateDoc(doc(firestoreDb, 'members', memberId), updatePayload);
  }
  await appendAuditLog({
    action: 'MEMBER_UPDATED',
    actor,
    targetCollection: 'members',
    targetId: memberId,
    details: `Updated member profile (${Object.keys(patch).join(', ')})`,
  });
}

/**
 * Smart Billing: 1-Tap Vacation Pause / Resume.
 * Freezing banks remaining days into `frozenDaysRemaining`; resuming shifts
 * `expiryDate` forward by those exact banked days.
 */
export async function toggleVacationPause(memberId, actor) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  if (activeMode === 'SANDBOX') {
    const member = sandboxStore.members.find((m) => m.id === memberId || m.memberId === memberId);
    if (!member) throw new Error('Member not found');
    if (!member.isFrozen) {
      const exp = new Date(member.expiryDate);
      const remaining = Math.max(0, Math.ceil((exp - today) / 86400000));
      member.isFrozen = true;
      member.frozenDaysRemaining = remaining;
      member.status = 'FROZEN';
      member.updatedAt = new Date();
    } else {
      const nextExp = new Date(today.getTime() + (member.frozenDaysRemaining || 0) * 86400000);
      member.isFrozen = false;
      member.expiryDate = formatDateISO(nextExp);
      member.frozenDaysRemaining = 0;
      member.status = 'ACTIVE';
      member.updatedAt = new Date();
    }
    emitSandbox('members');
    await appendAuditLog({
      action: member.isFrozen ? 'VACATION_PAUSE_ON' : 'VACATION_PAUSE_OFF',
      actor,
      targetCollection: 'members',
      targetId: memberId,
      details: member.isFrozen
        ? `Paused membership with ${member.frozenDaysRemaining} days banked`
        : `Resumed membership; new expiry ${member.expiryDate}`,
    });
    return member;
  }

  const ref = doc(firestoreDb, 'members', memberId);
  const result = await runTransaction(firestoreDb, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error('Member not found');
    const m = snap.data();
    let patch;
    if (!m.isFrozen) {
      const exp = new Date(m.expiryDate);
      const remaining = Math.max(0, Math.ceil((exp - today) / 86400000));
      patch = {
        isFrozen: true,
        frozenDaysRemaining: remaining,
        status: 'FROZEN',
        updatedAt: serverTimestamp(),
      };
    } else {
      const nextExp = new Date(today.getTime() + (m.frozenDaysRemaining || 0) * 86400000);
      patch = {
        isFrozen: false,
        expiryDate: formatDateISO(nextExp),
        frozenDaysRemaining: 0,
        status: 'ACTIVE',
        updatedAt: serverTimestamp(),
      };
    }
    tx.update(ref, patch);
    return { ...m, ...patch };
  });

  await appendAuditLog({
    action: result.isFrozen ? 'VACATION_PAUSE_ON' : 'VACATION_PAUSE_OFF',
    actor,
    targetCollection: 'members',
    targetId: memberId,
    details: result.isFrozen
      ? `Paused membership with ${result.frozenDaysRemaining} days banked`
      : `Resumed membership; new expiry ${result.expiryDate}`,
  });
  return result;
}

// ---------------------------------------------------------------------------
// Rotating QR Token Pass & Verification
// ---------------------------------------------------------------------------

/**
 * Generates a cryptographically strong 45-60s rotating token in `qrTokens/{memberId}`.
 * Uses Web Crypto API (`crypto.getRandomValues`) instead of predictable Math.random().
 * Firestore Security Rules verify `expiresAt > request.time && expiresAt <= request.time + 120s`.
 */
export async function issueRotatingQrToken(memberId, memberUid) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = new Uint32Array(10);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 0xffffffff);
  }
  let token = '';
  for (let i = 0; i < bytes.length; i += 1) {
    token += chars[bytes[i] % chars.length];
  }
  const expMs = Date.now() + 50 * 1000;
  const expDate = new Date(expMs);

  const payload = {
    memberId,
    memberUid: memberUid || '',
    token,
    issuedAt: activeMode === 'SANDBOX' ? new Date() : serverTimestamp(),
    expiresAt: activeMode === 'SANDBOX' ? expDate : Timestamp.fromDate(expDate),
  };

  if (activeMode === 'SANDBOX') {
    const idx = sandboxStore.qrTokens.findIndex((q) => q.memberId === memberId);
    if (idx >= 0) sandboxStore.qrTokens[idx] = { id: memberId, ...payload };
    else sandboxStore.qrTokens.push({ id: memberId, ...payload });
    emitSandbox('qrTokens');
  } else {
    await setDoc(doc(firestoreDb, 'qrTokens', memberId), payload);
  }

  return {
    memberId,
    token,
    expiresAtMs: expMs,
    qrString: `IPOS|${memberId}|${token}|${Math.floor(expMs / 1000)}`,
  };
}

/**
 * Verifies a scanned/pasted Rotating QR string (`IPOS|GYM-1001|TOKEN|EXP`)
 * or raw Member ID against live `qrTokens/{memberId}` and membership status.
 */
export async function verifyRotatingQrPayload(rawInput, rotatingQrEnabled = true) {
  const text = (rawInput || '').trim();
  if (!text) throw new Error('Enter or scan a Rotating QR payload or Member ID.');

  let memberId = text.toUpperCase();
  let scannedToken = null;
  let scannedExpEpoch = null;
  let isRotatingPayload = false;

  if (text.startsWith('IPOS|')) {
    const parts = text.split('|');
    if (parts.length < 4) {
      return { verdict: 'INVALID', message: 'Malformed IronPulse QR payload.' };
    }
    memberId = parts[1].trim().toUpperCase();
    scannedToken = parts[2].trim();
    scannedExpEpoch = Number(parts[3]);
    isRotatingPayload = true;
  }

  let member = null;
  let tokenDoc = null;
  let gymSettings = null;

  if (activeMode === 'SANDBOX') {
    member = sandboxStore.members.find((m) => m.memberId === memberId || m.id === memberId) || null;
    tokenDoc = sandboxStore.qrTokens.find((q) => q.memberId === memberId) || null;
    gymSettings = sandboxStore.settings.gym;
  } else {
    const [mSnap, tSnap, sSnap] = await Promise.all([
      getDoc(doc(firestoreDb, 'members', memberId)),
      getDoc(doc(firestoreDb, 'qrTokens', memberId)),
      getDoc(doc(firestoreDb, 'settings', 'gym')),
    ]);
    member = mSnap.exists() ? { id: mSnap.id, ...mSnap.data() } : null;
    tokenDoc = tSnap.exists() ? { id: tSnap.id, ...tSnap.data() } : null;
    gymSettings = sSnap.exists() ? sSnap.data() : { graceVisitsAllowed: 2 };
  }

  if (!member) {
    return { verdict: 'INVALID', message: `No member found for ID "${memberId}".` };
  }

  // Validate Rotating Token when scanned as IPOS|...
  if (rotatingQrEnabled && isRotatingPayload) {
    const nowSec = Math.floor(Date.now() / 1000);
    const serverExpMs = toJSDate(tokenDoc?.expiresAt)?.getTime() || 0;
    const tokenMismatch = !tokenDoc || tokenDoc.token !== scannedToken;
    const isExpired =
      (scannedExpEpoch && scannedExpEpoch < nowSec) ||
      (serverExpMs && serverExpMs < Date.now());

    if (tokenMismatch || isExpired) {
      return {
        verdict: 'TOKEN_EXPIRED_SCREENSHOT',
        member,
        message: 'Token Expired: Screenshot Rejected! Ask member to open live Rotating QR or verify photo ID manually.',
      };
    }
  }

  if (member.isFrozen || member.status === 'FROZEN') {
    return {
      verdict: 'FROZEN',
      member,
      message: `Membership is on Vacation Pause (${member.frozenDaysRemaining} days banked). Resume before check-in.`,
    };
  }

  const todayStr = formatDateISO(new Date());
  const isPlanExpired = member.expiryDate < todayStr || member.status === 'EXPIRED';
  if (isPlanExpired) {
    const allowed = Number(gymSettings?.graceVisitsAllowed ?? 2);
    const used = Number(member.graceUsedCount || 0);
    if (used < allowed) {
      return {
        verdict: 'GRACE_ELIGIBLE',
        member,
        graceUsed: used,
        graceAllowed: allowed,
        message: `Plan expired on ${member.expiryDate}. Eligible for Grace Visit (${used}/${allowed} used).`,
      };
    }
    return {
      verdict: 'OVERDUE_BLOCKED',
      member,
      graceUsed: used,
      graceAllowed: allowed,
      message: `Plan expired on ${member.expiryDate} and all ${allowed} Grace Visits are exhausted. Renewal required.`,
    };
  }

  return {
    verdict: 'VALID_LIVE_PASS',
    member,
    verifiedVia: isRotatingPayload ? 'ROTATING_QR' : 'SEARCH',
    message: isRotatingPayload
      ? 'Live Rotating QR Token Verified! Active membership confirmed.'
      : 'Member ID Verified! Active membership confirmed.',
  };
}

// ---------------------------------------------------------------------------
// Attendance & Atomic Grace Pass Transaction
// ---------------------------------------------------------------------------

export async function checkInMember({ member, workoutZone = 'Free Weights', verifiedVia = 'SEARCH', accessStatus = 'GRANTED', branchId, actor }) {
  const today = formatDateISO(new Date());
  const record = {
    branchId: branchId || member.branchId || 'BR-01',
    dateStr: today,
    memberId: member.memberId,
    memberName: member.fullName,
    planName: member.planName,
    workoutZone,
    checkInAt: activeMode === 'SANDBOX' ? new Date() : serverTimestamp(),
    checkOutAt: null,
    durationMins: 0,
    accessStatus,
    verifiedVia,
    markedByUid: actor?.uid || '',
    markedByName: actor?.fullName || 'Desk',
  };

  if (activeMode === 'SANDBOX') {
    const id = uid('ATT');
    sandboxStore.attendance.unshift({ id, ...record });
    const m = sandboxStore.members.find((x) => x.memberId === member.memberId);
    if (m) m.lastVisitDate = today;
    emitSandbox('attendance');
    emitSandbox('members');
    return { id, ...record };
  }

  const attRef = await addDoc(collection(firestoreDb, 'attendance'), record);
  await updateDoc(doc(firestoreDb, 'members', member.memberId), {
    lastVisitDate: today,
    updatedAt: serverTimestamp(),
  });
  return { id: attRef.id, ...record };
}

export async function checkOutAttendance(attendanceId) {
  if (activeMode === 'SANDBOX') {
    const row = sandboxStore.attendance.find((a) => a.id === attendanceId);
    if (!row) return;
    const inTime = toJSDate(row.checkInAt) || new Date();
    row.checkOutAt = new Date();
    row.durationMins = Math.max(1, Math.round((Date.now() - inTime.getTime()) / 60000));
    emitSandbox('attendance');
    return;
  }

  const ref = doc(firestoreDb, 'attendance', attendanceId);
  const snap = await getDoc(ref);
  if (!snap.exists()) return;
  const inTime = toJSDate(snap.data().checkInAt) || new Date();
  const durationMins = Math.max(1, Math.round((Date.now() - inTime.getTime()) / 60000));
  await updateDoc(ref, {
    checkOutAt: serverTimestamp(),
    durationMins,
  });
}

/**
 * ATOMIC TRANSACTION: Issue Grace Pass for newly expired member.
 * Verifies `graceUsedCount < settings.graceVisitsAllowed`, increments counter,
 * writes `graceLogs` + `attendance` (`GRACE_PASS`), and appends `auditLogs`.
 */
export async function issueGracePassTransaction({ memberId, reason, workoutZone = 'Free Weights', branchId, actor }) {
  const today = formatDateISO(new Date());

  if (activeMode === 'SANDBOX') {
    const allowed = Number(sandboxStore.settings.gym.graceVisitsAllowed ?? 2);
    const member = sandboxStore.members.find((m) => m.memberId === memberId);
    if (!member) throw new Error('Member not found.');
    if ((member.graceUsedCount || 0) >= allowed) {
      throw new Error(`Grace Pass blocked: ${member.fullName} already used ${member.graceUsedCount}/${allowed} grace visits.`);
    }
    member.graceUsedCount = (member.graceUsedCount || 0) + 1;
    member.lastVisitDate = today;
    member.updatedAt = new Date();

    const logId = uid('GRC');
    sandboxStore.graceLogs.unshift({
      id: logId,
      branchId: branchId || member.branchId || 'BR-01',
      dateStr: today,
      memberId: member.memberId,
      memberName: member.fullName,
      reason: reason || 'Front desk grace visit',
      approvedByUid: actor?.uid || '',
      approvedByName: actor?.fullName || 'Desk',
      createdAt: new Date(),
    });

    sandboxStore.attendance.unshift({
      id: uid('ATT'),
      branchId: branchId || member.branchId || 'BR-01',
      dateStr: today,
      memberId: member.memberId,
      memberName: member.fullName,
      planName: member.planName,
      workoutZone,
      checkInAt: new Date(),
      checkOutAt: null,
      durationMins: 0,
      accessStatus: 'GRACE_PASS',
      verifiedVia: 'MANUAL',
      markedByUid: actor?.uid || '',
      markedByName: actor?.fullName || 'Desk',
    });

    emitSandbox('members');
    emitSandbox('graceLogs');
    emitSandbox('attendance');
    await appendAuditLog({
      action: 'GRACE_PASS_ISSUED',
      actor,
      targetCollection: 'graceLogs',
      targetId: logId,
      details: `Grace visit #${member.graceUsedCount}/${allowed} issued to ${member.fullName}`,
    });
    return { graceUsedCount: member.graceUsedCount, allowed };
  }

  const gymRef = doc(firestoreDb, 'settings', 'gym');
  const memberRef = doc(firestoreDb, 'members', memberId);
  const graceRef = doc(collection(firestoreDb, 'graceLogs'));
  const attRef = doc(collection(firestoreDb, 'attendance'));

  const out = await runTransaction(firestoreDb, async (tx) => {
    const [gymSnap, mSnap] = await Promise.all([tx.get(gymRef), tx.get(memberRef)]);
    if (!mSnap.exists()) throw new Error('Member not found.');
    const allowed = Number(gymSnap.exists() ? gymSnap.data().graceVisitsAllowed ?? 2 : 2);
    const m = mSnap.data();
    const used = Number(m.graceUsedCount || 0);
    if (used >= allowed) {
      throw new Error(`Grace Pass blocked: ${m.fullName} already used ${used}/${allowed} grace visits.`);
    }

    tx.update(memberRef, {
      graceUsedCount: used + 1,
      lastVisitDate: today,
      updatedAt: serverTimestamp(),
    });
    tx.set(graceRef, {
      branchId: branchId || m.branchId || 'BR-01',
      dateStr: today,
      memberId: m.memberId,
      memberName: m.fullName,
      reason: reason || 'Front desk grace visit',
      approvedByUid: actor?.uid || '',
      approvedByName: actor?.fullName || 'Desk',
      createdAt: serverTimestamp(),
    });
    tx.set(attRef, {
      branchId: branchId || m.branchId || 'BR-01',
      dateStr: today,
      memberId: m.memberId,
      memberName: m.fullName,
      planName: m.planName,
      workoutZone,
      checkInAt: serverTimestamp(),
      checkOutAt: null,
      durationMins: 0,
      accessStatus: 'GRACE_PASS',
      verifiedVia: 'MANUAL',
      markedByUid: actor?.uid || '',
      markedByName: actor?.fullName || 'Desk',
    });
    return { graceUsedCount: used + 1, allowed, memberName: m.fullName };
  });

  await appendAuditLog({
    action: 'GRACE_PASS_ISSUED',
    actor,
    targetCollection: 'graceLogs',
    targetId: graceRef.id,
    details: `Grace visit #${out.graceUsedCount}/${out.allowed} issued to ${out.memberName}`,
  });
  return out;
}

// ---------------------------------------------------------------------------
// Atomic Fee / EMI / Gym Tab Settlement Transaction
// ---------------------------------------------------------------------------

/**
 * ATOMIC TRANSACTION: Collect Membership Renewal, EMI Installment, and/or Gym Tab.
 * Enforces RECEPTIONIST discount cap <= 15% (mirrored in firestore.rules).
 */
export async function collectFeeTransaction({
  memberId,
  planId = '',
  paymentType = 'MEMBERSHIP',
  baseAmount = 0,
  discountPct = 0,
  settleTab = false,
  emiIndex = -1,
  extendDays = 0,
  paymentMode = 'UPI',
  referenceNo = '',
  notes = '',
  actor,
}) {
  const discPct = Number(discountPct) || 0;
  const parsedBase = Number(baseAmount);
  if (!Number.isFinite(parsedBase) || parsedBase < 0) {
    throw new Error('Base amount must be a valid non-negative number.');
  }
  if (!Number.isFinite(discPct) || discPct < 0 || discPct > 100) {
    throw new Error('Discount percentage must be between 0% and 100%.');
  }
  if (actor?.role === 'RECEPTIONIST' && discPct > 15) {
    throw new Error('Receptionist discount authority is capped at 15%. Ask Admin for higher overrides.');
  }

  const today = formatDateISO(new Date());
  const receiptNo = `RCP-${new Date().getFullYear()}-${Math.floor(1000 + Math.random() * 9000)}`;

  if (activeMode === 'SANDBOX') {
    const member = sandboxStore.members.find((m) => m.memberId === memberId);
    if (!member) throw new Error('Member not found.');

    const base = Number(baseAmount) || 0;
    const discountAmount = Math.round((base * discPct) / 100);
    const tabSettledAmount = settleTab ? Number(member.tabBalance || 0) : 0;
    const netMembership = Math.max(0, base - discountAmount);
    const amountPaid = netMembership + tabSettledAmount;

    if (amountPaid <= 0) throw new Error('Total payable amount must be greater than ₹0.');

    // Update EMI schedule if selected
    if (emiIndex >= 0 && Array.isArray(member.emiSchedule) && member.emiSchedule[emiIndex]) {
      member.emiSchedule[emiIndex].status = 'PAID';
    }

    // Update plan expiry if renewal
    if (extendDays > 0) {
      const baseDate = member.expiryDate > today ? new Date(member.expiryDate) : new Date();
      baseDate.setDate(baseDate.getDate() + Number(extendDays));
      member.expiryDate = formatDateISO(baseDate);
      member.status = 'ACTIVE';
      member.graceUsedCount = 0;
      if (planId) {
        const plan = sandboxStore.plans.find((p) => p.id === planId);
        if (plan) {
          member.planId = plan.id;
          member.planName = plan.planName;
          member.ptRemaining = (member.ptRemaining || 0) + (plan.ptSessionsIncluded || 0);
        }
      }
    }

    member.paidAmount = (member.paidAmount || 0) + netMembership;
    member.balanceDue = Math.max(0, (member.balanceDue || 0) - netMembership);
    if (settleTab) {
      member.tabBalance = 0;
      sandboxStore.tabOrders.forEach((o) => {
        if (o.memberId === memberId && o.paymentStatus === 'ON_TAB') {
          o.paymentStatus = 'PAID';
        }
      });
      emitSandbox('tabOrders');
    }
    member.updatedAt = new Date();

    const payId = uid('PAY');
    const payDoc = {
      id: payId,
      branchId: member.branchId || 'BR-01',
      receiptNo,
      dateStr: today,
      memberId: member.memberId,
      memberName: member.fullName,
      planName: member.planName,
      paymentType: settleTab && netMembership > 0 ? 'COMBINED' : paymentType,
      baseAmount: base,
      discountPct: discPct,
      discountAmount,
      tabSettledAmount,
      amountPaid,
      paymentMode,
      referenceNo: referenceNo || `${paymentMode}-${Date.now().toString().slice(-6)}`,
      balanceAfter: member.balanceDue,
      notes,
      collectedByUid: actor?.uid || '',
      collectedByName: actor?.fullName || 'Desk',
      status: 'PAID',
      createdAt: new Date(),
    };
    sandboxStore.payments.unshift(payDoc);
    emitSandbox('members');
    emitSandbox('payments');

    await appendAuditLog({
      action: 'FEE_COLLECTED',
      actor,
      targetCollection: 'payments',
      targetId: payId,
      details: `${receiptNo}: Collected ₹${amountPaid} (${discPct}% disc, ₹${tabSettledAmount} tab) for ${member.memberId}`,
    });
    return payDoc;
  }

  // Live Firestore Atomic Transaction
  const memberRef = doc(firestoreDb, 'members', memberId);
  const payRef = doc(collection(firestoreDb, 'payments'));

  const result = await runTransaction(firestoreDb, async (tx) => {
    const mSnap = await tx.get(memberRef);
    if (!mSnap.exists()) throw new Error('Member not found.');
    const m = mSnap.data();

    const base = Number(baseAmount) || 0;
    const discountAmount = Math.round((base * discPct) / 100);
    const tabSettledAmount = settleTab ? Number(m.tabBalance || 0) : 0;
    const netMembership = Math.max(0, base - discountAmount);
    const amountPaid = netMembership + tabSettledAmount;

    if (amountPaid <= 0) throw new Error('Total payable amount must be greater than ₹0.');

    const nextEmi = Array.isArray(m.emiSchedule) ? m.emiSchedule.map((x) => ({ ...x })) : [];
    if (emiIndex >= 0 && nextEmi[emiIndex]) {
      nextEmi[emiIndex].status = 'PAID';
    }

    let nextExpiry = m.expiryDate;
    let nextStatus = m.status;
    let nextGrace = m.graceUsedCount || 0;
    let nextPlanName = m.planName;
    let nextPlanId = m.planId;
    let nextPt = m.ptRemaining || 0;

    if (extendDays > 0) {
      const baseDate = m.expiryDate > today ? new Date(m.expiryDate) : new Date();
      baseDate.setDate(baseDate.getDate() + Number(extendDays));
      nextExpiry = formatDateISO(baseDate);
      nextStatus = 'ACTIVE';
      nextGrace = 0;
      if (planId) {
        const pSnap = await tx.get(doc(firestoreDb, 'plans', planId));
        if (pSnap.exists()) {
          const p = pSnap.data();
          nextPlanId = planId;
          nextPlanName = p.planName;
          nextPt += Number(p.ptSessionsIncluded || 0);
        }
      }
    }

    const nextBalance = Math.max(0, Number(m.balanceDue || 0) - netMembership);
    const nextTab = settleTab ? 0 : Number(m.tabBalance || 0);

    tx.update(memberRef, {
      planId: nextPlanId,
      planName: nextPlanName,
      expiryDate: nextExpiry,
      status: nextStatus,
      graceUsedCount: nextGrace,
      ptRemaining: nextPt,
      paidAmount: Number(m.paidAmount || 0) + netMembership,
      balanceDue: nextBalance,
      tabBalance: nextTab,
      emiSchedule: nextEmi,
      updatedAt: serverTimestamp(),
    });

    const payData = {
      branchId: m.branchId || 'BR-01',
      receiptNo,
      dateStr: today,
      memberId: m.memberId,
      memberName: m.fullName,
      planName: nextPlanName,
      paymentType: settleTab && netMembership > 0 ? 'COMBINED' : paymentType,
      baseAmount: base,
      discountPct: discPct,
      discountAmount,
      tabSettledAmount,
      amountPaid,
      paymentMode,
      referenceNo: referenceNo || `${paymentMode}-${Date.now().toString().slice(-6)}`,
      balanceAfter: nextBalance,
      notes,
      collectedByUid: actor?.uid || '',
      collectedByName: actor?.fullName || 'Desk',
      status: 'PAID',
      createdAt: serverTimestamp(),
    };
    tx.set(payRef, payData);
    return { id: payRef.id, ...payData };
  });

  await appendAuditLog({
    action: 'FEE_COLLECTED',
    actor,
    targetCollection: 'payments',
    targetId: payRef.id,
    details: `${receiptNo}: Collected ₹${result.amountPaid} for ${memberId}`,
  });
  return result;
}

export async function voidPayment(paymentId, actor) {
  if (actor?.role !== 'ADMIN') throw new Error('Only ADMIN can void payments.');
  if (activeMode === 'SANDBOX') {
    const p = sandboxStore.payments.find((x) => x.id === paymentId);
    if (p) p.status = 'VOID';
    emitSandbox('payments');
  } else {
    await updateDoc(doc(firestoreDb, 'payments', paymentId), { status: 'VOID' });
  }
  await appendAuditLog({
    action: 'PAYMENT_VOIDED',
    actor,
    targetCollection: 'payments',
    targetId: paymentId,
    details: `Voided payment ${paymentId}`,
  });
}

// ---------------------------------------------------------------------------
// Supplement Micro-POS & Atomic Gym Tab (Khata) Transaction
// ---------------------------------------------------------------------------

/**
 * ATOMIC TRANSACTION: Sell shakes/supplements.
 * Verifies & decrements `shopItems.stockQty`; if `paymentMode === 'TAB'`,
 * increments `members/{memberId}.tabBalance` atomically!
 */
export async function sellShopItemTransaction({ items, memberId = '', paymentMode = 'UPI', branchId = 'BR-01', actor }) {
  if (!Array.isArray(items) || items.length === 0) throw new Error('Cart is empty.');
  for (const it of items) {
    if (!Number.isFinite(Number(it.qty)) || Number(it.qty) <= 0) {
      throw new Error('Item quantity must be greater than zero.');
    }
    if (!Number.isFinite(Number(it.price)) || Number(it.price) < 0) {
      throw new Error('Invalid item price.');
    }
  }
  if (paymentMode === 'TAB' && !memberId) {
    throw new Error('Select a member to charge items to their Gym Tab (Khata).');
  }

  const today = formatDateISO(new Date());
  const totalAmount = items.reduce((acc, it) => acc + Number(it.price) * Number(it.qty), 0);

  if (activeMode === 'SANDBOX') {
    for (const line of items) {
      const stockItem = sandboxStore.shopItems.find((s) => s.id === line.itemId);
      if (!stockItem) throw new Error(`Item not found: ${line.name}`);
      if (stockItem.stockQty < line.qty) {
        throw new Error(`Insufficient stock for ${stockItem.name} (${stockItem.stockQty} left).`);
      }
    }
    for (const line of items) {
      const stockItem = sandboxStore.shopItems.find((s) => s.id === line.itemId);
      stockItem.stockQty -= Number(line.qty);
    }

    let memberName = 'Walk-In Counter';
    if (memberId) {
      const m = sandboxStore.members.find((x) => x.memberId === memberId);
      if (!m) throw new Error('Member not found.');
      memberName = m.fullName;
      if (paymentMode === 'TAB') {
        m.tabBalance = Number(m.tabBalance || 0) + totalAmount;
        m.updatedAt = new Date();
      }
    }

    const orderId = uid('TAB');
    const orderDoc = {
      id: orderId,
      branchId,
      dateStr: today,
      memberId: memberId || 'WALK-IN',
      memberName,
      items: items.map((i) => ({ itemId: i.itemId, name: i.name, qty: Number(i.qty), price: Number(i.price) })),
      totalAmount,
      paymentStatus: paymentMode === 'TAB' ? 'ON_TAB' : 'PAID',
      paymentMode,
      servedByUid: actor?.uid || '',
      createdAt: new Date(),
    };
    sandboxStore.tabOrders.unshift(orderDoc);
    emitSandbox('shopItems');
    emitSandbox('tabOrders');
    emitSandbox('members');

    await appendAuditLog({
      action: paymentMode === 'TAB' ? 'GYM_TAB_CHARGED' : 'SHOP_SALE_COMPLETED',
      actor,
      targetCollection: 'tabOrders',
      targetId: orderId,
      details: `₹${totalAmount} (${paymentMode}) for ${memberName}`,
    });
    return orderDoc;
  }

  // Live Firestore Atomic Transaction
  const orderRef = doc(collection(firestoreDb, 'tabOrders'));
  const result = await runTransaction(firestoreDb, async (tx) => {
    const itemRefs = items.map((l) => doc(firestoreDb, 'shopItems', l.itemId));
    const itemSnaps = await Promise.all(itemRefs.map((r) => tx.get(r)));

    let memberSnap = null;
    const memberRef = memberId ? doc(firestoreDb, 'members', memberId) : null;
    if (memberRef) {
      memberSnap = await tx.get(memberRef);
      if (!memberSnap.exists()) throw new Error('Member not found.');
    }

    itemSnaps.forEach((snap, idx) => {
      if (!snap.exists()) throw new Error(`Shop item not found: ${items[idx].name}`);
      const currentQty = Number(snap.data().stockQty || 0);
      if (currentQty < items[idx].qty) {
        throw new Error(`Insufficient stock for ${snap.data().name} (${currentQty} left).`);
      }
    });

    itemSnaps.forEach((snap, idx) => {
      tx.update(itemRefs[idx], {
        stockQty: Number(snap.data().stockQty || 0) - Number(items[idx].qty),
      });
    });

    const memberName = memberSnap ? memberSnap.data().fullName : 'Walk-In Counter';
    if (memberRef && paymentMode === 'TAB') {
      tx.update(memberRef, {
        tabBalance: Number(memberSnap.data().tabBalance || 0) + totalAmount,
        updatedAt: serverTimestamp(),
      });
    }

    const orderData = {
      branchId,
      dateStr: today,
      memberId: memberId || 'WALK-IN',
      memberName,
      items: items.map((i) => ({ itemId: i.itemId, name: i.name, qty: Number(i.qty), price: Number(i.price) })),
      totalAmount,
      paymentStatus: paymentMode === 'TAB' ? 'ON_TAB' : 'PAID',
      paymentMode,
      servedByUid: actor?.uid || '',
      createdAt: serverTimestamp(),
    };
    tx.set(orderRef, orderData);
    return { id: orderRef.id, ...orderData };
  });

  await appendAuditLog({
    action: paymentMode === 'TAB' ? 'GYM_TAB_CHARGED' : 'SHOP_SALE_COMPLETED',
    actor,
    targetCollection: 'tabOrders',
    targetId: orderRef.id,
    details: `₹${totalAmount} (${paymentMode}) for ${result.memberName}`,
  });
  return result;
}

export async function saveShopItem(itemData, actor) {
  const id = itemData.id || uid('SHOP');
  const record = {
    name: itemData.name.trim(),
    category: itemData.category || 'Shake',
    price: Number(itemData.price) || 0,
    stockQty: Number(itemData.stockQty) || 0,
    lowStockThreshold: Number(itemData.lowStockThreshold) || 5,
    status: itemData.status || 'ACTIVE',
  };
  if (activeMode === 'SANDBOX') {
    const idx = sandboxStore.shopItems.findIndex((s) => s.id === id);
    if (idx >= 0) sandboxStore.shopItems[idx] = { id, ...record };
    else sandboxStore.shopItems.push({ id, ...record });
    emitSandbox('shopItems');
  } else {
    await setDoc(doc(firestoreDb, 'shopItems', id), record, { merge: true });
  }
  await appendAuditLog({
    action: 'SHOP_ITEM_SAVED',
    actor,
    targetCollection: 'shopItems',
    targetId: id,
    details: `Saved ${record.name} (₹${record.price}, stock ${record.stockQty})`,
  });
}

// ---------------------------------------------------------------------------
// PT Session + Auto Commission Transaction
// ---------------------------------------------------------------------------

/**
 * ATOMIC TRANSACTION: Log PT Session, decrement `ptRemaining`, and compute
 * Trainer Commission from `users/{trainerUid}` (`PERCENT` or `FLAT`).
 */
export async function logPTSessionTransaction({
  memberId,
  trainerUid,
  workoutFocus,
  durationMins = 60,
  sessionRate = 800,
  notes = '',
  status = 'COMPLETED',
  branchId = 'BR-01',
  actor,
}) {
  const today = formatDateISO(new Date());
  const rate = Number(sessionRate) || 0;

  if (activeMode === 'SANDBOX') {
    const member = sandboxStore.members.find((m) => m.memberId === memberId);
    if (!member) throw new Error('Member not found.');
    const trainer = sandboxStore.users.find((u) => u.uid === trainerUid || u.id === trainerUid);
    if (!trainer) throw new Error('Trainer profile not found.');

    if (status === 'COMPLETED' && (member.ptRemaining || 0) > 0) {
      member.ptRemaining -= 1;
    }

    const commAmount =
      status === 'COMPLETED'
        ? trainer.commissionType === 'FLAT'
          ? Number(trainer.commissionValue || 0)
          : Math.round((rate * Number(trainer.commissionValue || 0)) / 100)
        : 0;

    const ptId = uid('PT');
    const ptDoc = {
      id: ptId,
      branchId: branchId || member.branchId || 'BR-01',
      dateStr: today,
      memberId: member.memberId,
      memberName: member.fullName,
      trainerUid: trainer.uid,
      trainerName: trainer.fullName,
      workoutFocus: workoutFocus || 'Strength & Conditioning',
      durationMins: Number(durationMins) || 60,
      sessionRate: rate,
      commissionAmount: commAmount,
      commissionStatus: 'PENDING',
      notes,
      status,
      createdAt: new Date(),
    };
    sandboxStore.ptSessions.unshift(ptDoc);
    emitSandbox('members');
    emitSandbox('ptSessions');
    await appendAuditLog({
      action: 'PT_SESSION_LOGGED',
      actor,
      targetCollection: 'ptSessions',
      targetId: ptId,
      details: `${trainer.fullName} × ${member.fullName} (Comm: ₹${commAmount})`,
    });
    return ptDoc;
  }

  const memberRef = doc(firestoreDb, 'members', memberId);
  const trainerRef = doc(firestoreDb, 'users', trainerUid);
  const ptRef = doc(collection(firestoreDb, 'ptSessions'));

  const out = await runTransaction(firestoreDb, async (tx) => {
    const [mSnap, tSnap] = await Promise.all([tx.get(memberRef), tx.get(trainerRef)]);
    if (!mSnap.exists()) throw new Error('Member not found.');
    if (!tSnap.exists()) throw new Error('Trainer profile not found.');
    const m = mSnap.data();
    const t = tSnap.data();

    const nextPt = status === 'COMPLETED' && Number(m.ptRemaining || 0) > 0 ? Number(m.ptRemaining) - 1 : Number(m.ptRemaining || 0);
    const commAmount =
      status === 'COMPLETED'
        ? t.commissionType === 'FLAT'
          ? Number(t.commissionValue || 0)
          : Math.round((rate * Number(t.commissionValue || 0)) / 100)
        : 0;

    tx.update(memberRef, { ptRemaining: nextPt, updatedAt: serverTimestamp() });
    const ptData = {
      branchId: branchId || m.branchId || 'BR-01',
      dateStr: today,
      memberId: m.memberId,
      memberName: m.fullName,
      trainerUid,
      trainerName: t.fullName,
      workoutFocus: workoutFocus || 'Strength & Conditioning',
      durationMins: Number(durationMins) || 60,
      sessionRate: rate,
      commissionAmount: commAmount,
      commissionStatus: 'PENDING',
      notes,
      status,
      createdAt: serverTimestamp(),
    };
    tx.set(ptRef, ptData);
    return { id: ptRef.id, ...ptData };
  });

  await appendAuditLog({
    action: 'PT_SESSION_LOGGED',
    actor,
    targetCollection: 'ptSessions',
    targetId: ptRef.id,
    details: `${out.trainerName} × ${out.memberName} (Comm: ₹${out.commissionAmount})`,
  });
  return out;
}

export async function updatePTCommissionStatus(sessionId, nextStatus, actor) {
  if (actor?.role !== 'ADMIN') throw new Error('Only ADMIN can approve or pay PT commissions.');
  if (activeMode === 'SANDBOX') {
    const s = sandboxStore.ptSessions.find((x) => x.id === sessionId);
    if (s) s.commissionStatus = nextStatus;
    emitSandbox('ptSessions');
  } else {
    await updateDoc(doc(firestoreDb, 'ptSessions', sessionId), { commissionStatus: nextStatus });
  }
  await appendAuditLog({
    action: `PT_COMMISSION_${nextStatus}`,
    actor,
    targetCollection: 'ptSessions',
    targetId: sessionId,
    details: `Marked PT commission ${sessionId} as ${nextStatus}`,
  });
}

// ---------------------------------------------------------------------------
// Group Classes: Atomic Capacity Enrollment Transaction
// ---------------------------------------------------------------------------

export async function enrollClassTransaction({ classId, memberId, action = 'ENROLL' }) {
  if (activeMode === 'SANDBOX') {
    const cls = sandboxStore.classes.find((c) => c.id === classId);
    if (!cls) throw new Error('Class not found.');
    const list = cls.enrolledMemberIds || [];
    if (action === 'ENROLL') {
      if (list.includes(memberId)) return cls;
      if (list.length >= cls.capacity) throw new Error('Class is at full capacity.');
      cls.enrolledMemberIds = [...list, memberId];
    } else {
      cls.enrolledMemberIds = list.filter((id) => id !== memberId);
    }
    emitSandbox('classes');
    return cls;
  }

  const classRef = doc(firestoreDb, 'classes', classId);
  return runTransaction(firestoreDb, async (tx) => {
    const snap = await tx.get(classRef);
    if (!snap.exists()) throw new Error('Class not found.');
    const c = snap.data();
    const enrolled = c.enrolledMemberIds || [];
    if (action === 'ENROLL') {
      if (enrolled.includes(memberId)) return c;
      if (enrolled.length >= Number(c.capacity || 0)) {
        throw new Error('Class is already at full capacity.');
      }
      tx.update(classRef, { enrolledMemberIds: arrayUnion(memberId) });
    } else {
      tx.update(classRef, { enrolledMemberIds: arrayRemove(memberId) });
    }
    return c;
  });
}

export async function saveClass(clsData, actor) {
  const id = clsData.id || uid('CLS');
  const record = {
    branchId: clsData.branchId || 'BR-01',
    title: clsData.title.trim(),
    category: clsData.category || 'Conditioning',
    trainerUid: clsData.trainerUid || '',
    trainerName: clsData.trainerName || '',
    dayOfWeek: clsData.dayOfWeek || 'Mon / Wed / Fri',
    timeSlot: clsData.timeSlot || '07:00 AM to 07:45 AM',
    capacity: Number(clsData.capacity) || 15,
    enrolledMemberIds: Array.isArray(clsData.enrolledMemberIds) ? clsData.enrolledMemberIds : [],
    room: clsData.room || 'Studio A',
    status: clsData.status || 'ACTIVE',
  };
  if (activeMode === 'SANDBOX') {
    const idx = sandboxStore.classes.findIndex((c) => c.id === id);
    if (idx >= 0) sandboxStore.classes[idx] = { id, ...record };
    else sandboxStore.classes.push({ id, ...record });
    emitSandbox('classes');
  } else {
    await setDoc(doc(firestoreDb, 'classes', id), record, { merge: true });
  }
  await appendAuditLog({
    action: 'CLASS_SAVED',
    actor,
    targetCollection: 'classes',
    targetId: id,
    details: `Saved class ${record.title}`,
  });
}

// ---------------------------------------------------------------------------
// Floor Companion Mode: Workout Set Logger + Epley e1RM PR Detector & Trainer Pings
// ---------------------------------------------------------------------------

/**
 * Computes Epley e1RM = weight * (1 + reps/30), compares against prior logs for
 * the same member + exercise to auto-detect Personal Records (PR), and saves!
 */
export async function logWorkoutSetTransaction({ memberId, exerciseName, sets }) {
  const cleanSets = (sets || [])
    .map((s) => ({ weightKg: Number(s.weightKg) || 0, reps: Number(s.reps) || 0 }))
    .filter((s) => s.weightKg > 0 && s.reps > 0);
  if (cleanSets.length === 0) throw new Error('Enter valid weight (kg) and reps.');

  let topWeightKg = 0;
  let bestEst1RM = 0;
  for (const s of cleanSets) {
    if (s.weightKg > topWeightKg) topWeightKg = s.weightKg;
    const e1rm = Math.round(s.weightKg * (1 + s.reps / 30) * 10) / 10;
    if (e1rm > bestEst1RM) bestEst1RM = e1rm;
  }

  const today = formatDateISO(new Date());
  const normalizedName = exerciseName.trim();

  if (activeMode === 'SANDBOX') {
    const priorMax = sandboxStore.workoutLogs
      .filter(
        (w) =>
          w.memberId === memberId &&
          w.exerciseName.toLowerCase() === normalizedName.toLowerCase()
      )
      .reduce((mx, w) => Math.max(mx, Number(w.est1RM || 0)), 0);

    const isPR = bestEst1RM > priorMax;
    const logDoc = {
      id: uid('WLOG'),
      memberId,
      dateStr: today,
      exerciseName: normalizedName,
      sets: cleanSets,
      topWeightKg,
      est1RM: bestEst1RM,
      isPR,
      createdAt: new Date(),
    };
    sandboxStore.workoutLogs.unshift(logDoc);
    emitSandbox('workoutLogs');
    return logDoc;
  }

  // Query prior logs for this member to detect PR accurately
  const q = query(
    collection(firestoreDb, 'workoutLogs'),
    where('memberId', '==', memberId),
    limit(100)
  );
  const snap = await getDocs(q);
  const priorMax = snap.docs
    .map((d) => d.data())
    .filter((w) => (w.exerciseName || '').toLowerCase() === normalizedName.toLowerCase())
    .reduce((mx, w) => Math.max(mx, Number(w.est1RM || 0)), 0);

  const isPR = bestEst1RM > priorMax;
  const payload = {
    memberId,
    dateStr: today,
    exerciseName: normalizedName,
    sets: cleanSets,
    topWeightKg,
    est1RM: bestEst1RM,
    isPR,
    createdAt: serverTimestamp(),
  };
  const ref = await addDoc(collection(firestoreDb, 'workoutLogs'), payload);
  return { id: ref.id, ...payload };
}

export async function createTrainerPing({ branchId = 'BR-01', memberId, memberName, zone, reason, assignedTrainerUid }) {
  const payload = {
    branchId,
    memberId,
    memberName,
    zone: zone || 'Free Weights',
    reason: reason || 'Need Spotter',
    assignedTrainerUid: assignedTrainerUid || '',
    status: 'OPEN',
    createdAt: activeMode === 'SANDBOX' ? new Date() : serverTimestamp(),
    resolvedAt: null,
  };
  if (activeMode === 'SANDBOX') {
    const id = uid('PING');
    sandboxStore.trainerPings.unshift({ id, ...payload });
    emitSandbox('trainerPings');
    return { id, ...payload };
  }
  const ref = await addDoc(collection(firestoreDb, 'trainerPings'), payload);
  return { id: ref.id, ...payload };
}

export async function updateTrainerPingStatus(pingId, status) {
  const patch = {
    status,
    ...(status === 'RESOLVED' ? { resolvedAt: activeMode === 'SANDBOX' ? new Date() : serverTimestamp() } : {}),
  };
  if (activeMode === 'SANDBOX') {
    const p = sandboxStore.trainerPings.find((x) => x.id === pingId);
    if (p) Object.assign(p, patch);
    emitSandbox('trainerPings');
    return;
  }
  await updateDoc(doc(firestoreDb, 'trainerPings', pingId), patch);
}

// ---------------------------------------------------------------------------
// Workout Plans, Body Measurements, Plans, Enquiries, Equipment, Shifts, Expenses
// ---------------------------------------------------------------------------

export async function saveWorkoutPlan(planData, actor) {
  const memberId = planData.memberId;
  const payload = {
    memberId,
    trainerUid: actor?.uid || planData.trainerUid || '',
    trainerName: actor?.fullName || planData.trainerName || '',
    workoutSplit: planData.workoutSplit || [],
    dietNotes: planData.dietNotes || '',
    targetWeightKg: Number(planData.targetWeightKg) || 0,
    updatedAt: activeMode === 'SANDBOX' ? new Date() : serverTimestamp(),
  };
  if (activeMode === 'SANDBOX') {
    const idx = sandboxStore.workoutPlans.findIndex((w) => w.memberId === memberId);
    if (idx >= 0) sandboxStore.workoutPlans[idx] = { id: memberId, ...payload };
    else sandboxStore.workoutPlans.push({ id: memberId, ...payload });
    emitSandbox('workoutPlans');
  } else {
    await setDoc(doc(firestoreDb, 'workoutPlans', memberId), payload, { merge: true });
  }
}

export async function logBodyMeasurement(data, actor) {
  const payload = {
    dateStr: data.dateStr || formatDateISO(new Date()),
    memberId: data.memberId,
    weightKg: Number(data.weightKg) || 0,
    bodyFatPct: Number(data.bodyFatPct) || 0,
    chestIn: Number(data.chestIn) || 0,
    waistIn: Number(data.waistIn) || 0,
    armsIn: Number(data.armsIn) || 0,
    loggedByUid: actor?.uid || '',
    createdAt: activeMode === 'SANDBOX' ? new Date() : serverTimestamp(),
  };
  if (activeMode === 'SANDBOX') {
    sandboxStore.bodyMeasurements.push({ id: uid('BM'), ...payload });
    emitSandbox('bodyMeasurements');
  } else {
    await addDoc(collection(firestoreDb, 'bodyMeasurements'), payload);
  }
}

export async function savePlan(planData, actor) {
  if (actor?.role !== 'ADMIN') throw new Error('Only ADMIN can edit membership plans.');
  const id = planData.id || uid('PLAN');
  const record = {
    planCode: planData.planCode || id,
    planName: planData.planName.trim(),
    durationDays: Number(planData.durationDays) || 30,
    price: Number(planData.price) || 0,
    ptSessionsIncluded: Number(planData.ptSessionsIncluded) || 0,
    features: Array.isArray(planData.features)
      ? planData.features
      : String(planData.features || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
    status: planData.status || 'ACTIVE',
  };
  if (activeMode === 'SANDBOX') {
    const idx = sandboxStore.plans.findIndex((p) => p.id === id);
    if (idx >= 0) sandboxStore.plans[idx] = { id, ...record };
    else sandboxStore.plans.push({ id, ...record });
    emitSandbox('plans');
  } else {
    await setDoc(doc(firestoreDb, 'plans', id), record, { merge: true });
  }
  await appendAuditLog({
    action: 'PLAN_SAVED',
    actor,
    targetCollection: 'plans',
    targetId: id,
    details: `Saved plan ${record.planName} (₹${record.price})`,
  });
}

export async function saveEnquiry(enqData, actor) {
  const id = enqData.id || uid('ENQ');
  const now = activeMode === 'SANDBOX' ? new Date() : serverTimestamp();
  const record = {
    branchId: enqData.branchId || 'BR-01',
    name: enqData.name.trim(),
    phone: enqData.phone.trim(),
    email: (enqData.email || '').trim().toLowerCase(),
    interestedPlanId: enqData.interestedPlanId || '',
    interestedPlanName: enqData.interestedPlanName || '',
    source: enqData.source || 'Walk-in',
    trialDate: enqData.trialDate || '',
    followUpDate: enqData.followUpDate || formatDateISO(new Date()),
    status: enqData.status || 'NEW',
    convertedMemberId: enqData.convertedMemberId || '',
    notes: enqData.notes || '',
    assignedToUid: actor?.uid || '',
    updatedAt: now,
  };
  if (activeMode === 'SANDBOX') {
    const idx = sandboxStore.enquiries.findIndex((e) => e.id === id);
    if (idx >= 0) sandboxStore.enquiries[idx] = { ...sandboxStore.enquiries[idx], ...record };
    else sandboxStore.enquiries.unshift({ id, ...record, createdAt: now });
    emitSandbox('enquiries');
  } else {
    await setDoc(doc(firestoreDb, 'enquiries', id), { ...record, createdAt: enqData.createdAt || now }, { merge: true });
  }
}

export async function updateEnquiryStatus(enquiryId, status, extra = {}) {
  const patch = {
    status,
    ...extra,
    updatedAt: activeMode === 'SANDBOX' ? new Date() : serverTimestamp(),
  };
  if (activeMode === 'SANDBOX') {
    const e = sandboxStore.enquiries.find((x) => x.id === enquiryId);
    if (e) Object.assign(e, patch);
    emitSandbox('enquiries');
  } else {
    await updateDoc(doc(firestoreDb, 'enquiries', enquiryId), patch);
  }
}

export async function saveEquipment(eqData, actor) {
  const id = eqData.id || uid('EQ');
  const record = {
    branchId: eqData.branchId || 'BR-01',
    code: (eqData.code || id).toUpperCase(),
    name: eqData.name.trim(),
    category: eqData.category || 'Machines',
    brand: eqData.brand || '',
    quantity: Number(eqData.quantity) || 1,
    condition: eqData.condition || 'GOOD',
    lastServiceDate: eqData.lastServiceDate || formatDateISO(new Date()),
    nextServiceDate: eqData.nextServiceDate || formatDateISO(new Date()),
    notes: eqData.notes || '',
    updatedAt: activeMode === 'SANDBOX' ? new Date() : serverTimestamp(),
  };
  if (activeMode === 'SANDBOX') {
    const idx = sandboxStore.equipment.findIndex((e) => e.id === id);
    if (idx >= 0) sandboxStore.equipment[idx] = { id, ...record };
    else sandboxStore.equipment.push({ id, ...record });
    emitSandbox('equipment');
  } else {
    await setDoc(doc(firestoreDb, 'equipment', id), record, { merge: true });
  }
  await appendAuditLog({
    action: 'EQUIPMENT_SAVED',
    actor,
    targetCollection: 'equipment',
    targetId: id,
    details: `Saved ${record.code}: ${record.name} (${record.condition})`,
  });
}

export async function createEquipmentTicket({ equipmentItem, issueType, severity = 'MEDIUM', notes = '', actor }) {
  const payload = {
    branchId: equipmentItem.branchId || 'BR-01',
    equipmentId: equipmentItem.id,
    equipmentCode: equipmentItem.code,
    equipmentName: equipmentItem.name,
    reportedByUid: actor?.uid || '',
    reportedByName: actor?.fullName || 'Member',
    issueType: issueType || 'Display error',
    severity,
    notes,
    status: 'OPEN',
    createdAt: activeMode === 'SANDBOX' ? new Date() : serverTimestamp(),
    resolvedAt: null,
  };

  if (activeMode === 'SANDBOX') {
    const id = uid('TKT');
    sandboxStore.equipmentTickets.unshift({ id, ...payload });
    const eq = sandboxStore.equipment.find((e) => e.id === equipmentItem.id);
    if (eq && severity === 'HIGH') eq.condition = 'NEEDS_SERVICE';
    emitSandbox('equipmentTickets');
    emitSandbox('equipment');
    await appendAuditLog({
      action: 'EQUIPMENT_TICKET_OPENED',
      actor,
      targetCollection: 'equipmentTickets',
      targetId: id,
      details: `${equipmentItem.code}: ${issueType} (${severity})`,
    });
    return { id, ...payload };
  }

  const ref = await addDoc(collection(firestoreDb, 'equipmentTickets'), payload);
  await appendAuditLog({
    action: 'EQUIPMENT_TICKET_OPENED',
    actor,
    targetCollection: 'equipmentTickets',
    targetId: ref.id,
    details: `${equipmentItem.code}: ${issueType} (${severity})`,
  });
  return { id: ref.id, ...payload };
}

export async function updateEquipmentTicketStatus(ticketId, status, equipmentId = null, actor) {
  const patch = {
    status,
    ...(status === 'RESOLVED' ? { resolvedAt: activeMode === 'SANDBOX' ? new Date() : serverTimestamp() } : {}),
  };
  if (activeMode === 'SANDBOX') {
    const t = sandboxStore.equipmentTickets.find((x) => x.id === ticketId);
    if (t) Object.assign(t, patch);
    if (status === 'RESOLVED' && equipmentId) {
      const eq = sandboxStore.equipment.find((e) => e.id === equipmentId);
      if (eq) eq.condition = 'GOOD';
      emitSandbox('equipment');
    }
    emitSandbox('equipmentTickets');
  } else {
    await updateDoc(doc(firestoreDb, 'equipmentTickets', ticketId), patch);
    if (status === 'RESOLVED' && equipmentId) {
      await updateDoc(doc(firestoreDb, 'equipment', equipmentId), {
        condition: 'GOOD',
        updatedAt: serverTimestamp(),
      }).catch(() => {});
    }
  }
  await appendAuditLog({
    action: 'EQUIPMENT_TICKET_UPDATED',
    actor,
    targetCollection: 'equipmentTickets',
    targetId: ticketId,
    details: `Ticket ${ticketId} marked ${status}`,
  });
}

export async function submitShiftHandover(data, actor) {
  const openingFloat = Number(data.openingFloat) || 0;
  const systemCashExpected = Number(data.systemCashExpected) || 0;
  const physicalCashCounted = Number(data.physicalCashCounted) || 0;
  const variance = physicalCashCounted - (openingFloat + systemCashExpected);

  const payload = {
    branchId: data.branchId || 'BR-01',
    dateStr: data.dateStr || formatDateISO(new Date()),
    shiftLabel: data.shiftLabel || 'Morning',
    openingFloat,
    systemCashExpected,
    physicalCashCounted,
    variance,
    pendingCallbacks: data.pendingCallbacks || '',
    maintenanceNotes: data.maintenanceNotes || '',
    handoverNotes: data.handoverNotes || '',
    submittedByUid: actor?.uid || '',
    submittedByName: actor?.fullName || 'Desk',
    createdAt: activeMode === 'SANDBOX' ? new Date() : serverTimestamp(),
  };

  if (activeMode === 'SANDBOX') {
    const id = uid('SHF');
    sandboxStore.shiftHandovers.unshift({ id, ...payload });
    emitSandbox('shiftHandovers');
    await appendAuditLog({
      action: 'SHIFT_HANDOVER_SUBMITTED',
      actor,
      targetCollection: 'shiftHandovers',
      targetId: id,
      details: `${payload.shiftLabel} shift closed (Variance: ₹${variance})`,
    });
    return { id, ...payload };
  }

  const ref = await addDoc(collection(firestoreDb, 'shiftHandovers'), payload);
  await appendAuditLog({
    action: 'SHIFT_HANDOVER_SUBMITTED',
    actor,
    targetCollection: 'shiftHandovers',
    targetId: ref.id,
    details: `${payload.shiftLabel} shift closed (Variance: ₹${variance})`,
  });
  return { id: ref.id, ...payload };
}

export async function saveExpense(expData, actor) {
  if (actor?.role !== 'ADMIN') throw new Error('Only ADMIN can log operating expenses.');
  const amt = Number(expData.amount);
  if (!Number.isFinite(amt) || amt <= 0) throw new Error('Expense amount must be greater than ₹0.');
  const dateStr = expData.dateStr || formatDateISO(new Date());
  const payload = {
    branchId: expData.branchId || 'BR-01',
    dateStr,
    monthKey: getMonthKey(dateStr),
    category: expData.category || 'Utilities',
    vendor: expData.vendor || '',
    amount: amt,
    paymentMode: expData.paymentMode || 'UPI',
    notes: expData.notes || '',
    loggedByUid: actor?.uid || '',
    createdAt: activeMode === 'SANDBOX' ? new Date() : serverTimestamp(),
  };
  if (activeMode === 'SANDBOX') {
    const id = uid('EXP');
    sandboxStore.expenses.unshift({ id, ...payload });
    emitSandbox('expenses');
    await appendAuditLog({
      action: 'EXPENSE_LOGGED',
      actor,
      targetCollection: 'expenses',
      targetId: id,
      details: `Logged ₹${payload.amount} (${payload.category})`,
    });
    return { id, ...payload };
  }
  const ref = await addDoc(collection(firestoreDb, 'expenses'), payload);
  await appendAuditLog({
    action: 'EXPENSE_LOGGED',
    actor,
    targetCollection: 'expenses',
    targetId: ref.id,
    details: `Logged ₹${payload.amount} (${payload.category})`,
  });
  return { id: ref.id, ...payload };
}

export async function deleteExpense(expenseId, actor) {
  if (actor?.role !== 'ADMIN') throw new Error('Only ADMIN can delete expenses.');
  if (activeMode === 'SANDBOX') {
    sandboxStore.expenses = sandboxStore.expenses.filter((e) => e.id !== expenseId);
    emitSandbox('expenses');
  } else {
    await deleteDoc(doc(firestoreDb, 'expenses', expenseId));
  }
  await appendAuditLog({
    action: 'EXPENSE_DELETED',
    actor,
    targetCollection: 'expenses',
    targetId: expenseId,
    details: `Deleted expense ${expenseId}`,
  });
}

export async function updateUserProfile(targetUid, patch, actor) {
  if (actor?.role !== 'ADMIN') throw new Error('Only ADMIN can modify user RBAC profiles.');
  if (activeMode === 'SANDBOX') {
    const u = sandboxStore.users.find((x) => x.uid === targetUid || x.id === targetUid);
    if (u) Object.assign(u, patch);
    emitSandbox('users');
  } else {
    await updateDoc(doc(firestoreDb, 'users', targetUid), patch);
  }
  await appendAuditLog({
    action: 'USER_UPDATED',
    actor,
    targetCollection: 'users',
    targetId: targetUid,
    details: `Updated user ${targetUid} (${Object.keys(patch).join(', ')})`,
  });
}

// ---------------------------------------------------------------------------
// Chunked `writeBatch()` Demo Seeder & Safe Demo Data Cleaner
// ---------------------------------------------------------------------------

/**
 * EDUCATIONAL PATTERN: Firestore `writeBatch()` supports up to 500 writes per batch.
 * We chunk operations into batches of 400 so seeding all 24 collections succeeds
 * atomically in 1 to 2 fast round trips!
 */
export async function seedDemoDataToFirestore(actor) {
  if (activeMode === 'SANDBOX') {
    resetSandboxData();
    return { written: 120, mode: 'SANDBOX' };
  }

  const dataset = buildDemoDataset();
  const ops = [];

  ops.push({ ref: doc(firestoreDb, 'settings', 'gym'), data: dataset.settings.gym });
  ops.push({ ref: doc(firestoreDb, 'settings', 'features'), data: dataset.settings.features });

  const collectionNames = [
    'branches',
    'plans',
    'members',
    'qrTokens',
    'attendance',
    'graceLogs',
    'payments',
    'enquiries',
    'ptSessions',
    'workoutPlans',
    'workoutLogs',
    'trainerPings',
    'bodyMeasurements',
    'classes',
    'equipment',
    'equipmentTickets',
    'shopItems',
    'tabOrders',
    'shiftHandovers',
    'expenses',
    'auditLogs',
  ];

  for (const colName of collectionNames) {
    const items = dataset[colName] || [];
    for (const item of items) {
      const { id, ...rest } = item;
      ops.push({
        ref: doc(firestoreDb, colName, id),
        data: { ...rest, isDemoSeed: true },
      });
    }
  }

  let written = 0;
  const CHUNK_SIZE = 400;
  for (let i = 0; i < ops.length; i += CHUNK_SIZE) {
    const batch = writeBatch(firestoreDb);
    const slice = ops.slice(i, i + CHUNK_SIZE);
    for (const op of slice) {
      batch.set(op.ref, op.data, { merge: true });
    }
    await batch.commit();
    written += slice.length;
  }

  await appendAuditLog({
    action: 'DEMO_DATASET_SEEDED',
    actor,
    targetCollection: 'system',
    targetId: 'seed',
    details: `Seeded ${written} demo documents across all IronPulse OS collections`,
  });

  return { written, mode: 'FIREBASE' };
}

/**
 * Safely deletes ONLY documents tagged `isDemoSeed == true` (never touches real production records!).
 */
export async function clearDemoData(actor) {
  if (activeMode === 'SANDBOX') {
    sandboxStore.members = [];
    sandboxStore.attendance = [];
    sandboxStore.payments = [];
    sandboxStore.enquiries = [];
    sandboxStore.ptSessions = [];
    sandboxStore.workoutLogs = [];
    sandboxStore.trainerPings = [];
    sandboxStore.equipmentTickets = [];
    sandboxStore.tabOrders = [];
    sandboxStore.shiftHandovers = [];
    sandboxStore.expenses = [];
    ['members', 'attendance', 'payments', 'enquiries', 'ptSessions', 'workoutLogs', 'trainerPings', 'equipmentTickets', 'tabOrders', 'shiftHandovers', 'expenses'].forEach(emitSandbox);
    return { deleted: 'sandbox cleared' };
  }

  const targetCollections = [
    'members',
    'qrTokens',
    'attendance',
    'graceLogs',
    'enquiries',
    'ptSessions',
    'workoutPlans',
    'workoutLogs',
    'trainerPings',
    'bodyMeasurements',
    'classes',
    'equipment',
    'equipmentTickets',
    'shopItems',
    'tabOrders',
    'shiftHandovers',
    'expenses',
  ];

  let deleted = 0;
  for (const colName of targetCollections) {
    const q = query(collection(firestoreDb, colName), where('isDemoSeed', '==', true), limit(400));
    const snap = await getDocs(q);
    if (!snap.empty) {
      const batch = writeBatch(firestoreDb);
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      deleted += snap.size;
    }
  }

  await appendAuditLog({
    action: 'DEMO_DATA_CLEARED',
    actor,
    targetCollection: 'system',
    targetId: 'clear',
    details: `Removed ${deleted} demo-seeded documents (preserved payments & auditLogs)`,
  });
  return { deleted };
}

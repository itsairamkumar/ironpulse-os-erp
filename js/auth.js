/**
 * IronPulse OS: Authentication & Role Session Manager
 * ============================================================================
 * Supports TWO seamless operating modes:
 *   1. SANDBOX DEMO MODE: Instant 1-click entry into all 4 RBAC roles
 *      (ADMIN, RECEPTIONIST, TRAINER, MEMBER) backed by in-memory demo data.
 *   2. LIVE FIREBASE AUTH MODE: Real Email/Password sign-in, Member self-signup
 *      (strictly enforcing role="MEMBER" & status="PENDING_LINK"), Password
 *      Reset, `onAuthStateChanged` session bootstrap, and Admin user
 *      provisioning via `getSecondaryAuth()` without signing the Admin out.
 * ============================================================================
 */

import {
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendPasswordResetEmail,
  signOut,
  onAuthStateChanged,
  updateProfile,
  EmailAuthProvider,
  reauthenticateWithCredential,
  updatePassword,
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js';

import { auth, db, isFirebaseConfigured, getSecondaryAuth } from '../firebase/firebase-config.js';
import { DEMO_ROLES, SECONDARY_TRAINER, DEMO_DEFAULT_PASSWORD } from './demo-data.js';

let currentSession = {
  mode: null, // 'SANDBOX' | 'FIREBASE' | null
  user: null, // normalized users/{uid} profile
  firebaseUser: null,
};

let authListenerCallback = null;
let firebaseAuthUnsub = null;

/**
 * Returns the active session object ({ mode, user, firebaseUser }).
 */
export function getCurrentSession() {
  return currentSession;
}

export function isSandboxMode() {
  return currentSession.mode === 'SANDBOX';
}

function notifyAuthChange() {
  if (typeof authListenerCallback === 'function') {
    authListenerCallback({ ...currentSession });
  }
}

/**
 * Mode A: Enter Instant Local Sandbox Demo as one of the 4 RBAC roles.
 */
export function enterSandboxRole(roleKey = 'ADMIN') {
  const roleDef = DEMO_ROLES.find((r) => r.key === roleKey) || DEMO_ROLES[0];
  currentSession = {
    mode: 'SANDBOX',
    firebaseUser: null,
    user: {
      uid: roleDef.uid,
      email: roleDef.email,
      fullName: roleDef.fullName,
      role: roleDef.role,
      linkedMemberId: roleDef.linkedMemberId,
      branchId: roleDef.branchId,
      specialization: roleDef.specialization,
      shiftTiming: roleDef.shiftTiming,
      phone: roleDef.phone,
      commissionType: roleDef.commissionType,
      commissionValue: roleDef.commissionValue,
      status: 'ACTIVE',
      isDemo: true,
    },
  };
  notifyAuthChange();
  return currentSession;
}

/**
 * Hot-switch between ADMIN, RECEPTIONIST, TRAINER, and MEMBER in Sandbox Mode.
 */
export function switchSandboxRole(roleKey) {
  return enterSandboxRole(roleKey);
}

/**
 * Exit Sandbox Mode back to the Auth Screen.
 */
export function exitSandboxMode() {
  currentSession = { mode: null, user: null, firebaseUser: null };
  notifyAuthChange();
}

/**
 * Mode B: Subscribe to Firebase Auth state changes.
 * On sign-in, fetches `users/{uid}` to resolve the user's RBAC role & status.
 */
export function initAuthObserver(onChange) {
  authListenerCallback = onChange;

  if (!isFirebaseConfigured() || !auth) {
    // Firebase not configured yet: stay on Auth screen with Sandbox Demo ready
    notifyAuthChange();
    return () => {};
  }

  if (firebaseAuthUnsub) {
    firebaseAuthUnsub();
  }

  firebaseAuthUnsub = onAuthStateChanged(auth, async (fbUser) => {
    // If user is actively exploring Sandbox mode, do not interrupt unless they sign in
    if (!fbUser) {
      if (currentSession.mode === 'SANDBOX') return;
      currentSession = { mode: null, user: null, firebaseUser: null };
      notifyAuthChange();
      return;
    }

    try {
      const userRef = doc(db, 'users', fbUser.uid);
      const snap = await getDoc(userRef);

      if (!snap.exists()) {
        // Bootstrap a safe default MEMBER profile if Auth user exists without users/{uid}
        const fallbackProfile = {
          uid: fbUser.uid,
          email: fbUser.email || '',
          fullName: fbUser.displayName || fbUser.email?.split('@')[0] || 'Gym Member',
          role: 'MEMBER',
          linkedMemberId: '',
          branchId: 'BR-01',
          specialization: '',
          shiftTiming: '',
          phone: '',
          commissionType: 'PERCENT',
          commissionValue: 0,
          status: 'PENDING_LINK',
          isDemo: false,
          createdAt: serverTimestamp(),
          lastLoginAt: serverTimestamp(),
        };
        await setDoc(userRef, fallbackProfile);
        currentSession = {
          mode: 'FIREBASE',
          firebaseUser: fbUser,
          user: fallbackProfile,
        };
      } else {
        const profile = { uid: fbUser.uid, ...snap.data() };
        // Best-effort lastLoginAt update (allowed by firestore.rules)
        updateDoc(userRef, { lastLoginAt: serverTimestamp() }).catch(() => {});
        currentSession = {
          mode: 'FIREBASE',
          firebaseUser: fbUser,
          user: profile,
        };
      }
      notifyAuthChange();
    } catch (err) {
      console.error('[IronPulse Auth] Failed loading users/{uid}:', err);
      currentSession = {
        mode: 'FIREBASE',
        firebaseUser: fbUser,
        user: {
          uid: fbUser.uid,
          email: fbUser.email || '',
          fullName: fbUser.displayName || 'User',
          role: 'MEMBER',
          status: 'PENDING_LINK',
          linkedMemberId: '',
          branchId: 'BR-01',
          _profileError: err?.message || 'Unable to read user profile from Firestore.',
        },
      };
      notifyAuthChange();
    }
  });

  return () => {
    if (firebaseAuthUnsub) firebaseAuthUnsub();
  };
}

/**
 * Firebase Email/Password Sign-In.
 */
export async function signInWithEmail(email, password) {
  if (!isFirebaseConfigured() || !auth) {
    throw new Error('Firebase is not configured yet. Update firebase-config.js or use Sandbox Demo Mode.');
  }
  const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
  return cred.user;
}

/**
 * Member Self-Registration (strictly enforces role="MEMBER", status="PENDING_LINK").
 * Matching firestore.rules blocks any attempt to self-assign ADMIN/RECEPTIONIST/TRAINER.
 */
export async function registerMemberSelfService({ fullName, email, password, phone = '' }) {
  if (!isFirebaseConfigured() || !auth) {
    throw new Error('Firebase is not configured yet. Update firebase-config.js or use Sandbox Demo Mode.');
  }
  const cred = await createUserWithEmailAndPassword(auth, email.trim(), password);
  await updateProfile(cred.user, { displayName: fullName.trim() });

  const profileDoc = {
    uid: cred.user.uid,
    email: email.trim().toLowerCase(),
    fullName: fullName.trim(),
    role: 'MEMBER',
    linkedMemberId: '',
    branchId: 'BR-01',
    specialization: '',
    shiftTiming: '',
    phone: phone.trim(),
    commissionType: 'PERCENT',
    commissionValue: 0,
    status: 'PENDING_LINK',
    isDemo: false,
    createdAt: serverTimestamp(),
    lastLoginAt: serverTimestamp(),
  };

  await setDoc(doc(db, 'users', cred.user.uid), profileDoc);
  return profileDoc;
}

/**
 * Send Password Reset email via Firebase Auth.
 */
export async function sendResetEmail(email) {
  if (!isFirebaseConfigured() || !auth) {
    throw new Error('Firebase is not configured yet.');
  }
  await sendPasswordResetEmail(auth, email.trim());
}

/**
 * Change password for the currently signed-in Firebase Auth user.
 * Re-authenticates with the current password first (required by Firebase Auth security).
 */
export async function changeCurrentUserPassword(currentPassword, newPassword) {
  if (currentSession.mode === 'SANDBOX') {
    throw new Error('Password change is available only in Live Firebase Mode.');
  }
  if (!isFirebaseConfigured() || !auth || !auth.currentUser) {
    throw new Error('No active Firebase user session found.');
  }
  if (!newPassword || newPassword.length < 6) {
    throw new Error('New password must be at least 6 characters long.');
  }
  const fbUser = auth.currentUser;
  const cred = EmailAuthProvider.credential(fbUser.email, currentPassword);
  await reauthenticateWithCredential(fbUser, cred);
  await updatePassword(fbUser, newPassword);
}

/**
 * Sign out of either Sandbox Mode or live Firebase Auth.
 */
export async function signOutSession() {
  if (currentSession.mode === 'SANDBOX') {
    exitSandboxMode();
    return;
  }
  if (auth && auth.currentUser) {
    await signOut(auth);
  }
  currentSession = { mode: null, user: null, firebaseUser: null };
  notifyAuthChange();
}

/**
 * ADMIN-ONLY: Provision a managed Staff or Member Auth account using `getSecondaryAuth()`.
 * EDUCATIONAL PATTERN: Using a secondary Firebase App instance prevents Firebase Auth
 * from replacing the currently logged-in Admin's primary session!
 */
export async function createManagedUser({
  email,
  password,
  fullName,
  role = 'RECEPTIONIST',
  linkedMemberId = '',
  branchId = 'BR-01',
  specialization = '',
  shiftTiming = '',
  phone = '',
  commissionType = 'PERCENT',
  commissionValue = 0,
  status = 'ACTIVE',
  isDemo = false,
}) {
  if (!isFirebaseConfigured()) {
    throw new Error('Firebase must be configured to provision live Auth accounts.');
  }

  const secAuth = getSecondaryAuth();
  const cred = await createUserWithEmailAndPassword(secAuth, email.trim(), password);
  await updateProfile(cred.user, { displayName: fullName.trim() });

  const profile = {
    uid: cred.user.uid,
    email: email.trim().toLowerCase(),
    fullName: fullName.trim(),
    role,
    linkedMemberId: linkedMemberId.trim(),
    branchId,
    specialization: specialization.trim(),
    shiftTiming: shiftTiming.trim(),
    phone: phone.trim(),
    commissionType,
    commissionValue: Number(commissionValue) || 0,
    status,
    isDemo: Boolean(isDemo),
    createdAt: serverTimestamp(),
    lastLoginAt: null,
  };

  // Write via primary `db` (authenticated as ADMIN so firestore.rules permits role assignment)
  await setDoc(doc(db, 'users', cred.user.uid), profile);

  // Cleanly sign out the secondary auth instance so it holds no lingering session
  await signOut(secAuth);
  return profile;
}

/**
 * ADMIN-ONLY: 1-Click provision of the Demo Role Accounts (Receptionist, Trainer, Member)
 * in live Firebase Auth + Firestore `users/{uid}` using `getSecondaryAuth()`.
 */
export async function provisionDemoRoleAccounts() {
  if (!isFirebaseConfigured()) {
    throw new Error('Connect Firebase in firebase-config.js first.');
  }

  const targets = [
    ...DEMO_ROLES.filter((r) => r.role !== 'ADMIN'),
    { ...SECONDARY_TRAINER, password: DEMO_DEFAULT_PASSWORD },
  ];

  const results = [];
  for (const acct of targets) {
    try {
      const created = await createManagedUser({
        email: acct.email,
        password: acct.password || DEMO_DEFAULT_PASSWORD,
        fullName: acct.fullName,
        role: acct.role,
        linkedMemberId: acct.linkedMemberId || '',
        branchId: acct.branchId || 'BR-01',
        specialization: acct.specialization || '',
        shiftTiming: acct.shiftTiming || '',
        phone: acct.phone || '',
        commissionType: acct.commissionType || 'PERCENT',
        commissionValue: acct.commissionValue || 0,
        status: 'ACTIVE',
        isDemo: true,
      });
      results.push({ email: acct.email, role: acct.role, status: 'CREATED', uid: created.uid });
    } catch (err) {
      if (err?.code === 'auth/email-already-in-use') {
        results.push({ email: acct.email, role: acct.role, status: 'ALREADY_EXISTS' });
      } else {
        results.push({ email: acct.email, role: acct.role, status: 'ERROR', error: err?.message || String(err) });
      }
    }
  }
  return results;
}

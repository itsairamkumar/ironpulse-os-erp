/**
 * IronPulse OS: Firebase Modular Web SDK Configuration
 * ============================================================================
 * IMPORTANT SETUP NOTE:
 * Match the exact stable Firebase JS SDK version shown in your Firebase Console
 * (Project Settings -> General -> Your apps -> SDK setup and configuration).
 * Update `FIREBASE_SDK_VERSION` and the import URLs below if your console
 * recommends a newer 11.x release.
 *
 * EDUCATIONAL PATTERNS DEMONSTRATED HERE:
 * 1. Tree-shakeable Modular v9+ ES Module imports directly from gstatic CDN
 *    (zero bundler / zero build step required).
 * 2. Offline Persistence via `initializeFirestore` + `persistentLocalCache`
 *    and `persistentMultipleTabManager` (replaces deprecated enableIndexedDbPersistence).
 * 3. Secondary Firebase App + Auth instance (`getSecondaryAuth()`) so an ADMIN
 *    can provision Receptionist, Trainer, and Member Auth accounts without
 *    signing the Admin out of the primary `auth` session.
 * ============================================================================
 */

import { initializeApp, getApps, getApp } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js';
import { getAuth } from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';
import {
  initializeFirestore,
  getFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
} from 'https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js';

export const FIREBASE_SDK_VERSION = '11.6.0';

/**
 * Replace the placeholder values below with your Firebase Web App credentials
 * from Firebase Console -> Project Settings -> Your apps, OR inject them at
 * runtime via `window.__IRONPULSE_FIREBASE_CONFIG__` from a gitignored script
 * (e.g. `firebase/firebase-config.local.js`) so live keys are never committed.
 *
 * While `apiKey` remains "YOUR_API_KEY", IronPulse OS automatically runs
 * safely in Sandbox Demo Mode until you configure live Firebase credentials.
 */
const DEFAULT_FIREBASE_CONFIG = {
  apiKey: 'YOUR_API_KEY',
  authDomain: 'YOUR_PROJECT_ID.firebaseapp.com',
  projectId: 'YOUR_PROJECT_ID',
  storageBucket: 'YOUR_PROJECT_ID.firebasestorage.app',
  messagingSenderId: 'YOUR_MESSAGING_SENDER_ID',
  appId: 'YOUR_APP_ID',
};

const runtimeOverride =
  typeof globalThis !== 'undefined' &&
  globalThis.__IRONPULSE_FIREBASE_CONFIG__ &&
  typeof globalThis.__IRONPULSE_FIREBASE_CONFIG__ === 'object'
    ? globalThis.__IRONPULSE_FIREBASE_CONFIG__
    : {};

export const firebaseConfig = {
  ...DEFAULT_FIREBASE_CONFIG,
  ...runtimeOverride,
};

/**
 * Returns true when real Firebase credentials have been pasted into firebaseConfig.
 */
export function isFirebaseConfigured() {
  return Boolean(
    firebaseConfig.apiKey &&
    firebaseConfig.projectId &&
    !firebaseConfig.apiKey.startsWith('YOUR_') &&
    !firebaseConfig.projectId.startsWith('YOUR_')
  );
}

let app = null;
let auth = null;
let db = null;
let secondaryApp = null;
let secondaryAuth = null;

if (isFirebaseConfigured()) {
  app = getApps().length ? getApp() : initializeApp(firebaseConfig);
  auth = getAuth(app);

  // Enable IndexedDB offline persistence with multi-tab coordination.
  // Reads serve instantly from local cache when offline, and writes queue
  // automatically and sync when connectivity returns.
  try {
    db = initializeFirestore(app, {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
      }),
    });
  } catch (err) {
    // Fallback if Firestore was already initialized in this JS runtime
    console.warn('[IronPulse] Firestore cache init fallback:', err?.message || err);
    db = getFirestore(app);
  }
}

/**
 * Returns a secondary Firebase Auth instance bound to a named secondary App.
 * Calling `createUserWithEmailAndPassword(getSecondaryAuth(), email, pass)`
 * creates a new user account WITHOUT overwriting the currently logged-in Admin's
 * primary `auth.currentUser` session.
 */
export function getSecondaryAuth() {
  if (!isFirebaseConfigured()) {
    throw new Error('Firebase is not configured. Add your firebaseConfig credentials first.');
  }
  if (!secondaryApp) {
    const existing = getApps().find((a) => a.name === 'IronPulseSecondaryProvisioner');
    secondaryApp = existing || initializeApp(firebaseConfig, 'IronPulseSecondaryProvisioner');
  }
  if (!secondaryAuth) {
    secondaryAuth = getAuth(secondaryApp);
  }
  return secondaryAuth;
}

export { app, auth, db };

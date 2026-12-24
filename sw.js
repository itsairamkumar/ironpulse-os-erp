/**
 * IronPulse OS: Lightweight App-Shell Service Worker
 * ============================================================================
 * Caches static app-shell assets for instant PWA load & offline UI resilience.
 * STRICTLY BYPASSES Firebase Auth & Cloud Firestore API origins so the Firebase
 * SDK's built-in `persistentLocalCache` handles live sync & offline queues cleanly.
 * ============================================================================
 */

const CACHE_NAME = 'ironpulse-os-shell-v2';
const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './css/styles.css',
  './firebase/firebase-config.js',
  './js/featureFlags.js',
  './js/demo-data.js',
  './js/auth.js',
  './js/db.js',
  './js/app.js',
  './manifest.json',
];

const FIREBASE_BYPASS_HOSTS = [
  'firestore.googleapis.com',
  'identitytoolkit.googleapis.com',
  'securetoken.googleapis.com',
  'firebase.googleapis.com',
  'firebaseinstallations.googleapis.com',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL_ASSETS))
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Bypass all Firebase Auth / Firestore live sync endpoints
  if (FIREBASE_BYPASS_HOSTS.some((host) => url.hostname.includes(host))) {
    return;
  }

  // Network-first for HTML/JS/CSS app shell with cache fallback for offline support
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req))
    );
  }
});

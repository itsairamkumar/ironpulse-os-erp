/**
 * IronPulse OS: Central Modular Feature Flag Registry
 * ============================================================================
 * Every advanced module in IronPulse OS is gated by this registry and synced
 * live with Firestore `settings/features` (or in-memory Sandbox state).
 *
 * WHY THIS MATTERS FOR FIREBASE SPARK FREE TIER:
 * Each feature flag declares the exact `listenerKeys` and `routes` it owns.
 * When an owner toggles a module OFF (or switches from PRO -> STARTER), `db.js`
 * immediately calls `unsubscribe()` on that feature's Firestore `onSnapshot`
 * listeners, preventing unnecessary document reads.
 * ============================================================================
 */

export const TIER_PRESETS = {
  STARTER: {
    id: 'STARTER',
    label: 'Starter',
    tagline: 'Core Gym ERP & Billing',
    priceLabel: '₹0 / Spark Friendly',
    badgeClass: 'tier-badge--starter',
    flags: {
      rotatingQr: false,
      crowdMeter: false,
      churnRadar: false,
      smartBilling: false,
      equipmentQr: false,
      floorMode: false,
      supplementTab: false,
      opsLedger: false,
      multiBranch: false,
    },
  },
  GROWTH: {
    id: 'GROWTH',
    label: 'Growth',
    tagline: 'Retention, Anti-Fraud QR & Smart Billing',
    priceLabel: 'Most Popular',
    badgeClass: 'tier-badge--growth',
    flags: {
      rotatingQr: true,
      crowdMeter: false,
      churnRadar: true,
      smartBilling: true,
      equipmentQr: false,
      floorMode: false,
      supplementTab: false,
      opsLedger: true,
      multiBranch: false,
    },
  },
  PRO: {
    id: 'PRO',
    label: 'Pro OS',
    tagline: 'Full Flagship Cloud Gym OS',
    priceLabel: 'All 9 Modules',
    badgeClass: 'tier-badge--pro',
    flags: {
      rotatingQr: true,
      crowdMeter: true,
      churnRadar: true,
      smartBilling: true,
      equipmentQr: true,
      floorMode: true,
      supplementTab: true,
      opsLedger: true,
      multiBranch: true,
    },
  },
};

/**
 * Core ERP views are always ON and cannot be disabled.
 */
export const CORE_MODULES = [
  { id: 'dashboard', name: 'Dashboard', description: 'Live operational KPIs, expiries, revenue & daily pulse' },
  { id: 'members', name: 'Members & Passes', description: 'Admissions, renewals, profiles, locker & QR ID passes' },
  { id: 'attendance', name: 'Attendance Desk', description: 'Check-In / Check-Out log & member verification' },
  { id: 'billing', name: 'Plans & Fee Receipts', description: 'Membership plans, UPI QR checkout, 80mm/A5 receipts' },
  { id: 'enquiries', name: 'Enquiries & Trial CRM', description: 'Lead pipeline, trial scheduling & 1-click conversion' },
  { id: 'training', name: 'PT, Workouts & Measurements', description: 'PT logs, workout splits, diet notes & progress charts' },
  { id: 'classes', name: 'Group Classes', description: 'Batch schedules, capacity checks & member enrollment' },
  { id: 'equipment', name: 'Equipment Inventory', description: 'Asset registry, service intervals & condition tracking' },
  { id: 'expenses', name: 'Expenses & P&L', description: 'Operating costs, monthly net profit & CSV exports' },
  { id: 'admin', name: 'Users, RBAC & Audit Logs', description: 'Role management, audit trail & gym configuration' },
];

/**
 * All 9 toggleable feature modules with route, listener, and collection mappings.
 */
export const FEATURE_MODULES = [
  {
    key: 'rotatingQr',
    name: 'Anti-Screenshot Rotating QR Pass',
    shortName: 'Rotating QR',
    tier: 'GROWTH',
    category: 'Security & Access',
    description: '45-second rotating token written to qrTokens/{memberId} and validated against Firestore request.time to block shared screenshots.',
    routes: ['attendance', 'member-pass'],
    listenerKeys: ['qrTokens'],
    collections: ['qrTokens'],
  },
  {
    key: 'crowdMeter',
    name: 'Live Floor Crowd Meter & Zone Forecast',
    shortName: 'Crowd Meter',
    tier: 'PRO',
    category: 'Floor Intelligence',
    description: 'Real-time occupancy status (Quiet / Moderate / Rush Hour), workout zone tags, and 30-day hourly low-crowd SVG forecast.',
    routes: ['crowd'],
    listenerKeys: ['crowdMeter'],
    collections: ['attendance'],
  },
  {
    key: 'churnRadar',
    name: 'Auto Churn Early-Warning Radar',
    shortName: 'Churn Radar',
    tier: 'GROWTH',
    category: 'Retention',
    description: 'Detects active members with sudden attendance drops or >= 7 days absence and provides 1-click empathetic WhatsApp comeback templates.',
    routes: ['churn'],
    listenerKeys: ['churnRadar'],
    collections: ['members'],
  },
  {
    key: 'smartBilling',
    name: 'Smart Grace Pass, Vacation Pause & EMI',
    shortName: 'Smart Billing',
    tier: 'GROWTH',
    category: 'Revenue & Billing',
    description: 'Tracked 1 to 2 Grace Visits for newly expired members, 1-tap Vacation Pause banking remaining days, and Split UPI EMI schedules.',
    routes: ['billing', 'members', 'attendance'],
    listenerKeys: ['graceLogs'],
    collections: ['graceLogs'],
  },
  {
    key: 'equipmentQr',
    name: 'Machine QR Fault-Ticket System',
    shortName: 'Equipment QR',
    tier: 'PRO',
    category: 'Maintenance',
    description: 'Printable per-machine QR stickers for 10-second fault reporting, Admin maintenance tickets, and automatic Member Floor alerts.',
    routes: ['equipment'],
    listenerKeys: ['equipmentTickets'],
    collections: ['equipmentTickets'],
  },
  {
    key: 'floorMode',
    name: 'Live Floor Companion + Ping Trainer',
    shortName: 'Floor Mode',
    tier: 'PRO',
    category: 'Member Experience',
    description: 'Mobile workout logger with Rest Countdown Timer, auto-detected Epley e1RM PR badges, and live Need Spotter / Ping Trainer alerts.',
    routes: ['floor-mode', 'trainer-pings'],
    listenerKeys: ['workoutLogs', 'trainerPings'],
    collections: ['workoutLogs', 'trainerPings'],
  },
  {
    key: 'supplementTab',
    name: 'Supplement Micro-POS & Gym Tab (Khata)',
    shortName: 'Tab POS',
    tier: 'PRO',
    category: 'Ancillary Revenue',
    description: 'Quick counter POS for shakes & gear with Instant UPI/Cash or atomic Member Gym Tab (Khata) settled alongside renewals.',
    routes: ['shop'],
    listenerKeys: ['shopItems', 'tabOrders'],
    collections: ['shopItems', 'tabOrders'],
  },
  {
    key: 'opsLedger',
    name: 'Shift-Handover Log & Auto PT Commission',
    shortName: 'Ops & Commission',
    tier: 'GROWTH',
    category: 'Operations',
    description: 'Desk cash-drawer handover checklists (Opening Float, Variance, Notes) plus automatic per-trainer PT commission calculation & payouts.',
    routes: ['ops-ledger'],
    listenerKeys: ['shiftHandovers'],
    collections: ['shiftHandovers'],
  },
  {
    key: 'multiBranch',
    name: 'Multi-Branch Gym Switcher',
    shortName: 'Multi-Branch',
    tier: 'PRO',
    category: 'Enterprise',
    description: 'Top-bar branch filter (All Branches, BR-01 Main Arena, BR-02 Express Annex) tagging records by branchId for side-by-side comparison.',
    routes: ['settings'],
    listenerKeys: ['branches'],
    collections: ['branches'],
  },
];

export const FEATURE_MAP = Object.fromEntries(FEATURE_MODULES.map((m) => [m.key, m]));

export const DEFAULT_FEATURES = {
  tierPreset: 'PRO',
  ...TIER_PRESETS.PRO.flags,
};

/**
 * Returns all toggleable feature flag keys.
 */
export function getAllToggleableFlags() {
  return FEATURE_MODULES.map((m) => m.key);
}

/**
 * Checks whether a feature flag is enabled in the given features state object.
 */
export function isFeatureEnabled(flag, featuresState = DEFAULT_FEATURES) {
  if (!flag) return true;
  if (!featuresState) return Boolean(DEFAULT_FEATURES[flag]);
  return Boolean(featuresState[flag]);
}

/**
 * Returns a fresh features object for the requested preset (STARTER | GROWTH | PRO).
 */
export function applyTierPreset(tierName) {
  const preset = TIER_PRESETS[tierName] || TIER_PRESETS.PRO;
  return {
    tierPreset: preset.id,
    ...preset.flags,
  };
}

/**
 * Detects whether the current flag map matches STARTER, GROWTH, PRO, or CUSTOM.
 */
export function getActiveTierPreset(featuresState = DEFAULT_FEATURES) {
  const keys = getAllToggleableFlags();
  for (const preset of Object.values(TIER_PRESETS)) {
    const matches = keys.every((k) => Boolean(featuresState[k]) === Boolean(preset.flags[k]));
    if (matches) return preset.id;
  }
  return 'CUSTOM';
}

/**
 * Returns display metadata for the active plan tier badge.
 */
export function getTierBadgeMeta(tier) {
  if (TIER_PRESETS[tier]) {
    return {
      id: TIER_PRESETS[tier].id,
      label: TIER_PRESETS[tier].label,
      badgeClass: TIER_PRESETS[tier].badgeClass,
    };
  }
  return {
    id: 'CUSTOM',
    label: 'Custom Mix',
    badgeClass: 'tier-badge--custom',
  };
}

/**
 * Returns the Firestore listener keys owned by a specific feature flag.
 */
export function getListenerKeysForFlag(flag) {
  return FEATURE_MAP[flag]?.listenerKeys || [];
}

/**
 * Maps dedicated sidebar routes to the feature flag that gates them.
 * Routes not listed here are Core ERP routes (always enabled).
 */
export const ROUTE_FEATURE_GATE = {
  crowd: 'crowdMeter',
  churn: 'churnRadar',
  shop: 'supplementTab',
  'ops-ledger': 'opsLedger',
  'floor-mode': 'floorMode',
  'trainer-pings': 'floorMode',
};

export function isRouteEnabled(routeId, featuresState = DEFAULT_FEATURES) {
  const gate = ROUTE_FEATURE_GATE[routeId];
  if (!gate) return true;
  return isFeatureEnabled(gate, featuresState);
}

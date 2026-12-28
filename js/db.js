import {
  DEFAULT_CUTOFF_DAY,
  PROFILE_DB_PREFIX,
  PROFILE_DB_VERSION,
  REGISTRY_DB_NAME,
  REGISTRY_DB_VERSION,
  cloneDefaultCategories
} from './config.js';

const openConnections = new Map();

function wrapRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed.'));
  });
}

function wrapTransaction(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed.'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted.'));
  });
}

export function getProfileDbName(profileId) {
  return `${PROFILE_DB_PREFIX}${profileId}`;
}

function openDatabase(dbName, version, onUpgrade) {
  if (!('indexedDB' in window)) {
    return Promise.reject(new Error('IndexedDB is not supported in this browser.'));
  }

  if (openConnections.has(dbName)) {
    return openConnections.get(dbName);
  }

  const promise = new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, version);

    request.onupgradeneeded = (event) => {
      onUpgrade(request.result, request.transaction, event.oldVersion);
    };

    request.onsuccess = () => {
      const db = request.result;
      // Close gracefully if another tab upgrades or deletes this DB.
      db.onversionchange = () => {
        db.close();
        openConnections.delete(dbName);
      };
      resolve(db);
    };

    request.onerror = () => {
      openConnections.delete(dbName);
      reject(request.error || new Error(`Could not open database "${dbName}".`));
    };

    request.onblocked = () => {
      console.warn(`Database "${dbName}" is blocked by another open tab.`);
    };
  });

  openConnections.set(dbName, promise);
  return promise;
}

export async function closeDatabase(dbName) {
  if (!openConnections.has(dbName)) return;
  try {
    const db = await openConnections.get(dbName);
    db.close();
  } finally {
    openConnections.delete(dbName);
  }
}

export async function deleteDatabase(dbName) {
  await closeDatabase(dbName);
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(dbName);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error || new Error(`Could not delete "${dbName}".`));
    request.onblocked = () => reject(new Error('Close other tabs using this app and try deleting again.'));
  });
}

export function openRegistryDB() {
  return openDatabase(REGISTRY_DB_NAME, REGISTRY_DB_VERSION, (db) => {
    if (!db.objectStoreNames.contains('profiles')) {
      db.createObjectStore('profiles', { keyPath: 'id' });
    }
    if (!db.objectStoreNames.contains('meta')) {
      db.createObjectStore('meta', { keyPath: 'key' });
    }
  });
}

export function openProfileDB(profileId) {
  const dbName = getProfileDbName(profileId);
  return openDatabase(dbName, PROFILE_DB_VERSION, (db) => {
    if (!db.objectStoreNames.contains('settings')) {
      db.createObjectStore('settings', { keyPath: 'key' });
    }

    if (!db.objectStoreNames.contains('translators')) {
      const store = db.createObjectStore('translators', { keyPath: 'id' });
      store.createIndex('discordLower', 'discordLower', { unique: false });
      store.createIndex('status', 'status', { unique: false });
    }

    if (!db.objectStoreNames.contains('episodes')) {
      const store = db.createObjectStore('episodes', { keyPath: 'id' });
      store.createIndex('categoryId', 'categoryId', { unique: false });
      store.createIndex('assignedDate', 'assignedDate', { unique: false });
      store.createIndex('periodKey', 'periodKey', { unique: false });
      store.createIndex('categoryPeriod', ['categoryId', 'periodKey'], { unique: false });
    }

    if (!db.objectStoreNames.contains('assignments')) {
      const store = db.createObjectStore('assignments', { keyPath: 'id' });
      store.createIndex('episodeId', 'episodeId', { unique: false });
      store.createIndex('translatorId', 'translatorId', { unique: false });
      store.createIndex('periodKey', 'periodKey', { unique: false });
      store.createIndex('translatorPeriod', ['translatorId', 'periodKey'], { unique: false });
    }

    if (!db.objectStoreNames.contains('payrollPayments')) {
      const store = db.createObjectStore('payrollPayments', { keyPath: 'id' });
      store.createIndex('periodKey', 'periodKey', { unique: false });
      store.createIndex('translatorId', 'translatorId', { unique: false });
      store.createIndex('status', 'status', { unique: false });
    }

    if (!db.objectStoreNames.contains('payrollHistory')) {
      const store = db.createObjectStore('payrollHistory', { keyPath: 'periodKey' });
      store.createIndex('lockedAt', 'lockedAt', { unique: false });
    }
  });
}

export async function idbGet(db, storeName, key) {
  const tx = db.transaction(storeName, 'readonly');
  return wrapRequest(tx.objectStore(storeName).get(key));
}

export async function idbGetAll(db, storeName) {
  const tx = db.transaction(storeName, 'readonly');
  return wrapRequest(tx.objectStore(storeName).getAll());
}

export async function idbGetAllByIndex(db, storeName, indexName, queryValue) {
  const tx = db.transaction(storeName, 'readonly');
  return wrapRequest(tx.objectStore(storeName).index(indexName).getAll(queryValue));
}

export async function idbCount(db, storeName) {
  const tx = db.transaction(storeName, 'readonly');
  return wrapRequest(tx.objectStore(storeName).count());
}

export async function idbCountByIndex(db, storeName, indexName, queryValue) {
  const tx = db.transaction(storeName, 'readonly');
  return wrapRequest(tx.objectStore(storeName).index(indexName).count(queryValue));
}

export async function idbPut(db, storeName, value) {
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).put(value);
  await wrapTransaction(tx);
  return value;
}

export async function idbDelete(db, storeName, key) {
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).delete(key);
  await wrapTransaction(tx);
}

// Read first, then write missing defaults synchronously so no browser hits TransactionInactiveError.
export async function ensureDefaultSettings(db) {
  const defaults = {
    schemaVersion: PROFILE_DB_VERSION,
    cutoffDay: DEFAULT_CUTOFF_DAY,
    theme: 'dark',
    categories: cloneDefaultCategories()
  };

  const existingRows = await idbGetAll(db, 'settings');
  const existingKeys = new Set(existingRows.map((row) => row.key));
  const missingEntries = Object.entries(defaults).filter(([key]) => !existingKeys.has(key));

  if (missingEntries.length === 0) return;

  const tx = db.transaction('settings', 'readwrite');
  const store = tx.objectStore('settings');
  for (const [key, value] of missingEntries) {
    store.put({ key, value });
  }
  await wrapTransaction(tx);
}

export async function readProfileSettings(db) {
  await ensureDefaultSettings(db);
  const rows = await idbGetAll(db, 'settings');
  const map = {};
  for (const row of rows) {
    map[row.key] = row.value;
  }
  return {
    schemaVersion: map.schemaVersion ?? PROFILE_DB_VERSION,
    cutoffDay: Number(map.cutoffDay) || DEFAULT_CUTOFF_DAY,
    theme: map.theme === 'light' ? 'light' : 'dark',
    categories: Array.isArray(map.categories) && map.categories.length
      ? map.categories
      : cloneDefaultCategories()
  };
}

export async function saveSetting(db, key, value) {
  await idbPut(db, 'settings', { key, value });
}
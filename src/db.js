// IndexedDB Management Layer for Offline-Online Fertilizer Monitoring System
const DB_NAME = 'fms_offline_db';
const DB_VERSION = 1;

export const STORES = {
  FARMERS: 'farmers',
  DEALERS: 'dealers',
  TRANSACTIONS: 'transactions',
  CONTRIBUTORS: 'contributors',
  RAW_FARMERS: 'raw_farmers',
  SYNC_QUEUE: 'sync_queue',
  META: 'meta'
};

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not supported in this browser.'));
      return;
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;

      if (!db.objectStoreNames.contains(STORES.FARMERS)) {
        const s = db.createObjectStore(STORES.FARMERS, { keyPath: 'id' });
        s.createIndex('nid', 'nid', { unique: false });
        s.createIndex('mobile', 'mobile', { unique: false });
        s.createIndex('dealer_id', 'dealer_id', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.DEALERS)) {
        const s = db.createObjectStore(STORES.DEALERS, { keyPath: 'id' });
        s.createIndex('registration_number', 'registration_number', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.TRANSACTIONS)) {
        const s = db.createObjectStore(STORES.TRANSACTIONS, { keyPath: 'id' });
        s.createIndex('dealer_id', 'dealer_id', { unique: false });
        s.createIndex('transaction_date', 'transaction_date', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.CONTRIBUTORS)) {
        const s = db.createObjectStore(STORES.CONTRIBUTORS, { keyPath: 'id' });
        s.createIndex('username', 'username', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.RAW_FARMERS)) {
        const s = db.createObjectStore(STORES.RAW_FARMERS, { keyPath: 'id' });
        s.createIndex('nid', 'nid', { unique: false });
        s.createIndex('mobile', 'mobile', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.SYNC_QUEUE)) {
        const s = db.createObjectStore(STORES.SYNC_QUEUE, { keyPath: 'queue_id' });
        s.createIndex('status', 'status', { unique: false });
        s.createIndex('entity', 'entity', { unique: false });
        s.createIndex('created_at', 'created_at', { unique: false });
      }

      if (!db.objectStoreNames.contains(STORES.META)) {
        db.createObjectStore(STORES.META, { keyPath: 'key' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error('Failed to open IndexedDB'));
    };
  });

  return dbPromise;
}

function runTx(storeName, mode, operation) {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        let result;
        try {
          const req = operation(store, tx);
          if (req && typeof req === 'object' && 'onsuccess' in req) {
            req.onsuccess = () => {
              result = req.result;
            };
          }
        } catch (err) {
          reject(err);
          return;
        }
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
      })
  );
}

export async function initDB() {
  try {
    await openDB();
    return true;
  } catch (err) {
    console.warn('IndexedDB initialization notice:', err);
    return false;
  }
}

export async function getAll(storeName) {
  try {
    return (await runTx(storeName, 'readonly', (store) => store.getAll())) || [];
  } catch (err) {
    console.warn(`IDB getAll(${storeName}) error:`, err);
    return [];
  }
}

export async function getOne(storeName, key) {
  try {
    return await runTx(storeName, 'readonly', (store) => store.get(key));
  } catch {
    return null;
  }
}

export async function putOne(storeName, item) {
  try {
    await runTx(storeName, 'readwrite', (store) => store.put(item));
    return true;
  } catch (err) {
    console.warn(`IDB putOne(${storeName}) error:`, err);
    return false;
  }
}

export async function putMany(storeName, items = []) {
  if (!Array.isArray(items) || items.length === 0) return true;
  try {
    await runTx(storeName, 'readwrite', (store) => {
      items.forEach((item) => {
        if (item) store.put(item);
      });
    });
    return true;
  } catch (err) {
    console.warn(`IDB putMany(${storeName}) error:`, err);
    return false;
  }
}

export async function deleteOne(storeName, key) {
  try {
    await runTx(storeName, 'readwrite', (store) => store.delete(key));
    return true;
  } catch {
    return false;
  }
}

export async function clearStore(storeName) {
  try {
    await runTx(storeName, 'readwrite', (store) => store.clear());
    return true;
  } catch {
    return false;
  }
}

/**
 * Replaces server-synced rows in a store while strictly preserving
 * any local unsynced ('pending' or 'error') records created offline.
 */
export async function replaceSyncedRecords(storeName, serverRecords = [], preservePredicate = null) {
  try {
    const existing = await getAll(storeName);
    const serverIds = new Set(serverRecords.map((r) => r.id));

    const localUnsynced = existing.filter((item) => {
      const isUnsynced = item._sync_status === 'pending' || item._sync_status === 'error';
      if (isUnsynced && !serverIds.has(item.id)) return true;
      if (preservePredicate && preservePredicate(item) && !serverIds.has(item.id)) return true;
      return false;
    });

    await runTx(storeName, 'readwrite', (store) => {
      store.clear();
      serverRecords.forEach((rec) => {
        store.put({ ...rec, _sync_status: 'synced' });
      });
      localUnsynced.forEach((rec) => {
        store.put(rec);
      });
    });
    return true;
  } catch (err) {
    console.warn(`IDB replaceSyncedRecords(${storeName}) error:`, err);
    return false;
  }
}

/**
 * Clears cached server data to free space or refresh cleanly,
 * while NEVER deleting pending/failed offline records in sync_queue.
 */
export async function clearReadCacheSafe() {
  const storesToPrune = [STORES.FARMERS, STORES.DEALERS, STORES.TRANSACTIONS, STORES.CONTRIBUTORS];
  for (const storeName of storesToPrune) {
    const existing = await getAll(storeName);
    const unsynced = existing.filter((item) => item._sync_status === 'pending' || item._sync_status === 'error');
    await runTx(storeName, 'readwrite', (store) => {
      store.clear();
      unsynced.forEach((item) => store.put(item));
    });
  }
  await clearStore(STORES.RAW_FARMERS);
  return true;
}

export async function getMeta(key, defaultValue = null) {
  const row = await getOne(STORES.META, key);
  return row ? row.value : defaultValue;
}

export async function setMeta(key, value) {
  return putOne(STORES.META, { key, value, updated_at: new Date().toISOString() });
}

export async function searchRawFarmersLocal(query) {
  const clean = (query || '').trim();
  if (!clean) return null;
  const digits = clean.replace(/\D/g, '');
  const all = await getAll(STORES.RAW_FARMERS);
  return (
    all.find(
      (rf) =>
        (rf.nid && String(rf.nid).trim() === clean) ||
        (rf.mobile && String(rf.mobile).trim() === clean) ||
        (digits && rf.nid && String(rf.nid).replace(/\D/g, '') === digits) ||
        (digits && rf.mobile && String(rf.mobile).replace(/\D/g, '') === digits)
    ) || null
  );
}

export async function getStorageStats() {
  const [farmers, dealers, transactions, contributors, rawFarmers, queue] = await Promise.all([
    getAll(STORES.FARMERS),
    getAll(STORES.DEALERS),
    getAll(STORES.TRANSACTIONS),
    getAll(STORES.CONTRIBUTORS),
    getAll(STORES.RAW_FARMERS),
    getAll(STORES.SYNC_QUEUE)
  ]);

  let usageBytes = null;
  let quotaBytes = null;
  if (navigator.storage && navigator.storage.estimate) {
    try {
      const est = await navigator.storage.estimate();
      usageBytes = est.usage ?? null;
      quotaBytes = est.quota ?? null;
    } catch {
      // Ignore estimate errors
    }
  }

  return {
    counts: {
      farmers: farmers.length,
      dealers: dealers.length,
      transactions: transactions.length,
      contributors: contributors.length,
      rawFarmers: rawFarmers.length,
      pendingQueue: queue.filter((q) => q.status === 'pending' || q.status === 'syncing').length,
      errorQueue: queue.filter((q) => q.status === 'error').length
    },
    usageBytes,
    quotaBytes
  };
}

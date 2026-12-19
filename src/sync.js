// Supabase Auto-Sync Engine & Sync Status Manager
import { STORES, getAll, putOne, deleteOne, getMeta, setMeta } from './db.js';

const ENTITY_PRIORITY = {
  dealers: 1,
  farmers: 2,
  transactions: 3,
  contributors: 4
};

const STORE_BY_ENTITY = {
  farmers: STORES.FARMERS,
  dealers: STORES.DEALERS,
  transactions: STORES.TRANSACTIONS,
  contributors: STORES.CONTRIBUTORS
};

export function generateUUID() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function isNetworkError(err) {
  if (!navigator.onLine) return true;
  if (!err) return false;
  const msg = String(err.message || err.details || err || '').toLowerCase();
  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('load failed') ||
    msg.includes('err_internet_disconnected') ||
    msg.includes('fetch') ||
    msg.includes('timeout') ||
    msg.includes('connection')
  );
}

function formatFriendlySyncError(entity, err) {
  const msg = String(err?.message || err || 'Unknown sync error');
  const lower = msg.toLowerCase();
  if (entity === 'farmers') {
    if (lower.includes('nid')) return 'Duplicate NID: a farmer with this NID already exists in Supabase.';
    if (lower.includes('mobile')) return 'Duplicate Mobile: a farmer with this mobile already exists in Supabase.';
  }
  if (entity === 'dealers' && lower.includes('registration_number')) {
    return 'Duplicate Registration Number: a dealer with this registration already exists.';
  }
  if (entity === 'contributors' && lower.includes('username')) {
    return 'Duplicate Username: a contributor with this username already exists.';
  }
  return msg;
}

function stripLocalFields(payload) {
  const clean = { ...payload };
  delete clean._sync_status;
  delete clean._sync_error;
  delete clean._offline_created_at;
  return clean;
}

async function insertRemoteRecord(supabase, entity, payload) {
  const cleanPayload = stripLocalFields(payload);

  if (entity === 'transactions') {
    let insertPayload = { ...cleanPayload };
    const farmerId = insertPayload.customer_id ?? insertPayload.farmer_id ?? null;
    delete insertPayload.farmer_id;

    let res = await supabase.from('transactions').insert([insertPayload]).select().maybeSingle();
    if (res.error) {
      if (res.error.message && res.error.message.includes('customer_id')) {
        delete insertPayload.customer_id;
        insertPayload.farmer_id = farmerId;
        res = await supabase.from('transactions').insert([insertPayload]).select().maybeSingle();
      }
      if (res.error) {
        const resAlt = await supabase.from('Transaction').insert([insertPayload]).select().maybeSingle();
        if (!resAlt.error) return resAlt.data || cleanPayload;
        throw res.error;
      }
    }
    return res.data || cleanPayload;
  }

  const { data, error } = await supabase.from(entity).insert([cleanPayload]).select().single();
  if (error) throw error;
  return data;
}

export function createSyncEngine({ supabase, isSupabaseConfigured, onStatusChange, onDataSynced }) {
  const state = {
    online: typeof navigator !== 'undefined' ? navigator.onLine : true,
    syncing: false,
    autoSync: true,
    lastSyncedAt: null,
    queue: [],
    pendingCount: 0,
    errorCount: 0
  };

  let syncIntervalId = null;

  function recomputeQueueCounts() {
    state.pendingCount = state.queue.filter((q) => q.status === 'pending' || q.status === 'syncing').length;
    state.errorCount = state.queue.filter((q) => q.status === 'error').length;
  }

  function emit() {
    recomputeQueueCounts();
    if (typeof onStatusChange === 'function') {
      onStatusChange({
        ...state,
        queue: [...state.queue]
      });
    }
  }

  async function reloadQueue() {
    const items = await getAll(STORES.SYNC_QUEUE);
    items.sort((a, b) => {
      const pa = ENTITY_PRIORITY[a.entity] || 99;
      const pb = ENTITY_PRIORITY[b.entity] || 99;
      if (pa !== pb) return pa - pb;
      return String(a.created_at || '').localeCompare(String(b.created_at || ''));
    });
    state.queue = items;
    emit();
  }

  async function markRecordSyncState(entity, id, syncStatus, syncError = null) {
    const storeName = STORE_BY_ENTITY[entity];
    if (!storeName || !id) return;
    const all = await getAll(storeName);
    const existing = all.find((r) => r.id === id);
    if (existing) {
      await putOne(storeName, {
        ...existing,
        _sync_status: syncStatus,
        _sync_error: syncError
      });
    }
  }

  async function enqueue(entity, payload, summary) {
    const recordId = payload.id || generateUUID();
    const recordWithId = {
      ...payload,
      id: recordId,
      created_at: payload.created_at || new Date().toISOString()
    };

    const queueItem = {
      queue_id: `q-${generateUUID()}`,
      entity,
      operation: 'INSERT',
      record_id: recordId,
      payload: stripLocalFields(recordWithId),
      summary: summary || `${entity} (${recordId.slice(0, 8)})`,
      created_at: new Date().toISOString(),
      status: 'pending',
      retries: 0,
      last_error: null,
      last_attempt_at: null
    };

    const storeName = STORE_BY_ENTITY[entity];
    if (storeName) {
      await putOne(storeName, {
        ...recordWithId,
        _sync_status: 'pending',
        _offline_created_at: queueItem.created_at
      });
    }

    await putOne(STORES.SYNC_QUEUE, queueItem);
    await reloadQueue();
    return { queueItem, localRecord: { ...recordWithId, _sync_status: 'pending' } };
  }

  /**
   * Saves a new entity offline-first:
   * - Always assigns a deterministic client UUID
   * - Attempts immediate Supabase insert if online
   * - Automatically queues in IndexedDB sync_queue if offline or if network drops mid-save
   * - Surfaces server validation errors (like duplicate NID) immediately when online
   */
  async function saveEntity({ entity, payload, summary }) {
    const id = payload.id || generateUUID();
    const fullPayload = {
      ...payload,
      id,
      created_at: payload.created_at || new Date().toISOString()
    };

    // Offline or Supabase not configured -> queue directly into IndexedDB
    if (!isSupabaseConfigured || !navigator.onLine) {
      const { localRecord } = await enqueue(entity, fullPayload, summary);
      return { mode: 'offline_queued', data: localRecord };
    }

    // Online attempt
    try {
      const saved = await insertRemoteRecord(supabase, entity, fullPayload);
      const storeName = STORE_BY_ENTITY[entity];
      const syncedRecord = { ...fullPayload, ...saved, _sync_status: 'synced' };
      if (storeName) {
        await putOne(storeName, syncedRecord);
      }
      state.lastSyncedAt = new Date().toISOString();
      await setMeta('last_synced_at', state.lastSyncedAt);
      emit();
      return { mode: 'online', data: syncedRecord };
    } catch (err) {
      if (isNetworkError(err)) {
        const { localRecord } = await enqueue(entity, fullPayload, summary);
        state.online = false;
        emit();
        return { mode: 'offline_queued', data: localRecord };
      }
      // Validation / database constraint error while online: do not queue invalid record
      throw new Error(formatFriendlySyncError(entity, err));
    }
  }

  async function syncPendingQueue({ includeErrors = false, manual = false } = {}) {
    if (state.syncing) return { synced: 0, failed: 0, skipped: true };
    if (!isSupabaseConfigured || !navigator.onLine) {
      state.online = navigator.onLine;
      emit();
      return { synced: 0, failed: 0, offline: true };
    }

    await reloadQueue();
    const candidates = state.queue.filter((item) =>
      includeErrors ? item.status === 'pending' || item.status === 'error' : item.status === 'pending'
    );

    if (candidates.length === 0) {
      if (manual) {
        state.lastSyncedAt = new Date().toISOString();
        await setMeta('last_synced_at', state.lastSyncedAt);
      }
      emit();
      return { synced: 0, failed: 0 };
    }

    state.syncing = true;
    emit();

    let syncedCount = 0;
    let failedCount = 0;

    for (const item of candidates) {
      if (!navigator.onLine) {
        state.online = false;
        break;
      }

      const workingItem = {
        ...item,
        status: 'syncing',
        last_attempt_at: new Date().toISOString()
      };
      await putOne(STORES.SYNC_QUEUE, workingItem);
      await reloadQueue();

      try {
        const saved = await insertRemoteRecord(supabase, item.entity, item.payload);
        // Success -> remove from sync_queue & mark local store item as synced
        await deleteOne(STORES.SYNC_QUEUE, item.queue_id);
        const storeName = STORE_BY_ENTITY[item.entity];
        if (storeName) {
          await putOne(storeName, { ...item.payload, ...saved, _sync_status: 'synced', _sync_error: null });
        }
        syncedCount += 1;
      } catch (err) {
        const msg = String(err?.message || err || '');
        // Idempotent handling: if primary key UUID already exists on server, treat as already synced
        if (msg.toLowerCase().includes('duplicate key') && msg.toLowerCase().includes('pkey')) {
          await deleteOne(STORES.SYNC_QUEUE, item.queue_id);
          await markRecordSyncState(item.entity, item.record_id, 'synced', null);
          syncedCount += 1;
          continue;
        }

        if (isNetworkError(err)) {
          await putOne(STORES.SYNC_QUEUE, {
            ...workingItem,
            status: 'pending',
            retries: (item.retries || 0) + 1,
            last_error: 'Waiting for internet connection'
          });
          state.online = false;
          break;
        }

        const friendly = formatFriendlySyncError(item.entity, err);
        await putOne(STORES.SYNC_QUEUE, {
          ...workingItem,
          status: 'error',
          retries: (item.retries || 0) + 1,
          last_error: friendly
        });
        await markRecordSyncState(item.entity, item.record_id, 'error', friendly);
        failedCount += 1;
      }
    }

    if (syncedCount > 0 || manual) {
      state.lastSyncedAt = new Date().toISOString();
      await setMeta('last_synced_at', state.lastSyncedAt);
    }

    state.syncing = false;
    await reloadQueue();

    if (syncedCount > 0 && typeof onDataSynced === 'function') {
      await onDataSynced({ syncedCount, failedCount });
    }

    return { synced: syncedCount, failed: failedCount };
  }

  async function retryItem(queueId) {
    const all = await getAll(STORES.SYNC_QUEUE);
    const item = all.find((q) => q.queue_id === queueId);
    if (!item) return { synced: 0, failed: 0 };
    await putOne(STORES.SYNC_QUEUE, { ...item, status: 'pending', last_error: null });
    await reloadQueue();
    return syncPendingQueue({ includeErrors: false, manual: true });
  }

  async function discardItem(queueId) {
    const all = await getAll(STORES.SYNC_QUEUE);
    const item = all.find((q) => q.queue_id === queueId);
    if (item) {
      await deleteOne(STORES.SYNC_QUEUE, queueId);
      const storeName = STORE_BY_ENTITY[item.entity];
      if (storeName && item.record_id) {
        await deleteOne(storeName, item.record_id);
      }
    }
    await reloadQueue();
    if (typeof onDataSynced === 'function') {
      await onDataSynced({ syncedCount: 0, failedCount: 0, discarded: true });
    }
  }

  async function setAutoSync(enabled) {
    state.autoSync = Boolean(enabled);
    await setMeta('auto_sync_enabled', state.autoSync);
    emit();
    if (state.autoSync && state.online && state.pendingCount > 0) {
      syncPendingQueue();
    }
  }

  async function setLastSyncedNow() {
    state.lastSyncedAt = new Date().toISOString();
    await setMeta('last_synced_at', state.lastSyncedAt);
    emit();
  }

  async function exportQueueBackup() {
    const queue = await getAll(STORES.SYNC_QUEUE);
    const blob = new Blob([JSON.stringify(queue, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `FMS_Offline_Queue_Backup_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function init() {
    const savedAuto = await getMeta('auto_sync_enabled', true);
    state.autoSync = savedAuto !== false;
    state.lastSyncedAt = await getMeta('last_synced_at', null);
    state.online = typeof navigator !== 'undefined' ? navigator.onLine : true;

    await reloadQueue();

    window.addEventListener('online', async () => {
      state.online = true;
      emit();
      if (state.autoSync) {
        await syncPendingQueue();
        if (typeof onDataSynced === 'function') {
          await onDataSynced({ reconnected: true });
        }
      }
    });

    window.addEventListener('offline', () => {
      state.online = false;
      emit();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && navigator.onLine && state.autoSync && state.pendingCount > 0) {
        syncPendingQueue();
      }
    });

    if (syncIntervalId) clearInterval(syncIntervalId);
    syncIntervalId = setInterval(() => {
      if (navigator.onLine && state.autoSync && !state.syncing && state.pendingCount > 0) {
        syncPendingQueue();
      }
    }, 30000);

    if (state.online && state.autoSync && state.pendingCount > 0) {
      setTimeout(() => syncPendingQueue(), 1200);
    }
  }

  return {
    init,
    getState: () => ({ ...state, queue: [...state.queue] }),
    reloadQueue,
    saveEntity,
    syncPendingQueue,
    retryItem,
    discardItem,
    setAutoSync,
    setLastSyncedNow,
    exportQueueBackup
  };
}

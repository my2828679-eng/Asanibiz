/**
 * Native IndexedDB Offline Persistence & Sync Queue Engine for AsaniBiz.
 * Stores business profile, products, customers, suppliers, invoices, purchases,
 * expenses, khata transactions, audit logs, persistent sync queue, and sync conflicts.
 * Automatically migrates existing localStorage data once on first run without data loss.
 */

import {
  AuditLog,
  BusinessProfile,
  Customer,
  Expense,
  Invoice,
  KhataTransaction,
  Product,
  Purchase,
  Supplier,
} from '../types';
import { apiFetch, ensureBusinessSession } from './apiClient';

const IDB_NAME = 'asanibiz_offline_db_v1';
const IDB_VERSION = 1;

export type SyncOperationType =
  | 'profile'
  | 'product'
  | 'product_update'
  | 'stock_adjust'
  | 'customer'
  | 'supplier'
  | 'sale'
  | 'purchase'
  | 'expense'
  | 'customer_payment'
  | 'supplier_khata';

export interface SyncQueueItem {
  id: string;
  idempotencyKey: string;
  type: SyncOperationType;
  payload: Record<string, any>;
  createdAt: string;
  retryCount: number;
  lastError?: string;
}

export interface SyncConflictItem {
  id: string;
  itemType: SyncOperationType;
  payload: Record<string, any>;
  reason: string;
  statusCode: number;
  createdAt: string;
}

export interface SyncStatusSummary {
  pendingCount: number;
  conflictCount: number;
  isSyncing: boolean;
  lastSyncedAt: string | null;
  queueItems: SyncQueueItem[];
  conflicts: SyncConflictItem[];
}

export const STORE_NAMES = {
  PROFILE: 'business_profile',
  PRODUCTS: 'products',
  CUSTOMERS: 'customers',
  SUPPLIERS: 'suppliers',
  INVOICES: 'invoices',
  EXPENSES: 'expenses',
  PURCHASES: 'purchases',
  KHATA: 'khata_transactions',
  AUDIT: 'audit_logs',
  SYNC_QUEUE: 'sync_queue',
  SYNC_CONFLICTS: 'sync_conflicts',
  META: 'meta',
} as const;

type SyncListener = (status: SyncStatusSummary) => void;
const syncListeners = new Set<SyncListener>();
let isCurrentlySyncing = false;
let lastSyncedTimestamp: string | null = null;
let cachedDbPromise: Promise<IDBDatabase | null> | null = null;

export function subscribeSyncStatus(listener: SyncListener): () => void {
  syncListeners.add(listener);
  return () => {
    syncListeners.delete(listener);
  };
}

function openOfflineDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (cachedDbPromise) return cachedDbPromise;

  cachedDbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        const stores: Array<{ name: string; keyPath: string }> = [
          { name: STORE_NAMES.PROFILE, keyPath: 'id' },
          { name: STORE_NAMES.PRODUCTS, keyPath: 'id' },
          { name: STORE_NAMES.CUSTOMERS, keyPath: 'id' },
          { name: STORE_NAMES.SUPPLIERS, keyPath: 'id' },
          { name: STORE_NAMES.INVOICES, keyPath: 'id' },
          { name: STORE_NAMES.EXPENSES, keyPath: 'id' },
          { name: STORE_NAMES.PURCHASES, keyPath: 'id' },
          { name: STORE_NAMES.KHATA, keyPath: 'id' },
          { name: STORE_NAMES.AUDIT, keyPath: 'id' },
          { name: STORE_NAMES.SYNC_QUEUE, keyPath: 'id' },
          { name: STORE_NAMES.SYNC_CONFLICTS, keyPath: 'id' },
          { name: STORE_NAMES.META, keyPath: 'key' },
        ];
        for (const s of stores) {
          if (!db.objectStoreNames.contains(s.name)) {
            db.createObjectStore(s.name, { keyPath: s.keyPath });
          }
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => {
        cachedDbPromise = null;
        resolve(null);
      };
    } catch {
      cachedDbPromise = null;
      resolve(null);
    }
  });

  return cachedDbPromise;
}

async function idbGetAll<T>(storeName: string): Promise<T[]> {
  const db = await openOfflineDb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.getAll();
      req.onsuccess = () => resolve((req.result as T[]) || []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

async function idbGet<T>(storeName: string, key: string): Promise<T | null> {
  const db = await openOfflineDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.get(key);
      req.onsuccess = () => resolve((req.result as T) || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPut<T>(storeName: string, record: T): Promise<void> {
  const db = await openOfflineDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbDelete(storeName: string, key: string): Promise<void> {
  const db = await openOfflineDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function idbReplaceAll<T>(storeName: string, records: T[]): Promise<void> {
  const db = await openOfflineDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      store.clear();
      for (const item of records) {
        if (item && typeof item === 'object') {
          store.put(item);
        }
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

function safeParseLs<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export async function migrateLocalStorageToIndexedDbIfNeeded(): Promise<void> {
  const db = await openOfflineDb();
  if (!db) return;

  const flag = await idbGet<{ key: string; value: any }>(STORE_NAMES.META, 'idb_migrated_v1');
  if (flag?.value === true) return;

  const profile = safeParseLs<BusinessProfile | null>('asanibiz_profile', null);
  const products = safeParseLs<Product[]>('asanibiz_products', []);
  const invoices = safeParseLs<Invoice[]>('asanibiz_invoices', []);
  const customers = safeParseLs<Customer[]>('asanibiz_customers', []);
  const suppliers = safeParseLs<Supplier[]>('asanibiz_suppliers', []);
  const khata = safeParseLs<KhataTransaction[]>('asanibiz_khata', []);
  const expenses = safeParseLs<Expense[]>('asanibiz_expenses', []);
  const purchases = safeParseLs<Purchase[]>('asanibiz_purchases', []);
  const audit = safeParseLs<AuditLog[]>('asanibiz_audit', []);

  if (profile) await idbPut(STORE_NAMES.PROFILE, profile);
  if (products.length) await idbReplaceAll(STORE_NAMES.PRODUCTS, products);
  if (invoices.length) await idbReplaceAll(STORE_NAMES.INVOICES, invoices);
  if (customers.length) await idbReplaceAll(STORE_NAMES.CUSTOMERS, customers);
  if (suppliers.length) await idbReplaceAll(STORE_NAMES.SUPPLIERS, suppliers);
  if (khata.length) await idbReplaceAll(STORE_NAMES.KHATA, khata);
  if (expenses.length) await idbReplaceAll(STORE_NAMES.EXPENSES, expenses);
  if (purchases.length) await idbReplaceAll(STORE_NAMES.PURCHASES, purchases);
  if (audit.length) await idbReplaceAll(STORE_NAMES.AUDIT, audit);

  await idbPut(STORE_NAMES.META, {
    key: 'idb_migrated_v1',
    value: true,
    migratedAt: new Date().toISOString(),
  });
}

export async function loadAllStateFromIndexedDb(): Promise<{
  profile: BusinessProfile | null;
  products: Product[];
  invoices: Invoice[];
  customers: Customer[];
  suppliers: Supplier[];
  khataTransactions: KhataTransaction[];
  expenses: Expense[];
  purchases: Purchase[];
  auditLogs: AuditLog[];
} | null> {
  const db = await openOfflineDb();
  if (!db) return null;
  await migrateLocalStorageToIndexedDbIfNeeded();

  const [profiles, products, invoices, customers, suppliers, khataTransactions, expenses, purchases, auditLogs] =
    await Promise.all([
      idbGetAll<BusinessProfile>(STORE_NAMES.PROFILE),
      idbGetAll<Product>(STORE_NAMES.PRODUCTS),
      idbGetAll<Invoice>(STORE_NAMES.INVOICES),
      idbGetAll<Customer>(STORE_NAMES.CUSTOMERS),
      idbGetAll<Supplier>(STORE_NAMES.SUPPLIERS),
      idbGetAll<KhataTransaction>(STORE_NAMES.KHATA),
      idbGetAll<Expense>(STORE_NAMES.EXPENSES),
      idbGetAll<Purchase>(STORE_NAMES.PURCHASES),
      idbGetAll<AuditLog>(STORE_NAMES.AUDIT),
    ]);

  const sortDescByCreated = <T extends { createdAt?: string; date?: string; timestamp?: string }>(arr: T[]) =>
    [...arr].sort((a, b) =>
      String(b.createdAt || b.date || b.timestamp || '').localeCompare(String(a.createdAt || a.date || a.timestamp || ''))
    );

  return {
    profile: profiles[0] || null,
    products: sortDescByCreated(products),
    invoices: sortDescByCreated(invoices),
    customers: sortDescByCreated(customers),
    suppliers: sortDescByCreated(suppliers),
    khataTransactions: sortDescByCreated(khataTransactions),
    expenses: sortDescByCreated(expenses),
    purchases: sortDescByCreated(purchases),
    auditLogs: sortDescByCreated(auditLogs),
  };
}

export async function saveProfileToIndexedDb(profile: BusinessProfile): Promise<void> {
  await idbPut(STORE_NAMES.PROFILE, profile);
}

export async function saveCollectionToIndexedDb<T>(storeName: string, items: T[]): Promise<void> {
  await idbReplaceAll(storeName, items);
}

export async function getSyncStatusSummary(): Promise<SyncStatusSummary> {
  const [queueItems, conflicts, lastMeta] = await Promise.all([
    idbGetAll<SyncQueueItem>(STORE_NAMES.SYNC_QUEUE),
    idbGetAll<SyncConflictItem>(STORE_NAMES.SYNC_CONFLICTS),
    idbGet<{ key: string; value: string }>(STORE_NAMES.META, 'last_synced_at'),
  ]);
  const sortedQueue = [...queueItems].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return {
    pendingCount: sortedQueue.length,
    conflictCount: conflicts.length,
    isSyncing: isCurrentlySyncing,
    lastSyncedAt: lastMeta?.value || lastSyncedTimestamp,
    queueItems: sortedQueue,
    conflicts,
  };
}

async function emitSyncStatus(): Promise<SyncStatusSummary> {
  const summary = await getSyncStatusSummary();
  for (const fn of syncListeners) {
    try {
      fn(summary);
    } catch {
      // ignore listener errors
    }
  }
  return summary;
}

export async function enqueueSyncOperation(
  type: SyncOperationType,
  payload: Record<string, any>,
  customId?: string
): Promise<SyncQueueItem> {
  const id = customId || `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const item: SyncQueueItem = {
    id,
    idempotencyKey: `idem_${type}_${id}`,
    type,
    payload,
    createdAt: new Date().toISOString(),
    retryCount: 0,
  };
  await idbPut(STORE_NAMES.SYNC_QUEUE, item);
  await emitSyncStatus();
  return item;
}

export async function resolveSyncConflict(
  conflictId: string,
  action: 'retry' | 'discard'
): Promise<SyncStatusSummary> {
  const conflict = await idbGet<SyncConflictItem>(STORE_NAMES.SYNC_CONFLICTS, conflictId);
  if (conflict) {
    await idbDelete(STORE_NAMES.SYNC_CONFLICTS, conflictId);
    if (action === 'retry') {
      await enqueueSyncOperation(conflict.itemType, conflict.payload);
    }
  }
  return emitSyncStatus();
}

async function moveQueueItemToConflict(item: SyncQueueItem, reason: string, statusCode: number) {
  await idbDelete(STORE_NAMES.SYNC_QUEUE, item.id);
  const conflict: SyncConflictItem = {
    id: `conf_${item.id}`,
    itemType: item.type,
    payload: item.payload,
    reason,
    statusCode,
    createdAt: new Date().toISOString(),
  };
  await idbPut(STORE_NAMES.SYNC_CONFLICTS, conflict);
}

const BATCH_SYNC_TYPES = new Set<SyncOperationType>(['sale', 'expense', 'customer_payment']);

export async function flushSyncQueue(
  businessId: string,
  profileHint?: {
    name?: string;
    ownerName?: string;
    phone?: string;
    businessType?: string;
    preferredLanguage?: string;
  }
): Promise<SyncStatusSummary> {
  if (isCurrentlySyncing) {
    return getSyncStatusSummary();
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return getSyncStatusSummary();
  }

  isCurrentlySyncing = true;
  await emitSyncStatus();

  try {
    const sess = await ensureBusinessSession({
      businessId,
      ...profileHint,
    });
    if (!sess.ok) {
      return await emitSyncStatus();
    }

    const queue = (await idbGetAll<SyncQueueItem>(STORE_NAMES.SYNC_QUEUE)).sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt)
    );
    if (queue.length === 0) {
      return await emitSyncStatus();
    }

    // 1) Process entity creation/updates sequentially first so foreign keys (products/customers/suppliers) exist before sales/purchases
    const entityFirstTypes: SyncOperationType[] = [
      'profile',
      'customer',
      'supplier',
      'product',
      'product_update',
      'stock_adjust',
      'purchase',
      'supplier_khata',
    ];
    for (const item of queue) {
      if (!entityFirstTypes.includes(item.type)) continue;
      try {
        let url = '';
        let method: 'POST' | 'PUT' = 'POST';
        let bodyObj: Record<string, any> = item.payload;

        if (item.type === 'profile') {
          url = '/api/business/profile';
          method = 'PUT';
        } else if (item.type === 'customer') {
          url = '/api/customers';
        } else if (item.type === 'supplier') {
          url = '/api/suppliers';
        } else if (item.type === 'product') {
          url = '/api/products';
        } else if (item.type === 'product_update') {
          url = `/api/products/${encodeURIComponent(item.payload.id)}`;
          method = 'PUT';
          bodyObj = item.payload.updates || item.payload;
        } else if (item.type === 'stock_adjust') {
          url = `/api/products/${encodeURIComponent(item.payload.id)}/stock`;
          bodyObj = {
            delta: item.payload.delta,
            reason: item.payload.reason,
          };
        } else if (item.type === 'purchase') {
          url = '/api/purchases';
        } else if (item.type === 'supplier_khata') {
          url = '/api/financial/supplier-payment';
        }

        const res = await apiFetch(url, {
          method,
          businessId,
          profileHint,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bodyObj),
        });

        if (res.ok) {
          await idbDelete(STORE_NAMES.SYNC_QUEUE, item.id);
        } else if (res.status === 401) {
          // PIN required or session expired; pause sync without discarding item
          break;
        } else if (res.status === 409 || res.status === 400 || res.status === 404) {
          const errJson = await res.json().catch(() => ({}));
          await moveQueueItemToConflict(
            item,
            errJson.error || `Server rejected with status ${res.status}`,
            res.status
          );
        } else {
          item.retryCount += 1;
          item.lastError = `HTTP ${res.status}`;
          await idbPut(STORE_NAMES.SYNC_QUEUE, item);
        }
      } catch (err: any) {
        item.retryCount += 1;
        item.lastError = err?.message || 'Network error';
        await idbPut(STORE_NAMES.SYNC_QUEUE, item);
      }
    }

    // 2) Send remaining batch-compatible items via /api/sync/batch
    const remaining = (await idbGetAll<SyncQueueItem>(STORE_NAMES.SYNC_QUEUE))
      .filter((it) => BATCH_SYNC_TYPES.has(it.type))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    if (remaining.length > 0) {
      const batchRes = await apiFetch('/api/sync/batch', {
        method: 'POST',
        businessId,
        profileHint,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: remaining.slice(0, 50).map((it) => ({
            id: it.id,
            type: it.type,
            payload: it.payload,
            idempotencyKey: it.idempotencyKey,
          })),
        }),
      });

      if (batchRes.ok) {
        const result = await batchRes.json().catch(() => ({}));
        const errorList: string[] = Array.isArray(result.errors) ? result.errors : [];
        const failedIds = new Set<string>();
        for (const errMsg of errorList) {
          const match = /^Item\s+([^\s:]+)/.exec(errMsg);
          if (match) failedIds.add(match[1]);
        }

        for (const it of remaining.slice(0, 50)) {
          if (!failedIds.has(it.id)) {
            await idbDelete(STORE_NAMES.SYNC_QUEUE, it.id);
          } else {
            const matchedReason =
              errorList.find((e) => e.startsWith(`Item ${it.id}`)) || 'Batch sync conflict';
            if (it.retryCount >= 2) {
              await moveQueueItemToConflict(it, matchedReason, 409);
            } else {
              it.retryCount += 1;
              it.lastError = matchedReason;
              await idbPut(STORE_NAMES.SYNC_QUEUE, it);
            }
          }
        }
      }
    }

    const nowIso = new Date().toISOString();
    lastSyncedTimestamp = nowIso;
    await idbPut(STORE_NAMES.META, { key: 'last_synced_at', value: nowIso });
  } finally {
    isCurrentlySyncing = false;
    await emitSyncStatus();
  }

  return getSyncStatusSummary();
}
